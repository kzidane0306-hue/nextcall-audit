import "server-only";

import { z } from "zod";
import { Business, StoredAudit } from "@/types";
import { generateLLMResponse } from "@/lib/ai";
import { AI_CHAINS } from "@/lib/ai/chains";
import { prospectPersistenceService } from "@/services/prospectPersistenceService";
import { persistenceService } from "@/services/persistenceService";
import { logger } from "@/lib/logger";

/**
 * The short social opener — a COLD first impression, written per business.
 *
 * Shape (the "missed call" story, adapted to THIS business's own evidence):
 *
 *   Hey {business}! 👋
 *
 *   I came across your business while researching local {category} companies.
 *   Your {rating} rating across {reviews} reviews shows you've built a solid
 *   reputation.
 *
 *   I wanted to reach out because there's one thing that can quietly cost
 *   {category} businesses potential customers: missed calls.
 *
 *   When {situation — technicians out on jobs, teams with customers, after
 *   hours}, incoming calls can easily go unanswered. And those callers might
 *   end up contacting another {category}.
 *
 *   That's exactly what we built NextCall for. It's an AI receptionist that
 *   answers your business calls 24/7, handles customer inquiries, captures
 *   leads, and can even book appointments automatically.
 *
 *   I've attached a free audit of your online presence — it shows exactly where
 *   you're losing calls. Would you like me to send it over?
 *
 * The AI picks the situation line for the business's industry (HVAC
 * technicians on a roof, cleaners on a job, dentists at the chair, and so on)
 * and names the audit's top opportunity. Anything that breaks the rules —
 * unqualified claims, invented facts, a missing 3-day trial — is rejected and
 * the deterministic template ships instead, so the copy button never dead-ends.
 */

const MessageSchema = z.object({
  message: z.string().min(60).max(1400),
});

/** Trial terms that must appear verbatim-ish in every message. */
const OFFER_PATTERN = /3[\s-]?day/i;
const OFFER_MINUTES_PATTERN = /30\s+minutes?/i;

const SYSTEM_PROMPT = `
You write ONE short first-contact message for a human founder/consultant to send to a local business's social page (Instagram or Facebook). COLD first impression: the owner does NOT know the sender and has never been contacted.

THE SHAPE (5 short paragraphs, in this order):
1. "Hey {business}! 👋" then one sentence: you came across them while researching local {trade} companies in {city}. One sentence naming a real, positive fact from the FACTS (usually their review rating and review count, or a service they list). Keep it flat and factual — no gushing.
2. The bridge: "I wanted to reach out because there's one thing that can quietly cost {trade} businesses potential customers: missed calls."
3. The situation, SPECIFIC to this industry and this business's evidence: when the customer contact moment happens (technicians out on jobs, staff with customers, crews on-site, phone unanswered after hours or while the team is busy), incoming calls can easily go unanswered — and those callers might end up contacting another {trade}.
4. The product: "That's exactly what we built NextCall for." One or two sentences: an AI receptionist that answers business calls 24/7, handles customer inquiries, captures leads, and can book appointments (into Google Calendar once they connect it).
5. The offer and the CTA: "Try it free for 3 days with 30 minutes of AI call time." Then ONE low-pressure question about the audit — "I've put together a free audit of your online presence. Would you like me to send it over?" (or close variant). The only things on offer are the free audit and the 3-day free trial. There is NO live session, call, screen share, walkthrough, product preview, or link to offer, and never promise one. Use plain punctuation only: no em dashes.

MAKE IT UNIQUE
- Write like a person who actually looked at THIS business. Vary sentence lengths and wording. Two businesses must never produce the same sentences with only names swapped.
- Use ONLY the FACTS provided. Never invent ratings, reviews, services, hours, or problems.

HARD RULES
- 85 to 120 words, plain text, 4 to 6 short paragraphs separated by blank lines.
- One or two emoji maximum (the greeting 👋 is enough).
- The trial must be stated exactly as: 3-day free trial with 30 minutes of AI call time. Never shorten "30 minutes" to "30", never say "unlimited", never imply 30 minutes per day.
- Never claim you tested their phone system, spoke with the owner, or know how many calls they miss. Use "can easily go unanswered", "might end up contacting another {category}", "one thing that can quietly cost" — never "you are losing customers", "you miss calls", "your phone system failed".
- Never state a gap as an absolute: say "I couldn't find an online booking option", not "there is no online booking".
- Never include dashes ("—", "–") or hyphenated words of your own; if the business name has a hyphen, keep it.
- No links, hashtags, email addresses, phone numbers, or signatures.

Return ONLY valid JSON: { "message": "..." }
`;

