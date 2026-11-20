import { NextRequest, NextResponse } from "next/server";

import { logger } from "@/lib/logger";
import { getErrorMessage } from "@/lib/errors";
import { htmlToText } from "@/lib/rawMime";
import { inboundReplyService } from "@/services/inboundReplyService";
import { outreachPersistenceService } from "@/services/outreachPersistenceService";
import { InboundReply } from "@/types";

export const dynamic = "force-dynamic";

interface SentEmailView {
  subject: string;
  body: string;
  sentAt: string;
  stage: number | null;
  provider: string | null;
}

/** The stored outreach body may be HTML — the inbox shows readable text. */
function toReadableBody(body: string): string {
  if (/<\s*[a-z][\s\S]*>/i.test(body)) return htmlToText(body).slice(0, 20_000);
  return body.slice(0, 20_000);
}

async function withSentEmails(replies: InboundReply[]) {
  const cache = new Map<string, SentEmailView | null>();

  const out = [];
  for (const reply of replies) {
    let sentEmail: SentEmailView | null = null;

    if (reply.prospectId) {
      if (!cache.has(reply.prospectId)) {
        const history = await outreachPersistenceService.getOutreachHistory(reply.prospectId);
        const sent = history
          .filter((record) => Boolean(record.sentAt))
          .sort((a, b) => String(a.sentAt).localeCompare(String(b.sentAt)));
        const last = sent[sent.length - 1];
        cache.set(
          reply.prospectId,
          last
            ? {
                subject: last.subject,
                body: toReadableBody(last.body ?? ""),
                sentAt: last.sentAt,
                stage: (last.sequenceStage as number | null) ?? null,
                provider: last.provider ?? null,
              }
            : null
        );
      }
      sentEmail = cache.get(reply.prospectId) ?? null;
    }

    out.push({ ...reply, sentEmail });
  }

  return out;
}

/** The replies inbox — every inbound message, newest first (cookie-auth). */
export async function GET(request: NextRequest) {
  try {
    const requested = Number(new URL(request.url).searchParams.get("limit") ?? 50);
    const limit = Number.isFinite(requested) ? Math.min(200, Math.max(1, Math.floor(requested))) : 50;
    const replies = await inboundReplyService.list(limit);
    const enriched = await withSentEmails(replies);
    return NextResponse.json({ replies: enriched, limit });
  } catch (error) {
    logger.error("[API /replies] Failed:", getErrorMessage(error));
    return NextResponse.json({ error: "Failed to load replies" }, { status: 500 });
  }
}
