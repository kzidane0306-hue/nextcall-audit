import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { persistenceService } from "@/services/persistenceService";
import { prospectPersistenceService } from "@/services/prospectPersistenceService";
import { auditPersistenceService } from "@/services/auditPersistenceService";
import { outreachPersistenceService } from "@/services/outreachPersistenceService";
import { pickBestEmailForBusiness } from "@/services/contactEmailPicker";
import { logger } from "@/lib/logger";
import { SocialProfile, CrawlMetadata } from "@/types";
import { normalizeFacebookPageUrl } from "@/lib/facebookUrl";

import { getErrorMessage } from "@/lib/errors";
import { invalidatePipelineCache } from "@/lib/pipelineCache";
// 1. Define the Schema at the top level
const UpdateProspectSchema = z.object({
  status: z.enum(["NEW", "READY_TO_CONTACT", "CONTACTED", "FOLLOW_UP", "QUALIFIED", "CONVERTED", "UNQUALIFIED", "CLOSED_LOST"]).optional(),
  priority: z.enum(["HOT", "HIGH", "MEDIUM", "LOW"]).optional(),
  nextFollowUpAt: z.string().nullable().optional(),
  noteText: z.string().optional(),
  isSuppressed: z.boolean().optional(),             
  suppressionReason: z.string().nullable().optional(),
  contactEmail: z.string().email("Invalid email address").nullable().optional(),
  /** true = the operator sent the shared social message; false = undo. */
  facebookSent: z.boolean().optional(),
  /** Channel whose profile the operator opened before marking sent. */
  facebookSentVia: z.enum(["facebook", "instagram", "linkedin", "tiktok", "youtube", "twitter", "other", "messenger"]).optional(),
  /** Manual Facebook page URL fix (validated before it is stored). */
  facebookUrl: z.string().min(1).nullable().optional(),
  /** Operator-edited version of the short Facebook message. */
  facebookMessage: z.string().min(1).max(700).optional()
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Next.js 16: route params are asynchronous
    const { id } = await params;

    const prospect = await prospectPersistenceService.getProspectById(id);

    if (!prospect) {
      return NextResponse.json(
        { error: "Prospect not found" },
        { status: 404 }
      );
    }

    let business = await persistenceService.getBusinessById(prospect.businessId);
    if (!business && prospect.businessSnapshot) {
      // Reconstruct from snapshot if business document was removed
      const snap = prospect.businessSnapshot;
      business = {
        id: prospect.businessId,
        name: snap.name || "Unknown Business",
        phone: snap.phone || undefined,
        website: snap.website || undefined,
        location: snap.location || undefined,
        rating: snap.rating ?? undefined,
        reviewCount: snap.reviewCount ?? undefined,
        categories: snap.categories || undefined,
        sources: snap.sources,
        sourceProviders: snap.sourceProviders || undefined,
        providerIds: {},
        enrichment: snap.enrichmentStatus ? {
          status: snap.enrichmentStatus,
          completedAt: snap.enrichmentCompletedAt || undefined,
          preferredEmail: snap.preferredEmail || undefined,
          emails: snap.emails?.map(a => ({ address: a, type: 'UNKNOWN' as const, sourceUrl: '', sourceType: 'VISIBLE_TEXT' as const, confidence: 0 })) || undefined,
          booking: snap.bookingDetected ? { detected: true, url: snap.bookingUrl || undefined } : undefined,
          socialProfiles: snap.socialProfiles?.map(s => ({ ...s, sourceUrl: "prospect snapshot", confidence: 0 })) || snap.socialPlatforms?.map(p => ({ platform: p as SocialProfile["platform"], url: "", sourceUrl: "", confidence: 0 })) || undefined,
          crawlMetadata: snap.crawlQuality ? { crawlQuality: snap.crawlQuality as CrawlMetadata['crawlQuality'], pagesAttempted: 0, pagesSuccessful: 0, pagesFailed: 0, pagesVisited: [], renderingRequired: false, crawlDurationMs: 0 } : undefined,
        } : undefined,
      };
    } else if (!business) {
      business = {
        id: prospect.businessId,
        name: "Business data unavailable",
        sources: [],
        providerIds: {},
      };
    }
    const latestAudit = await auditPersistenceService.getLatestAudit(prospect.businessId);
    const outreachHistory = await outreachPersistenceService.getOutreachHistory(prospect.id);

    // Auto-fill the contact email from what the audit found when the prospect
    // does not have one yet, so the detail page opens with the address already
    // in the box instead of waiting to be pasted by hand. Persisted, so every
    // send path (manual button, auto-send, follow-ups) sees the same address.
    let effectiveProspect = prospect;
    let contactEmailAutoFilled = false;
    if (!prospect.contactEmail) {
      const resolved = pickBestEmailForBusiness(business);
      if (resolved) {
        await prospectPersistenceService.updateContactEmail(prospect.id, resolved);
        effectiveProspect = { ...prospect, contactEmail: resolved };
        contactEmailAutoFilled = true;
        logger.info(
          `[API /prospects/[id]] Auto-filled contact email for ${prospect.id} from the audit: ${resolved}`
        );
      }
    }

    return NextResponse.json({
      prospect: effectiveProspect,
      business,
      audit: latestAudit?.audit || null,
      aiReport: latestAudit?.aiReport || null,
      outreachHistory,
      contactEmailAutoFilled,
    });
  } catch (error) {
    logger.error("[API /prospects/[id]] Fetch failed:", getErrorMessage(error));
    return NextResponse.json(
      { error: "Failed to fetch prospect details" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Next.js 16: route params are asynchronous
    const { id } = await params;
    
    const body = await request.json();
    const parsed = UpdateProspectSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }

    const { status, priority, nextFollowUpAt, noteText, isSuppressed, suppressionReason, contactEmail, facebookSent, facebookSentVia, facebookUrl, facebookMessage } = parsed.data;

    // Empty PATCH body signals "mark as viewed"
    if (
      !status &&
      !priority &&
      !noteText &&
      !nextFollowUpAt &&
      isSuppressed === undefined &&
      contactEmail === undefined &&
      facebookSent === undefined &&
      facebookSentVia === undefined &&
      facebookUrl === undefined &&
      facebookMessage === undefined
    ) {
      await prospectPersistenceService.markAsViewed(id);
    }

    if (status) await prospectPersistenceService.updateStatus(id, status);
    // A manual priority change sets only the level — keep the computed
    // score/breakdown so list sorting still works
    if (priority) await prospectPersistenceService.updatePriorityLevel(id, priority);
    if (nextFollowUpAt !== undefined) await prospectPersistenceService.setNextFollowUp(id, nextFollowUpAt);
    if (noteText) await prospectPersistenceService.addNote(id, noteText);
    if (contactEmail !== undefined) await prospectPersistenceService.updateContactEmail(id, contactEmail);

    // Facebook outreach: mark sent / undo, or fix the page URL by hand
    if (facebookUrl !== undefined) {
      if (facebookUrl === null) {
        await prospectPersistenceService.resetFacebookSent(id);
      } else {
        const identity = normalizeFacebookPageUrl(facebookUrl);
        if (!identity) {
          return NextResponse.json(
            { error: "That does not look like a Facebook page URL." },
            { status: 400 }
          );
        }
        await prospectPersistenceService.setFacebookUrl(id, identity.url);
      }
    }
    if (facebookSent === true) await prospectPersistenceService.markFacebookSent(id, facebookSentVia);
    if (facebookSent === false) await prospectPersistenceService.resetFacebookSent(id);
    if (facebookMessage) await prospectPersistenceService.updateFacebookMessage(id, facebookMessage);
    
    // Handle suppression update
    if (isSuppressed !== undefined) {
      await prospectPersistenceService.updateSuppression(id, isSuppressed, suppressionReason || null);
    }

    // Any edit can move a row between boxes — drop the list cache.
    invalidatePipelineCache();

    const updatedProspect = await prospectPersistenceService.getProspectById(id);
    return NextResponse.json({ prospect: updatedProspect });

  } catch (error) {
    logger.error("[API /prospects/[id]] Update failed:", getErrorMessage(error));
    return NextResponse.json({ error: "Failed to update prospect" }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const prospect = await prospectPersistenceService.getProspectById(id);
    if (!prospect) {
      return NextResponse.json({ error: "Prospect not found" }, { status: 404 });
    }

    // Delete the prospect plus everything tied to it: outreach history,
    // audit records, and the business document itself.
    await prospectPersistenceService.deleteProspect(id);
    await outreachPersistenceService.deleteOutreachForProspect(id);
    await auditPersistenceService.deleteAuditsForBusiness(prospect.businessId);
    await persistenceService.deleteBusiness(prospect.businessId);

    invalidatePipelineCache();

    logger.info(`[API /prospects/[id]] Deleted prospect ${id} (business ${prospect.businessId}).`);

    return NextResponse.json({ deleted: true });
  } catch (error) {
    logger.error("[API /prospects/[id]] Delete failed:", getErrorMessage(error));
    return NextResponse.json({ error: "Failed to delete prospect" }, { status: 500 });
  }
}