/** Industry vocabulary so the situation line is specific rather than generic. */
type IndustryProfile = {
  label: string;
  situation: string;
  callerEndsUp: string;
};

function industryProfile(business: Business): IndustryProfile {
  const raw = `${business.categories?.join(" ") ?? ""} ${business.name ?? ""} ${business.notes ?? ""}`.toLowerCase();

  const has = (...terms: string[]) => terms.some((t) => raw.includes(t));

  if (has("hvac", "heating", "air condition", "air-condition", "furnace", "cooling")) {
    return {
      label: "HVAC",
      situation:
        "When technicians are out on jobs, handling customers, or it's after business hours, incoming calls can easily go unanswered.",
      callerEndsUp: "another HVAC contractor",
    };
  }
  if (has("plumb", "drain", "sewer", "water heater")) {
    return {
      label: "plumbing",
      situation:
        "When plumbers are under a sink or on a job, or a pipe bursts at 10pm, calls can easily go unanswered.",
      callerEndsUp: "another plumber",
    };
  }
  if (has("electric", "wiring", "electrician", "panel")) {
    return {
      label: "electrical",
      situation:
        "When electricians are up a ladder or on a job site, or someone's power goes out at night, calls can easily go unanswered.",
      callerEndsUp: "another electrician",
    };
  }
  if (has("clean", "janitor", "maid", "carpet")) {
    return {
      label: "cleaning",
      situation:
        "When crews are on a job or the office is closed for the day, calls can easily go unanswered.",
      callerEndsUp: "another cleaning company",
    };
  }
  if (has("roof", "gutter", "shingle", "siding")) {
    return {
      label: "roofing",
      situation:
        "When crews are on a roof or an estimate is in progress, or a storm hits at night, calls can easily go unanswered.",
      callerEndsUp: "another roofer",
    };
  }
  if (has("dental", "dentist", "orthodont", "teeth", "smile")) {
    return {
      label: "dental",
      situation:
        "When staff are with patients or the office is closed for lunch, patient calls can easily go unanswered.",
      callerEndsUp: "another dental practice",
    };
  }
  if (has("plumb", "pest", "extermin", "termite", "rodent")) {
    return {
      label: "pest control",
      situation:
        "When technicians are on a service call or it's after hours, calls can easily go unanswered.",
      callerEndsUp: "another pest control company",
    };
  }
  if (has("lock", "locksmith")) {
    return {
      label: "locksmith",
      situation:
        "When a crew is on a call or it's the middle of the night, urgent calls can easily go unanswered.",
      callerEndsUp: "another locksmith",
    };
  }
  if (has("landscap", "lawn", "tree", "garden", "mow")) {
    return {
      label: "landscaping",
      situation:
        "When crews are out on a property or it's after hours, calls can easily go unanswered.",
      callerEndsUp: "another landscaper",
    };
  }
  if (has("auto", "mechanic", "tire", "collision", "car wash", "detailing")) {
    return {
      label: "auto service",
      situation:
        "When mechanics are under a car or the shop is closed, calls can easily go unanswered.",
      callerEndsUp: "another auto shop",
    };
  }
  if (has("real estate", "realtor", "property", "rental", "apartment")) {
    return {
      label: "real estate",
      situation:
        "When agents are showing a property or out of the office, inquiries can easily go unanswered.",
      callerEndsUp: "another agent",
    };
  }
  if (has("med", "clinic", "doctor", "health", "therapy", "chiro", "vet")) {
    return {
      label: "healthcare",
      situation:
        "When staff are with a patient or the office is closed, patient calls can easily go unanswered.",
      callerEndsUp: "another clinic",
    };
  }
  if (has("law", "attorney", "legal")) {
    return {
      label: "legal",
      situation:
        "When the team is in court or with a client, new inquiries can easily go unanswered.",
      callerEndsUp: "another firm",
    };
  }
  if (has("restaurant", "cafe", "pizza", "bar", "catering", "food")) {
    return {
      label: "restaurant",
      situation:
        "When the kitchen is slammed or the phone rings during service, calls can easily go unanswered.",
      callerEndsUp: "another restaurant",
    };
  }
  if (has("salon", "barber", "spa", "nail", "beauty", "massage")) {
    return {
      label: "salon and spa",
      situation:
        "When stylists are with clients or the shop is closed, booking calls can easily go unanswered.",
      callerEndsUp: "another salon",
    };
  }
  if (has("moving", "mover", "storage")) {
    return {
      label: "moving",
      situation:
        "When crews are on a move or it's after hours, quote calls can easily go unanswered.",
      callerEndsUp: "another mover",
    };
  }
  if (has("construction", "contractor", "remodel", "handyman", "builder", "painting")) {
    return {
      label: "home services",
      situation:
        "When crews are on a job site or it's after hours, calls can easily go unanswered.",
      callerEndsUp: "another contractor",
    };
  }
  return {
    label: "local service",
    situation:
      "When your team is busy with customers, on a job, or it's after hours, incoming calls can easily go unanswered.",
    callerEndsUp: "another local business",
  };
}

