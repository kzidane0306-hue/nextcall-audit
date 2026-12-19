import "server-only";

import { generateLLMResponse } from "@/lib/ai";
import { logger } from "@/lib/logger";

import { getErrorMessage } from "@/lib/errors";

/**
 * The vision chain: reads screenshots with the strongest available image
 * model. Both configured providers are WORKERS, not a queue: every call starts
 * at the next provider in rotation (round-robin), so two screenshots submitted
 * together are read in parallel by two different models instead of both
 * hammering NVIDIA first. Failures still fall back through the remaining
 * providers in order, and the FreeLLMApi router stays the last resort.
 *
 *   1. NVIDIA NIM — nvidia/nemotron-3.5-super-vl
 *   2. Groq slot — Groq's vision model (qwen3.8-27b), a full worker too
 *   3. FreeLLMApi router — the global gateway (auto:main) as the last resort
 *
 * Env vars are read at CALL time (so serverless env changes need no rebuild)
 * and deliberately avoid the words key/token/secret, like FREE{n}_*:
 *   NVIDIA_BASE_URL / NVIDIA_ACCESS / NVIDIA_MODEL
 *   GROK_BASE_URL   / GROK_ACCESS   / GROK_MODEL
 *
 * A provider that just failed is PARKED for a cooldown (see cooldownMsFor):
 * without it every screenshot paid the same failing call first — NVIDIA's
 * "content safety screening is temporarily unavailable" 503 was hit 300+ times
 * in a row — and the real provider (Groq) was only reached after that waste.
 * When every provider is parked the call fails immediately instead of
 * retrying known-broken endpoints; the job queue retries a minute later.
 */

interface VisionProvider {
  id: string;
  label: string;
  baseUrl: string;
  access: string;
  model: string;
}

/** Why a provider failed — drives both the cooldown and the operator message. */
export type VisionFailureKind = "rate-limit" | "auth" | "unavailable" | "bad-image" | "other";

export interface VisionFailure {
  provider: string;
  label: string;
  status: number | null;
  kind: VisionFailureKind;
  message: string;
  /** True when this entry is a parked provider that was not called at all. */
  parked?: boolean;
}

/** Thrown when every provider failed; carries the per-provider reasons. */
export class VisionChainError extends Error {
  readonly failures: VisionFailure[];

  constructor(failures: VisionFailure[]) {
    super(
      `All vision providers failed. ${failures
        .map((failure) => `${failure.label}: ${failure.message}`)
        .join(" | ")}`
    );
    this.name = "VisionChainError";
    this.failures = failures;
  }
}

function readProvider(id: string, label: string, baseEnv: string, accessEnv: string, modelEnv: string): VisionProvider | null {
  const baseUrl = (process.env[baseEnv] ?? "").trim().replace(/\/+$/, "");
  const access = (process.env[accessEnv] ?? "").trim();
  const model = (process.env[modelEnv] ?? "").trim();
  if (!baseUrl || !access || !model) return null;
  return { id, label, baseUrl, access, model };
}

function configuredProviders(): VisionProvider[] {
  return [
    readProvider("nvidia", "NVIDIA NIM", "NVIDIA_BASE_URL", "NVIDIA_ACCESS", "NVIDIA_MODEL"),
    readProvider("grok", "Grok (xAI)", "GROK_BASE_URL", "GROK_ACCESS", "GROK_MODEL"),
  ].filter((provider): provider is VisionProvider => provider !== null);
}

/** Round-robin cursor: every call starts at the next provider. */
let rotationCursor = 0;

/**
 * The configured providers in ROTATION order: call N starts at provider
 * N mod length. Two parallel calls therefore land on two different models,
 * which is what makes the two screenshot reads genuinely simultaneous.
 */
function rotatedProviders(): VisionProvider[] {
  const providers = configuredProviders();
  if (providers.length <= 1) return providers;
  const start = rotationCursor % providers.length;
  rotationCursor += 1;
  return [...providers.slice(start), ...providers.slice(0, start)];
}

/* ---------------------------------------------------------------------------
 * Cooldowns — a provider that just failed is skipped until its cooldown ends.
 * ------------------------------------------------------------------------- */

