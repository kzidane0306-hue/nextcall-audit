import "server-only";

import { z } from "zod";
import { readWithVisionChain, VisionChainError } from "@/lib/ai/visionChain";
import { logger } from "@/lib/logger";

/**
 * Reads business details out of the two screenshots the operator supplies:
 *
 *   - "google"   — the Google Business Profile listing (name, phone, website,
 *                  address, rating, review count, category)
 *   - "facebook" — the Facebook Page "About / Intro" panel. This one matters
 *                  most for the email address: ~95% of pages show one there,
 *                  while only ~20% of small-business websites do.
 *
 * Called by the audit worker while a queued job is being processed — never on
 * the upload path, so queueing a business is instant and burns no tokens.
 *
 * One chain, one call: the AI_CHAINS.main route (fastest model first). The
 * gateway itself falls back across providers, and rate limits are worth
 * waiting out because the router reports exactly when its routes free up.
 */

export type ScreenshotKind = "google" | "facebook";

/** Where the image comes from: an uploaded File, or bytes stored at ingest. */
export type ScreenshotSource = File | { bytes: Buffer; mimeType: string };

const ExtractedSchema = z.object({
  name: z.string().nullish(),
  phone: z.string().nullish(),
  website: z.string().nullish(),
  address: z.string().nullish(),
  rating: z.number().min(0).max(5).nullish(),
  reviewCount: z.number().int().min(0).nullish(),
  category: z.string().nullish(),
  email: z.string().nullish(),
  services: z.array(z.string()).nullish(),
  hours: z.string().nullish(),
  /** The URL printed in the browser's address bar (the page's own URL). */
  pageUrl: z.string().nullish(),
});

export type ExtractedScreenshotFields = z.infer<typeof ExtractedSchema>;

const GOOGLE_PROMPT = `You extract business details from a screenshot of a Google Maps (or similar map directory) business listing.

Rules:
- Extract ONLY text and values that are clearly visible in the screenshot. Never guess or infer.
- "name" is the business name shown in the listing.
- "phone" is the phone number exactly as shown (digits, spaces and dashes allowed).
- "website" is the website URL shown in the listing. Return it with scheme if present, otherwise as-is (e.g. jlplumbing.com).
- "address" is the full street address shown.
- "rating" is the star rating as a number between 0 and 5 (e.g. 4.7).
- "reviewCount" is the number of reviews shown (e.g. 123 from "4.7 (123)").
- "category" is the business type/category if shown (e.g. Plumber, Restaurant, Salon).
- "email" is an email address if one is visible anywhere in the screenshot.
- If a field is not visible, return null for it. Do NOT invent values.
- Return ONLY a JSON object with keys: name, phone, website, address, rating, reviewCount, category, email, services, hours.`;

const FACEBOOK_PROMPT = `You extract business details from a screenshot of a Facebook Page's "About", "Intro" or "Details" section. The screenshot usually also shows the browser's address bar at the top.

Rules:
- Extract ONLY text and values that are clearly visible. Never guess or infer.
- "pageUrl" is THE PAGE'S OWN URL from the browser address bar shown in the screenshot (e.g. facebook.com/profile.php?id=100079163705243 or facebook.com/SomePageName). Return it exactly as printed, without quotes. If no address bar is visible, return null. NEVER put the business's website here.
- "email" is THE MOST IMPORTANT field when no address bar is visible. Look for an address in the contact details, the intro text, or anywhere else on the page. Return it exactly as printed.
- "name" is the page/business name shown at the top.
- "phone" is a phone number if the page lists one.
- "website" is the business's own website link if the page lists one (NOT the facebook.com URL).
- "address" is a street address or "Located in ..." text if shown.
- "category" is the page category (e.g. "Landscaper", "Plumber", "Home service").
- "services" is a list of services the page mentions, as short phrases (e.g. ["Landscape design", "Hardscaping"]).
- "hours" is the opening hours as one line if shown.
- "rating" and "reviewCount" are the star rating and number of reviews if shown (e.g. 4.9 and 12).
- If a field is not visible, return null for it. Do NOT invent values.
- Return ONLY a JSON object with keys: name, phone, website, address, rating, reviewCount, category, email, services, hours, pageUrl.`;

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * Rate limits are worth waiting out: the router reports exactly when its
 * routes free up ("Soonest reset ~4s"), and every model in the chain being
 * briefly limited is a normal, self-clearing condition — not a reason to send
 * the operator back to take another screenshot.
 */