/**
 * The trade noun from the business's own category, unless it disagrees with
 * the industry the name signals. Google categories are sometimes wrong — an
 * auto shop filed under "HVAC contractor" must not be pitched as HVAC.
 */
function categoryPhrase(business: Business, profile: IndustryProfile): string {
  const cats = (business.categories ?? []).map((c) => c.trim()).filter(Boolean);
  const base = cats[0]?.toLowerCase() ?? "";
  if (base) {
    const catsProfile = industryProfile({ ...business, categories: [base] } as Business);
    if (catsProfile.label === profile.label) return base;
  }
  return profile.label;
}

/**
 * The plural trade noun used in "local {plural} companies" and
 * "another {plural}". It follows the industry the business's NAME and notes
 * signal (the industryProfile), not a possibly mislabelled Google category.
 */
function tradePlural(_business: Business, profile: IndustryProfile): string {
  switch (profile.label) {
    case "HVAC":
      return "HVAC";
    case "plumbing":
      return "plumbing";
    case "electrical":
      return "electrical";
    case "cleaning":
      return "cleaning";
    case "roofing":
      return "roofing";
    case "dental":
      return "dental";
    case "pest control":
      return "pest control";
    case "locksmith":
      return "locksmith";
    case "landscaping":
      return "landscaping";
    case "auto service":
      return "auto service";
    case "real estate":
      return "real estate";
    case "healthcare":
      return "healthcare";
    case "legal":
      return "legal";
    case "restaurant":
      return "restaurant";
    case "salon and spa":
      return "salon and spa";
    case "moving":
      return "moving";
    case "home services":
      return "home services";
    default:
      return "local service";
  }
}

function buildUserPrompt(business: Business, audit: StoredAudit | null): string {
  const profile = industryProfile(business);
  const category = categoryPhrase(business, profile);
  const trade = tradePlural(business, profile);
  const city = business.location?.city?.trim();
  const rating =
    business.rating != null
      ? `${business.rating} rating${business.reviewCount ? ` across ${business.reviewCount.toLocaleString("en-US")} reviews` : ""}`
      : "not known — do not mention one";
  const website = business.enrichment?.website?.url || business.website || null;
  const booking = business.enrichment?.booking;
  const opportunities = audit?.audit?.opportunities ?? [];
  const oppLine = opportunities.length
    ? opportunities.map((o) => `${o.title} (${o.type})`).join("; ")
    : "none recorded — do not invent one";
  const findingLine = audit?.audit?.findings?.length
    ? audit.audit.findings
        .map((f) => `${f.type} / ${f.category}: ${f.title}`)
        .join("; ")
    : "none";

  return [
    "BUSINESS FACTS (public and verified — use ONLY these):",
    `- Name (spell exactly): ${business.name}`,
    `- Category: ${category}`,
    `- Industry label: ${profile.label}`,
    `- Trade plural (use in "local {trade} companies" and "another {trade}"): ${trade}`,
    city ? `- City: ${city}${business.location?.state ? `, ${business.location.state}` : ""}` : "- City: not known — do not mention one",
    `- Rating: ${rating}`,
    website ? `- Website: ${website}` : "- Website: none found — do not mention one",
    booking
      ? `- Online booking detected on their site: ${booking.detected ? `yes${booking.systemName ? ` (${booking.systemName})` : ""}` : "not detected"} (if not detected, phrase as \"I couldn't find an online booking option\" — never as an absolute claim)`
      : "- Online booking: not known — do not mention",
    `- Audit opportunities: ${oppLine}`,
    `- Audit findings: ${findingLine}`,
    `- Suggested situation line (adapt to the industry): ${profile.situation}`,
    `- Suggested "they end up contacting": ${profile.callerEndsUp}`,
    "",
    "TASK: write the message in the 5-paragraph shape, 85-120 words, INCLUDING the exact offer line: 3-day free trial with 30 minutes of AI call time.",
  ].join("\n");
}