const COOLDOWN_RATE_LIMIT_DEFAULT_MS = 30_000;
/** Bounds for an honoured "try again in …" hint. */
const COOLDOWN_HINT_MIN_MS = 10_000;
const COOLDOWN_HINT_MAX_MS = 6 * 60 * 60_000;
const COOLDOWN_UNAVAILABLE_MS = 60_000;
const COOLDOWN_AUTH_MS = 10 * 60_000;

const parkedUntil = new Map<string, number>();
const lastFailure = new Map<string, VisionFailure>();

/** Parses "HTTP 503: ..." into 503 (null when the message has no status). */
function statusOf(message: string): number | null {
  const match = /\bHTTP\s+(\d{3})\b/i.exec(message);
  return match ? Number(match[1]) : null;
}

function classifyFailure(status: number | null, message: string): VisionFailureKind {
  if (status === 429 || /rate.?limit|too many requests/i.test(message)) return "rate-limit";
  if (status === 401 || status === 403 || /invalid api key|unauthorized|permission denied/i.test(message)) {
    return "auth";
  }
  // A 400 about the image itself is the screenshot's problem, not the chain's.
  if (status === 400 && /pixel|dimension|invalid image|unsupported image/i.test(message)) {
    return "bad-image";
  }
  if (status === 408 || (status !== null && status >= 500) || /timed? ?out|aborted|fetch failed|ECONNRESET/i.test(message)) {
    return "unavailable";
  }
  return "other";
}

/**
 * Reads the provider's own retry hint: "try again in 2m43.728s",
 * "try again in 1h30m", "try again in 6.5s". Returns null when there is none.
 */
function parseRetryHintMs(message: string): number | null {
  const hint = /try again in\s+((?:\d+(?:\.\d+)?\s*[hms]\s*)+)/i.exec(message);
  if (!hint) return null;

  let ms = 0;
  for (const part of hint[1].matchAll(/(\d+(?:\.\d+)?)\s*([hms])/gi)) {
    const value = Number(part[1]);
    const unit = part[2].toLowerCase();
    ms += unit === "h" ? value * 3_600_000 : unit === "m" ? value * 60_000 : value * 1000;
  }
  return ms > 0 ? ms : null;
}

/**
 * How long to park a provider after a failure.
 *   rate limit  — honour the provider's own "try again in …" hint: a per-minute
 *                 cap is seconds away, but Groq's daily token cap (TPD) answers
 *                 "try again in 2m43s" while the rolling window frees up — the
 *                 old code saw "TPD" and parked for a full hour, stalling the
 *                 whole queue. No hint + daily cap → an hour.
 *   unavailable — 60 s (NVIDIA's 503 "safety screening" outages last minutes)
 *   auth        — 10 min (a bad key does not fix itself)
 *   bad image   — 0: the next screenshot is a different image
 */
function cooldownMsFor(kind: VisionFailureKind, message: string): number {
  if (kind === "rate-limit") {
    const hint = parseRetryHintMs(message);
    if (hint !== null) {
      return Math.min(COOLDOWN_HINT_MAX_MS, Math.max(COOLDOWN_HINT_MIN_MS, Math.round(hint)));
    }
    if (/tokens?\s+per\s+day|\bTPD\b|\bRPD\b|per\s+day/i.test(message)) {
      return 60 * 60_000;
    }
    return COOLDOWN_RATE_LIMIT_DEFAULT_MS;
  }
  if (kind === "unavailable") return COOLDOWN_UNAVAILABLE_MS;
  if (kind === "auth") return COOLDOWN_AUTH_MS;
  return 0;
}

function park(provider: VisionProvider, failure: VisionFailure): void {
  lastFailure.set(provider.id, failure);
  const cooldown = cooldownMsFor(failure.kind, failure.message);
  if (cooldown > 0) {
    parkedUntil.set(provider.id, Date.now() + cooldown);
    logger.warn(
      `[VisionChain] ${provider.label} parked for ${Math.round(cooldown / 1000)}s (${failure.kind}).`
    );
  }
}

function isParked(provider: VisionProvider): boolean {
  const until = parkedUntil.get(provider.id);
  if (until === undefined) return false;
  if (Date.now() >= until) {
    parkedUntil.delete(provider.id);
    return false;
  }
  return true;
}

/** Test helper: forget every cooldown and failure. */
export function resetVisionChainState(): void {
  parkedUntil.clear();
  lastFailure.clear();
  rotationCursor = 0;
}