const MAX_RATE_LIMIT_RETRIES = 2;

/** How long the router asked us to wait, in ms; null when it is not a 429. */
function rateLimitWaitMs(error: unknown): number | null {
  // Every provider is parked after a recent failure: sleeping and retrying
  // inside this request cannot succeed — fail now and let the job queue
  // retry once the cooldown has passed.
  if (
    error instanceof VisionChainError &&
    error.failures.length > 0 &&
    error.failures.every((failure) => failure.parked)
  ) {
    return null;
  }

  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!/429|rate.?limit|routing_exhausted|models exhausted/i.test(message)) return null;

  const match = /reset\s*(?:~|in|after)?\s*(\d+(?:\.\d+)?)\s*s/i.exec(message);
  const seconds = match ? Number(match[1]) : 5;
  return Math.min(10_000, Math.max(1_000, Math.round(seconds * 1000) + 500));
}

export class ScreenshotError extends Error {
  readonly userMessage: string;
  readonly status: number;

  constructor(userMessage: string, status = 422) {
    super(userMessage);
    this.name = "ScreenshotError";
    this.userMessage = userMessage;
    this.status = status;
  }
}

/** Normalises both source shapes into raw bytes plus a MIME type. */
async function toImage(source: ScreenshotSource): Promise<{ bytes: Buffer; mimeType: string }> {
  // instanceof first: `"bytes" in source` also matches a File (Blob exposes a
  // bytes() method), which would silently take the wrong branch.
  if (source instanceof File) {
    if (!source.type.startsWith("image/")) {
      throw new ScreenshotError("One of the uploaded files is not an image. Use PNG, JPG or WEBP.", 400);
    }
    if (source.size > MAX_IMAGE_BYTES) {
      throw new ScreenshotError("That screenshot is larger than 8 MB. Please use a smaller image.", 400);
    }
    return { bytes: Buffer.from(await source.arrayBuffer()), mimeType: source.type };
  }
  return { bytes: source.bytes, mimeType: source.mimeType };
}

/** Removes the markdown fences some models wrap their JSON answer in. */
function stripFences(text: string): string {
  const trimmed = (text ?? "").trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return (fenced ? fenced[1] : trimmed).trim();
}

/**
 * One read. Returns null when the reply was not usable JSON; throws on failure.
 *
 * The read goes through the vision chain (NVIDIA nemotron-VL first, then the
 * reserved Grok slot, then the FreeLLMApi router) — NVIDIA proved 100% correct
 * on real listing screenshots where browser OCR mangled fields.
 */
async function readOnce(
  kind: ScreenshotKind,
  bytes: Buffer,
  mimeType: string,
  timeoutMs: number
): Promise<{ fields: ExtractedScreenshotFields; engine: string; model: string } | null> {
  const label = kind === "google" ? "Google Business Profile" : "Facebook About";

  const llm = await readWithVisionChain({
    system: kind === "google" ? GOOGLE_PROMPT : FACEBOOK_PROMPT,
    user: `Extract the business details from this ${label} screenshot. If a field is not visible, return null for it.`,
    imageBase64: bytes.toString("base64"),
    mimeType,
    timeoutMs,
    maxTokens: 2000,
  });

  logger.info(`[ScreenshotExtractor] ${label} read by ${llm.provider} (${llm.model}).`);

  try {
    const result = ExtractedSchema.safeParse(JSON.parse(stripFences(llm.text)));
    if (result.success) return { fields: result.data, engine: llm.provider, model: llm.model };
    logger.warn(`[ScreenshotExtractor] ${label}: reply did not match the schema.`);
  } catch {
    logger.warn(`[ScreenshotExtractor] ${label}: unreadable JSON.`);
  }
  return null;
}

