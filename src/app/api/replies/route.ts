import { NextRequest, NextResponse } from "next/server";

import { logger } from "@/lib/logger";
import { getErrorMessage } from "@/lib/errors";
import { inboundReplyService } from "@/services/inboundReplyService";

export const dynamic = "force-dynamic";

/** The replies inbox — every inbound message, newest first (cookie-auth). */
export async function GET(request: NextRequest) {
  try {
    const requested = Number(new URL(request.url).searchParams.get("limit") ?? 50);
    const limit = Number.isFinite(requested) ? Math.min(200, Math.max(1, Math.floor(requested))) : 50;
    const replies = await inboundReplyService.list(limit);
    return NextResponse.json({ replies, limit });
  } catch (error) {
    logger.error("[API /replies] Failed:", getErrorMessage(error));
    return NextResponse.json({ error: "Failed to load replies" }, { status: 500 });
  }
}
