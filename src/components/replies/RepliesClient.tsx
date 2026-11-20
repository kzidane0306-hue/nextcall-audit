"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { logger } from "@/lib/logger";
import { getErrorMessage } from "@/lib/errors";
import { formatRelativeTime } from "@/lib/notificationTypes";

interface SentEmailView {
  subject: string;
  body: string;
  sentAt: string;
  stage: number | null;
  provider: string | null;
}

interface InboundReply {
  id: string;
  prospectId: string | null;
  businessId: string | null;
  fromEmail: string;
  fromName: string | null;
  toEmail: string | null;
  subject: string;
  body: string;
  receivedAt: string;
  createdAt: string;
  sentEmail: SentEmailView | null;
}

/**
 * The replies inbox, thread-style: the email WE sent on top, the reply that
 * came back underneath — the way a mail client shows a conversation.
 */
export default function RepliesClient() {
  const [replies, setReplies] = useState<InboundReply[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/replies?limit=100", { cache: "no-store" });
      if (!response.ok) throw new Error(`Request failed (${response.status})`);
      const data = (await response.json()) as { replies?: InboundReply[] };
      setReplies(data.replies ?? []);
      setError(null);
    } catch (err) {
      logger.error("[RepliesClient] Fetch failed:", getErrorMessage(err));
      setError("Could not load replies. Try again in a moment.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between border border-[#2b3948] bg-[#10171e] px-3 py-2">
        <span className="text-xs font-semibold tracking-[0.14em] text-muted-foreground">
          INBOX // {loading ? "…" : `${replies.length} REPL${replies.length === 1 ? "Y" : "IES"}`}
        </span>
        <button
          type="button"
          onClick={() => {
            setLoading(true);
            void load();
          }}
          className="rounded border border-[#2b3948] px-2 py-1 text-[11px] font-semibold tracking-wide text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
        >
          REFRESH
        </button>
      </div>

      {error && (
        <div className="border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {!loading && replies.length === 0 && (
        <div className="border border-dashed border-[#2b3948] px-4 py-10 text-center text-xs text-muted-foreground">
          No replies yet. When a prospect answers an audit email, the conversation shows here — the
          email you sent and their reply — matched to its pipeline row, and the automated follow-ups
          stop for that prospect.
        </div>
      )}

      {replies.map((reply) => (
        <article key={reply.id} className="border border-[#2b3948] bg-[#10171e]">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2b3948] px-3 py-2">
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-sm font-semibold text-foreground">
                {reply.fromName ?? reply.fromEmail}
              </span>
              <span className="truncate text-[11px] text-muted-foreground">
                {reply.fromEmail}
                {reply.toEmail ? ` → ${reply.toEmail}` : ""}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-muted-foreground">
                {formatRelativeTime(reply.receivedAt)}
              </span>
              {reply.prospectId ? (
                <Link
                  href={`/dashboard/pipeline/${reply.prospectId}`}
                  className="rounded border border-[#2b3948] px-2 py-0.5 text-[11px] font-semibold tracking-wide text-primary transition-colors hover:bg-primary/10"
                >
                  OPEN PROSPECT
                </Link>
              ) : (
                <span className="text-[11px] italic text-muted-foreground">unmatched sender</span>
              )}
            </div>
          </header>

          {reply.sentEmail && (
            <section className="border-b border-dashed border-[#2b3948] bg-black/10 px-3 py-2">
              <div className="flex items-center gap-2 text-[10px] font-semibold tracking-[0.16em] text-muted-foreground">
                <span>SENT</span>
                <span className="text-muted-foreground/60">//</span>
                <span>{formatRelativeTime(reply.sentEmail.sentAt)}</span>
                {reply.sentEmail.provider && (
                  <span className="text-muted-foreground/60">// {reply.sentEmail.provider}</span>
                )}
              </div>
              <p className="mt-1 truncate text-xs font-semibold text-foreground/90">
                {reply.sentEmail.subject}
              </p>
              <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words font-sans text-[11px] leading-relaxed text-muted-foreground">
                {reply.sentEmail.body || "(no body stored)"}
              </pre>
            </section>
          )}

          <section className="px-3 py-2">
            <div className="flex items-center gap-2 text-[10px] font-semibold tracking-[0.16em] text-primary">
              <span>REPLIED</span>
              <span className="text-primary/50">//</span>
              <span className="text-muted-foreground">{formatRelativeTime(reply.receivedAt)}</span>
            </div>
            <p className="mt-1 truncate text-xs font-semibold text-foreground">{reply.subject}</p>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground/80">
              {reply.body || "(empty body)"}
            </pre>
          </section>
        </article>
      ))}
    </div>
  );
}
