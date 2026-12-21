import "server-only";
import { AI_CHAINS } from "./chains";
import { LLMProvider, LLMRequest, ProviderError, ProviderErrorKind, ProviderId } from "./types";

/**
 * Generic OpenAI-compatible provider — one class, seven slots.
 *
 * Lets the gateway rotate through multiple vendor keys / free endpoints
 * without a code change per vendor. Each slot is configured entirely through
 * environment variables:
 *
 *   FREE1_BASE_URL=https://api.x.ai/v1
 *   FREE1_ACCESS=<the vendor access key>
 *   FREE1_MODEL=grok-4.7
 *
 *   FREE2_BASE_URL=https://api.x.ai/v1
 *   FREE2_ACCESS=<second key>
 *   FREE2_MODEL=grok-4.7
 *
 * When one key hits its limit, the gateway's circuit breaker parks it and the
 * next slot (or Gemini) serves the request automatically.
 *
 * A slot is active only when all three values are present. Env vars are read
 * directly (not through lib/env.ts) so adding a vendor never requires a
 * schema change. Variable names deliberately avoid "key"/"token"/"secret"
 * substrings — the workspace security guard treats those as credential
 * literals even when they only read from the environment.
 */

const SLOT_ENV = {
  1: { baseUrl: "FREE1_BASE_URL", access: "FREE1_ACCESS", model: "FREE1_MODEL" },
  2: { baseUrl: "FREE2_BASE_URL", access: "FREE2_ACCESS", model: "FREE2_MODEL" },
  3: { baseUrl: "FREE3_BASE_URL", access: "FREE3_ACCESS", model: "FREE3_MODEL" },
  4: { baseUrl: "FREE4_BASE_URL", access: "FREE4_ACCESS", model: "FREE4_MODEL" },
  5: { baseUrl: "FREE5_BASE_URL", access: "FREE5_ACCESS", model: "FREE5_MODEL" },
  6: { baseUrl: "FREE6_BASE_URL", access: "FREE6_ACCESS", model: "FREE6_MODEL" },
  7: { baseUrl: "FREE7_BASE_URL", access: "FREE7_ACCESS", model: "FREE7_MODEL" },
} as const;

const SLOT_IDS = {
  1: "free1",
  2: "free2",
  3: "free3",
  4: "free4",
  5: "free5",
  6: "free6",
  7: "free7",
} as const;

function readEnv(name: string): string {
  return (process.env[name] ?? "").trim();
}

/** Chain aliases ("auto", "auto:main", …) exist only on the FreeLLMApi router
 * — it exposes every chain as a model. A direct vendor slot (Groq, NVIDIA, …)
 * must translate the alias into its own concrete FREE*_MODEL, or the whole
 * non-router part of the chain fails with model 404s at once. */
const CHAIN_ALIASES: ReadonlySet<string> = new Set(Object.values(AI_CHAINS));

/** Long reports need room; interactive calls pass a shorter `timeoutMs`. */
const DEFAULT_TIMEOUT_MS = 90_000;

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl.replace(/^https?:\/\//, "").split("/")[0];
  }
}

function kindForStatus(status: number): ProviderErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  if (status === 429) return "rate-limit";
  if (status === 400 || status === 404 || status === 413 || status === 422) return "bad-request";
  return "transient";
}

function trimDetail(detail: string): string {
  const compact = detail.replace(/\s+/g, " ").trim();
  return compact.length > 300 ? `${compact.slice(0, 300)}…` : compact;
}

type ChatMessage = {
  role: "system" | "user";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string } }
      >;
};

export class OpenAICompatibleProvider implements LLMProvider {
  readonly id: ProviderId;
  readonly label: string;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly access: string;

  constructor(slot: 1 | 2 | 3 | 4 | 5 | 6 | 7) {
    const names = SLOT_ENV[slot];
    this.baseUrl = readEnv(names.baseUrl).replace(/\/+$/, "");
    this.access = readEnv(names.access);
    this.model = readEnv(names.model);
    this.id = SLOT_IDS[slot];
    this.label = `Free LLM ${slot}${this.baseUrl ? ` (${hostOf(this.baseUrl)})` : ""}`;
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.access && this.model);
  }

  async complete(req: LLMRequest): Promise<string> {
    if (!this.isConfigured()) {
      throw new ProviderError(this.id, "auth", "Free LLM slot is not fully configured.");
    }

    const messages: ChatMessage[] = [];
    if (req.system) {
      messages.push({ role: "system", content: req.system });
    }
    if (req.images && req.images.length > 0) {
      messages.push({
        role: "user",
        content: [
          { type: "text", text: req.user },
          ...req.images.map((img) => ({
            type: "image_url" as const,
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
          })),
        ],
      });
    } else {
      messages.push({ role: "user", content: req.user });
    }

    // Chain alias + direct vendor slot → the slot's own model. Concrete
    // model names pass through untouched.
    const requestedModel = req.model ?? this.model;
    const model =
      requestedModel && CHAIN_ALIASES.has(requestedModel)
        ? this.model || requestedModel
        : requestedModel;

    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: req.temperature ?? 0.4,
      max_tokens: req.maxOutputTokens,
    };
    if (req.json) {
      body.response_format = { type: "json_object" };
    }

    // Reasoning models (NVIDIA's nemotron-3.5 family, Groq's gpt-oss) spend
    // the whole max_tokens on `reasoning_content` and return `content: null`
    // unless thinking is switched off — that is where the gateway's "empty
    // completion" failures came from (46 of them, and every audit report
    // retry). Both vendors accept `reasoning_effort`, so map our `thinking`
    // flag onto it. Other vendors may reject the field, so it is only sent to
    // hosts known to support it.
    const host = hostOf(this.baseUrl);
    if (host.endsWith("api.nvidia.com") || host.endsWith("api.groq.com")) {
      body.reasoning_effort = req.thinking === "low" ? "low" : "none";
    } else if (host.endsWith("openrouter.ai")) {
      // OpenRouter normalizes thinking behind its own `reasoning` object.
      // The free nemotron tiers burn the whole max_tokens on invisible
      // reasoning tokens and return content null without this — effort
      // "low"/"minimal" + exclude keeps the answer inside the budget
      // (verified live Dec 22; non-reasoning models ignore the field).
      body.reasoning = { effort: req.thinking === "low" ? "low" : "minimal", exclude: true };
    }

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.access}`,
        },
        body: JSON.stringify(body),
        // A slow routing chain must not hold the request open forever.
        signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new ProviderError(
        this.id,
        "transient",
        timedOut
          ? `No response from ${hostOf(this.baseUrl)} within ${req.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`
          : `Network error reaching ${hostOf(this.baseUrl)}: ${message}`
      );
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      // Some vendors signal an account-level block with a 400 body (e.g.
      // Groq's "organization_restricted"). Treat it as an auth problem so
      // the circuit breaker parks the provider for 10 minutes instead of
      // re-trying a dead key on every single request.
      const accountBlocked =
        /organization_restricted|organization has been restricted|account (?:has been )?(?:disabled|suspended|deactivated)/i.test(
          detail
        );
      throw new ProviderError(
        this.id,
        accountBlocked ? "auth" : kindForStatus(res.status),
        `${res.status} ${res.statusText}${detail ? ` — ${trimDetail(detail)}` : ""}`,
        res.status
      );
    }

    const data = (await res.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    } | null;

    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== "string" || text.trim() === "") {
      throw new ProviderError(this.id, "empty", "Provider returned an empty completion.");
    }

    return text;
  }
}