/**
 * Anything in here means the model broke a rule: fabricated facts, an absolute
 * claim, a missing offer, or dash-heavy punctuation. The business name is
 * removed before testing so names containing "24/7" or hyphens still pass.
 */
const BANNED_PATTERNS: RegExp[] = [
  /as you know/i,
  /following up with you/i,
  /[\u2014\u2013]/,
  /\s-\s/,
  /unlimited/i,
  /(i|we)\s+(called|tested|spoke|talked)\s+(your|the)\s+(phone|team|owner)/i,
  /you\s+are\s+(losing|missing)/i,
  /you\s+miss\s+(calls|customers)/i,
  /your\s+phone\s+system/i,
  /there\s+is\s+no\s+online\s+booking/i,
  /definitely\s+losing/i,
  // There is no demo product to offer — only the audit and the free trial.
  // A draft that asks for a demo is rejected so the deterministic template
  // (which asks for the audit) ships instead.
  /\bdemo\b/i,
  /\bdemos\b/i,
  /walk\s?through/i,
  /screen\s+share/i,
  /show\s+you\s+how\s+it\s+works/i,
  /showing\s+you\s+how/i,
];

/** Checks the draft covers the required beats and never breaks a hard rule. */
function validateMessage(message: string, business: Business): string | null {
  const text = message.trim();

  if (!/^(hey|hi|hello)\b/i.test(text)) return "must open with a casual greeting";
  if (!text.toLowerCase().includes(business.name.toLowerCase()))
    return "must address the business by name";

  const escapedName = business.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prose = text
    .split(new RegExp(escapedName, "i"))
    .join(" ")
    .replace(
      new RegExp(
        business.name
          .split(/\s+/)
          .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("\\s+"),
        "gi"
      ),
      " "
    );

  for (const pattern of BANNED_PATTERNS) {
    if (pattern.test(prose)) return `contains banned phrasing (${pattern})`;
  }

  if (!/nextcall/i.test(text)) return "must introduce NextCall";
  if (!OFFER_PATTERN.test(text)) return "must state the 3-day trial";
  if (!OFFER_MINUTES_PATTERN.test(text)) return "must state 30 minutes of AI call time";

  const words = text.split(/\s+/).filter(Boolean).length;
  if (words > 130) return `too long (${words} words)`;
  if (words < 55) return `too short (${words} words)`;

  return null;
}

/** The deterministic shape — used when the AI drifts or the chain is down. */
function fallbackMessage(business: Business): string {
  const profile = industryProfile(business);
  const trade = tradePlural(business, profile);
  const city = business.location?.city?.trim();
  const rating =
    business.rating != null
      ? ` Your ${business.rating} rating${business.reviewCount ? ` across ${business.reviewCount.toLocaleString("en-US")} reviews` : ""} shows you've built a solid reputation.`
      : "";

  return [
    `Hey ${business.name}! 👋`,
    "",
    `I came across your business while researching local ${trade} companies${city ? ` in ${city}` : ""}.${rating}`,
    "",
    `I wanted to reach out because there's one thing that can quietly cost ${trade} businesses potential customers: missed calls.`,
    "",
    `${profile.situation} And those callers might end up contacting ${profile.callerEndsUp}.`,
    "",
    "That's exactly what we built NextCall for. It's an AI receptionist that answers your business calls 24/7, handles customer inquiries, captures leads, and can even book appointments automatically.",
    "",
    "You can try it free for 3 days with 30 minutes of AI call time. I've put together a free audit of your online presence. Would you like me to send it over?",
  ].join("\n");
}

/** Trims the small messes models add around an otherwise clean answer. */
function tidyMessage(raw: string): string {
  let text = (raw ?? "").trim();
  if (/^"[\s\S]*"$/.test(text)) text = text.slice(1, -1).trim();
  text = text.replace(/\\n/g, "\n").replace(/\r/g, "");
  text = text.replace(/\n{3,}/g, "\n\n");

  // Models reach for em/en dashes even when told not to. Rewrite them as
  // commas instead of rejecting the whole draft and shipping the generic
  // template — the final message still contains no dash.
  text = text.replace(/\s*[\u2014\u2013]\s*/g, ", ");
  text = text.replace(/\s+,/g, ",").replace(/,\s*,/g, ",").replace(/,\s*\./g, ".");

  return text.trim();
}

