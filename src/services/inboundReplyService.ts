import "server-only";

import { randomUUID } from "crypto";

import { getInboundRepliesCollection } from "@/lib/db";
import { logger } from "@/lib/logger";
import { getErrorMessage } from "@/lib/errors";
import { notificationService } from "@/services/notificationService";
import { prospectPersistenceService } from "@/services/prospectPersistenceService";
import { InboundReply } from "@/types";

/**
 * Inbound replies: what a prospect wrote back.
 *
 * Mailgun forwards every reply (Reply-To: REPLY_TO_EMAIL) to
 * /api/webhooks/inbound-reply as multipart; this service stores the message,
 * matches it to a pipeline prospect (plus-address first, then the sender's
 * address), rings the bell, and — the important part — STOPS the automated
 * follow-up sequence for that prospect. A human answering must never receive
 * another "just checking in" email from us.
 */

export interface InboundReplyInput {
  from: string;
  to?: string;
  subject?: string;
  body?: string;
  receivedAt?: string;
}

interface MatchedProspect {
  prospectId: string;
  businessId: string;
  businessName: string;
}

/** "Owner <owner@acme.com>" → "owner@acme.com". */
export function normalizeEmail(raw: string): string {
  const angle = /<([^>]+)>/.exec(raw);
  return (angle ? angle[1] : raw).trim().toLowerCase();
}

/** "Owner <owner@acme.com>" → "Owner". */
export function displayName(raw: string): string | null {
  const angle = /^\s*(.+?)\s*<[^>]+>\s*$/.exec(raw);
  const name = angle ? angle[1].replace(/^"|"$/g, "").trim() : "";
  return name || null;
}

class InboundReplyService {
  /** Performs ONE matching attempt per source and returns the first hit. */
  private async matchProspect(fromEmail: string, to: string): Promise<MatchedProspect | null> {
    // 1) Plus-addressed reply (reply+<prospectId>@…) — exact by construction.
    const plus = /reply\+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})@/i.exec(to);
    if (plus) {
      const prospect = await prospectPersistenceService.getProspectById(plus[1]);
      if (prospect) {
        return {
          prospectId: prospect.id,
          businessId: prospect.businessId,
          businessName: (prospect as unknown as { businessSnapshot?: { name?: string } }).businessSnapshot?.name ?? "Business",
        };
      }
    }

    // 2) The sender's own address — the address the audit email went to.
    const prospects = await prospectPersistenceService.getAllProspects();
    const hit = prospects.find(
      (p) => normalizeEmail(p.contactEmail ?? "") === fromEmail
    );
    if (hit) {
      return {
        prospectId: hit.id,
        businessId: hit.businessId,
        businessName: hit.businessSnapshot?.name ?? "Business",
      };
    }

    return null;
  }

  async record(input: InboundReplyInput): Promise<{ stored: boolean; matched: boolean }> {
    const fromEmail = normalizeEmail(input.from ?? "");
    if (!fromEmail) return { stored: false, matched: false };

    const subject = (input.subject ?? "").trim().slice(0, 300) || "(no subject)";
    const toEmail = input.to ? normalizeEmail(input.to) : null;

    let matched: MatchedProspect | null = null;
    try {
      matched = await this.matchProspect(fromEmail, toEmail ?? "");
    } catch (error) {
      logger.warn("[InboundReply] Matching failed:", getErrorMessage(error));
    }

    const reply: InboundReply = {
      id: randomUUID(),
      prospectId: matched?.prospectId ?? null,
      businessId: matched?.businessId ?? null,
      fromEmail,
      fromName: displayName(input.from ?? ""),
      toEmail,
      subject,
      body: (input.body ?? "").slice(0, 20_000),
      receivedAt: input.receivedAt ?? new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };

    try {
      const collection = await getInboundRepliesCollection();
      await collection.insertOne(reply);
    } catch (error) {
      logger.error("[InboundReply] Could not store the reply:", getErrorMessage(error));
      return { stored: false, matched: Boolean(matched) };
    }

    if (matched) {
      // A human answered: the automated sequence stops here.
      try {
        await prospectPersistenceService.setNextFollowUp(matched.prospectId, null);
      } catch (error) {
        logger.warn("[InboundReply] Could not clear nextFollowUpAt:", getErrorMessage(error));
      }
      try {
        await prospectPersistenceService.addNote(matched.prospectId, `Reply received — "${subject}"`);
      } catch (error) {
        logger.warn("[InboundReply] Could not add the note:", getErrorMessage(error));
      }
      try {
        await notificationService.notify({
          type: "REPLY_RECEIVED",
          title: `Reply from ${matched.businessName}`,
          body: `${fromEmail}: ${subject}`.slice(0, 300),
          href: `/dashboard/pipeline/${matched.prospectId}`,
          prospectId: matched.prospectId,
          businessId: matched.businessId,
          dedupeKey: `reply:${reply.id}`,
        });
      } catch (error) {
        logger.warn("[InboundReply] Could not notify:", getErrorMessage(error));
      }
    }

    logger.info(
      `[InboundReply] ${matched ? `Matched "${matched.businessName}"` : "Unmatched sender"}: ${fromEmail} — ${subject}`
    );
    return { stored: true, matched: Boolean(matched) };
  }

  async list(limit = 50): Promise<InboundReply[]> {
    try {
      const collection = await getInboundRepliesCollection();
      const rows = await collection
        .find({}, { sort: { createdAt: -1 }, limit })
        .toArray();
      return rows as unknown as InboundReply[];
    } catch (error) {
      logger.warn("[InboundReply] Could not list replies:", getErrorMessage(error));
      return [];
    }
  }
}

export const inboundReplyService = new InboundReplyService();