function stripFences(text: string): string {
  const trimmed = (text ?? "").trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return (fenced ? fenced[1] : trimmed).trim();
}

export interface VisionChainRequest {
  system: string;
  user: string;
  imageBase64: string;
  mimeType: string;
  timeoutMs: number;
  maxTokens: number;
}

export interface VisionChainResult {
  text: string;
  provider: string;
  model: string;
}

async function callOpenAICompatibleVision(provider: VisionProvider, req: VisionChainRequest): Promise<string> {
  const response = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${provider.access}`,
      "Content-Type": "application/json",
      "Accept": "application/json",
    },
    signal: AbortSignal.timeout(req.timeoutMs),
    body: JSON.stringify({
      model: provider.model,
      messages: [
        { role: "system", content: req.system },
        {
          role: "user",
          content: [
            { type: "text", text: req.user },
            { type: "image_url", image_url: { url: `data:${req.mimeType};base64,${req.imageBase64}` } },
          ],
        },
      ],
      max_tokens: req.maxTokens,
      temperature: 0,
      stream: false,
    }),
  });

  if (!response.ok) {
    // 400 chars, not 200: the retry hint ("Please try again in 6.5s" / the
    // daily cap) sits near the end of Groq's error and was being cut off.
    const detail = (await response.text()).slice(0, 400).replace(/\s+/g, " ");
    throw new Error(`HTTP ${response.status}: ${detail}`);
  }

  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: string | Array<{ text?: string | null }> } }>;
  };
  const content = json?.choices?.[0]?.message?.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => part?.text ?? "").join("")
      : "";
  if (!text.trim()) {
    throw new Error("the model answered with empty content (thinking budget may have run out — raise max tokens)");
  }
  return stripFences(text);
}

/**
 * Reads one screenshot through the vision chain. Throws VisionChainError when
 * every provider failed — the caller turns it into an operator-friendly message.
 */
export async function readWithVisionChain(req: VisionChainRequest): Promise<VisionChainResult> {
  const providers = rotatedProviders();
  const failures: VisionFailure[] = [];

  for (const provider of providers) {
    if (isParked(provider)) {
      const parked = lastFailure.get(provider.id);
      failures.push({
        ...(parked ?? {
          provider: provider.id,
          label: provider.label,
          status: null,
          kind: "unavailable" as VisionFailureKind,
          message: "cooling down after a recent failure",
        }),
        parked: true,
      });
      continue;
    }

    const started = Date.now();
    try {
      const text = await callOpenAICompatibleVision(provider, req);
      logger.info(`[VisionChain] ${provider.label} (${provider.model}) answered in ${Date.now() - started}ms.`);
      return { text, provider: provider.id, model: provider.model };
    } catch (error) {
      const message = getErrorMessage(error);
      const status = statusOf(message);
      const kind = classifyFailure(status, message);
      const failure: VisionFailure = {
        provider: provider.id,
        label: provider.label,
        status,
        kind,
        message,
      };
      failures.push(failure);
      park(provider, failure);
      logger.warn(`[VisionChain] ${provider.label} failed in ${Date.now() - started}ms: ${message}`);
    }
  }

  // Every configured provider was parked or failed. Do not fall through to the
  // router when the failure is a bad image — no provider can read it.
  const badImageOnly = failures.length > 0 && failures.every((failure) => failure.kind === "bad-image");
  if (!badImageOnly) {
    // Last resort: the FreeLLMApi router. The gateway falls back across its own
    // providers; singleAttempt keeps this from sleeping 2 s per provider, since
    // we are already deep inside a fallback chain.
    try {
      const llm = await generateLLMResponse({
        system: req.system,
        user: req.user,
        images: [{ mimeType: req.mimeType, data: req.imageBase64 }],
        temperature: 0,
        maxOutputTokens: req.maxTokens,
        json: true,
        singleAttempt: true,
      });
      const text = stripFences(llm.text ?? "");
      if (!text) throw new Error("the router answered with empty content");
      logger.info(`[VisionChain] router fallback (${llm.model}) answered.`);
      return { text, provider: llm.provider, model: llm.model };
    } catch (error) {
      failures.push({
        provider: "router",
        label: "FreeLLMApi router",
        status: statusOf(getErrorMessage(error)),
        kind: "other",
        message: getErrorMessage(error),
      });
    }
  }

  throw new VisionChainError(failures);
}