export class FacebookOutreachService {
  /**
   * Writes the personalized page message. Two AI attempts inside the strict
   * skeleton; if both drift (or the chain is down), the deterministic template
   * ships — this message is too important to leave the operator with nothing.
   */
  async generateFacebookMessage(business: Business, audit: StoredAudit | null = null): Promise<string> {
    let lastProblem = "the AI chain did not answer";

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const llm = await generateLLMResponse({
          system: SYSTEM_PROMPT,
          user: buildUserPrompt(business, audit),
          temperature: 0.8,
          maxOutputTokens: 700,
          json: true,
          model: AI_CHAINS.main,
          timeoutMs: 30_000,
          singleAttempt: true,
        });

        logger.info(
          `[FacebookOutreach] Message drafted by ${llm.provider} (${llm.model})${llm.fallback ? " [fallback]" : ""}.`
        );

        let parsed: { message?: string };
        try {
          parsed = JSON.parse(llm.text) as { message?: string };
        } catch {
          parsed = { message: llm.text };
        }

        const candidate = tidyMessage(parsed.message ?? "");
        const validated = MessageSchema.safeParse({ message: candidate });
        if (!validated.success) {
          lastProblem = `shape check failed (${validated.error.issues.map((i) => i.code).join(", ")})`;
          continue;
        }

        const problem = validateMessage(validated.data.message, business);
        if (problem) {
          lastProblem = problem;
          logger.warn(`[FacebookOutreach] Draft rejected: ${problem}`);
          continue;
        }

        return validated.data.message;
      } catch (error) {
        lastProblem = error instanceof Error ? error.message : String(error);
        logger.warn(`[FacebookOutreach] Attempt ${attempt}/2 failed: ${lastProblem}`);
      }
    }

    logger.warn(`[FacebookOutreach] Using the deterministic template for ${business.name}: ${lastProblem}`);
    return fallbackMessage(business);
  }

  /**
   * Makes sure the prospect HAS a Facebook message: generates and saves one
   * when a page URL exists and no message is stored yet. Returns the stored
   * message, or null when there is nothing to do (no page URL). Safe to call
   * repeatedly — the stored message is reused unless force is set.
   */
  async ensureFacebookMessage(
    prospectId: string,
    options: { force?: boolean } = {}
  ): Promise<string | null> {
    const prospect = await prospectPersistenceService.getProspectById(prospectId);
    if (!prospect) return null;

    // A message is channel-agnostic now: any social page or even an email is
    // enough to justify writing one. Only a prospect with no outreach target at
    // all is skipped.
    const snapshotSocials = prospect.businessSnapshot?.socialProfiles ?? [];
    const business = await persistenceService.getBusinessById(prospect.businessId);
    const enrichmentSocials = business?.enrichment?.socialProfiles ?? [];

    const facebookUrl =
      prospect.facebookUrl ??
      (await this.facebookUrlForBusiness(prospect.businessId));
    const hasAnyChannel =
      Boolean(facebookUrl) ||
      snapshotSocials.length > 0 ||
      enrichmentSocials.length > 0 ||
      Boolean(prospect.contactEmail);
    if (!hasAnyChannel) return null;

    if (!options.force && prospect.facebookMessage?.trim()) return prospect.facebookMessage;

    if (!business) return null;

    const audit = await this.auditForBusiness(prospect.businessId);
    const message = await this.generateFacebookMessage(business, audit);
    await prospectPersistenceService.updateFacebookMessage(prospectId, message);
    return message;
  }

  /**
   * Rewrites every stored message that predates the current structure so the
   * whole pipeline gets the new copy.
   */
  async rewriteStoredMessage(prospectId: string): Promise<string | null> {
    return this.ensureFacebookMessage(prospectId, { force: true });
  }

  /** The prospect row is the source of truth for the page URL; the business
   *  metadata is the fallback for rows created before the field existed. */
  private async facebookUrlForBusiness(businessId: string): Promise<string | null> {
    try {
      const business = await persistenceService.getBusinessById(businessId);
      return (business?.metadata?.facebookUrl as string | undefined) ?? null;
    } catch {
      return null;
    }
  }

  /** Latest stored audit (best-effort); the prompt works without it. */
  private async auditForBusiness(businessId: string): Promise<StoredAudit | null> {
    try {
      const { auditPersistenceService } = await import("@/services/auditPersistenceService");
      return (await auditPersistenceService.getLatestAudit(businessId)) ?? null;
    } catch {
      return null;
    }
  }
}

export const facebookOutreachService = new FacebookOutreachService();