export async function extractFromScreenshot(
  kind: ScreenshotKind,
  source: ScreenshotSource,
  options: { timeoutMs?: number } = {}
): Promise<{ fields: ExtractedScreenshotFields; engine: string; model: string }> {
  const { bytes, mimeType } = await toImage(source);
  const label = kind === "google" ? "Google Business Profile" : "Facebook About";
  const budget = options.timeoutMs ?? 30_000;
  const deadline = Date.now() + budget;

  let lastError: unknown = null;

  for (let attempt = 0; ; attempt++) {
    const remaining = Math.max(5_000, deadline - Date.now());
    try {
      const read = await readOnce(kind, bytes, mimeType, remaining);
      if (read) return read;

      // The model answered but the reply was unusable — retrying the same
      // image on the same chain rarely changes that, and the caller treats
      // this as "unreadable" rather than "the AI is down".
      throw new ScreenshotError(describeFailure(label, null));
    } catch (error) {
      if (error instanceof ScreenshotError) throw error;

      lastError = error;
      const waitMs = rateLimitWaitMs(error);

      // A rate limit is not a broken chain: the router says when its routes
      // free up ("Soonest reset ~4s"), so wait exactly that long and try
      // again instead of failing the job.
      if (waitMs === null || attempt >= MAX_RATE_LIMIT_RETRIES || Date.now() + waitMs >= deadline) {
        logger.warn(
          `[ScreenshotExtractor] ${label} failed — ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        throw new ScreenshotError(describeFailure(label, lastError));
      }

      logger.warn(
        `[ScreenshotExtractor] ${label} is rate limited — retrying in ${waitMs}ms.`
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

/**
 * Turns the raw failure into something the operator can act on.
 *
 * "Take a clearer screenshot" is the wrong advice when the image was fine and
 * the model was simply rate-limited or still starting up — the queue's retry
 * handles that on its own, so the message mostly matters for the DEAD state.
 */
function describeFailure(label: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");

  // The vision chain reports exactly which provider failed and why — say that,
  // instead of blaming "a rate limit" whenever the combined text mentions 429
  // (NVIDIA's 503 and a dead router key were being reported as rate limits).
  if (error instanceof VisionChainError && error.failures.length > 0) {
    const failures = error.failures;
    const kinds = new Set(failures.map((failure) => failure.kind));
    const detail = failures
      .map((failure) => {
        switch (failure.kind) {
          case "rate-limit":
            return `${failure.label} is rate-limited`;
          case "unavailable":
            return `${failure.label} is down (${failure.status ? `HTTP ${failure.status}` : "no answer"})`;
          case "auth":
            return `${failure.label} rejected its API key (${failure.status ?? 401})`;
          case "bad-image":
            return `${failure.label} could not read the image (too small)`;
          default:
            return `${failure.label} failed${failure.status ? ` (HTTP ${failure.status})` : ""}`;
        }
      })
      .join("; ");

    if (kinds.size === 1 && kinds.has("bad-image")) {
      return `The ${label} screenshot is too small to read — the image must be at least 32 pixels on each side. Take a fresh screenshot of the page and add the business again.`;
    }

    if (kinds.has("auth")) {
      return `The ${label} screenshot was not read because a vision provider rejected its API key (${detail}). Fix the credential (NVIDIA_ACCESS for NVIDIA NIM, GROK_ACCESS for the Groq slot) and the queued job will go through.`;
    }

    const allRateLimited = [...kinds].every((kind) => kind === "rate-limit" || kind === "other");
    if (allRateLimited) {
      return `All the AI vision models were rate-limited on free-tier tokens per minute (${detail}), so the ${label} screenshot was not read. Nothing is wrong with the screenshot — the job retries automatically when the minute window resets.`;
    }

    return `The AI vision providers are unavailable right now (${detail}), so the ${label} screenshot was not read. The screenshot itself is fine — the job retries automatically.`;
  }

  if (/429|rate.?limit|models exhausted|routing_exhausted/i.test(message)) {
    return `All the AI models were briefly busy (free-tier rate limit), so the ${label} screenshot was not read. The job will retry automatically; nothing is wrong with the screenshot.`;
  }

  // Everything in here means "the reader could not answer right now", not
  // "your screenshot is bad". A timeout, a sleeping/starting server, a
  // provider parked by the circuit breaker — all the same story: retry.
  const temporary =
    /no response|timed out|timeout|aborted|within \d+ms|fetch failed|ECONNRESET|cooling down|skipped|all llm providers failed|unavailable|503|502|504/i.test(
      message
    );

  if (temporary) {
    return `The AI vision model did not answer in time, so the ${label} screenshot was not read. The screenshot itself is fine — this is the AI side. The job will retry automatically. If it keeps happening, check the vision chain in order: the NVIDIA endpoint (NVIDIA_BASE_URL/NVIDIA_ACCESS/NVIDIA_MODEL), the Grok slot (GROK_*), then the FreeLLMAPI router — a model that accepts the request but never replies blocks everything behind it.`;
  }

  return `The ${label} screenshot could not be read. Take a clearer screenshot (make sure the business name and contact details are visible) and add the business again.`;
}

/** Trims a value and turns blanks into null. */
export function cleanValue(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}
