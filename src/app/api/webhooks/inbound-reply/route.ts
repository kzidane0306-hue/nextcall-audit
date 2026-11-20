import { NextRequest, NextResponse } from "next/server";

import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { getErrorMessage } from "@/lib/errors";
import { verifyMailgunSignature } from "@/lib/webhookEvents";
import { parseRawEmail } from "@/lib/rawMime";
import { inboundReplyService } from "@/services/inboundReplyService";

export const dynamic = "force-dynamic";

/**
 * Inbound email replies.
 *
 * Mailgun (Receiving → Routes, reply domain) forwards every reply as a signed
 * multipart POST:
 *   sender, recipient, subject, body-plain, timestamp, token, signature
 *
 * A JSON body is also accepted for smoke tests, authorised by the cron
 * secret — never by the signature (JSON has no Mailgun signature to check).
 *
 * Register the route with: action forward("https://<app>/api/webhooks/inbound-reply")
 */

export async function POST(request: NextRequest) {
  try {
    const contentType = request.headers.get("content-type") ?? "";
    let fields: {
      from: string;
      to?: string;
      subject?: string;
      body?: string;
      receivedAt?: string;
    };

    if (contentType.includes("multipart/form-data") || contentType.includes("x-www-form-urlencoded")) {
      const form = await request.formData();
      const timestamp = String(form.get("timestamp") ?? "");
      const token = String(form.get("token") ?? "");
      const signature = String(form.get("signature") ?? "");

      const signingKey = env.MAILGUN_WEBHOOK_SIGNING_KEY;
      if (signingKey && !verifyMailgunSignature(signingKey, timestamp, token, signature)) {
        logger.warn("[API /webhooks/inbound-reply] Bad Mailgun signature — refused.");
        return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
      }

      fields = {
        from: String(form.get("sender") ?? form.get("from") ?? ""),
        to: String(form.get("recipient") ?? form.get("to") ?? ""),
        subject: String(form.get("subject") ?? ""),
        body: String(form.get("body-plain") ?? form.get("stripped-text") ?? ""),
      };
    } else if (contentType.includes("text/plain")) {
      // Raw MIME forwarded by a Cloudflare Email Worker. There is no Mailgun
      // signature on this path, so the shared cron secret is the auth.
      const provided = request.headers.get("x-cron-secret") ?? "";
      if (!process.env.CRON_SECRET || provided !== process.env.CRON_SECRET) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
      const parsed = parseRawEmail(await request.text());
      const received = parsed.date ? new Date(parsed.date) : null;
      fields = {
        from: parsed.from,
        to: parsed.to,
        subject: parsed.subject,
        body: parsed.body,
        receivedAt:
          received && Number.isFinite(received.getTime()) ? received.toISOString() : undefined,
      };
    } else {
      const provided = request.headers.get("x-cron-secret") ?? "";
      if (!process.env.CRON_SECRET || provided !== process.env.CRON_SECRET) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
      const json = (await request.json().catch(() => null)) as {
        from?: string;
        to?: string;
        subject?: string;
        body?: string;
      } | null;
      if (!json?.from) {
        return NextResponse.json({ error: "Missing from" }, { status: 400 });
      }
      fields = { from: json.from, to: json.to, subject: json.subject, body: json.body };
    }

    if (!fields.from) {
      return NextResponse.json({ error: "Missing sender" }, { status: 400 });
    }

    const result = await inboundReplyService.record(fields);
    return NextResponse.json({ ok: true, stored: result.stored, matched: result.matched });
  } catch (error) {
    logger.error("[API /webhooks/inbound-reply] Failed:", getErrorMessage(error));
    return NextResponse.json({ error: "Inbound reply failed" }, { status: 500 });
  }
}
