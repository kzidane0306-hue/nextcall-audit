import { NextRequest, NextResponse } from "next/server";
import { TooManyDocumentsToCountError } from "@datastax/astra-db-ts";
import { z } from "zod";
import { persistenceService } from "@/services/persistenceService";
import { prospectPersistenceService } from "@/services/prospectPersistenceService";
import { opportunityService } from "@/services/opportunityService";
import { pickBestEmailForBusiness } from "@/services/contactEmailPicker";
import { PipelineStatus } from "@/types";
import { logger } from "@/lib/logger";
import { notificationService } from "@/services/notificationService";
import { compareProspectsForPipeline } from "@/lib/pipelineSort";
import {
  getAuditsCollection,
  getBusinessesCollection,
  getOutreachCollection,
  getProspectsCollection,
} from "@/lib/db";
import { getErrorMessage } from "@/lib/errors";

const CreateProspectSchema = z.object({
  businessId: z.string().min(1),
});

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    const parsed = CreateProspectSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid request",
          details: parsed.error.issues,
        },
        { status: 400 }
      );
    }

    const { businessId } = parsed.data;

    const business = await persistenceService.getBusinessById(businessId);

    if (!business) {
      return NextResponse.json({ error: "Business not found" }, { status: 404 });
    }

    // Contact email: an address the operator typed wins; otherwise the same
    // priority rule the report backfill uses — an owner-looking mailbox that
    // carries the business name ("businessname@gmail.com") first, else the
    // first plausible address the audit or website notes mention.
    const contactEmail = pickBestEmailForBusiness(business);

    // Calculate Opportunity Score at add time
    const opportunityScore = opportunityService.calculateScore(business);

    const prospect = await prospectPersistenceService.createProspect(
      businessId,
      contactEmail,
      opportunityScore,
      business
    );

    if (!prospect) {
      throw new Error("Failed to create prospect.");
    }

    // Facebook page (read off the About screenshot's address bar) → the
    // pipeline's Facebook box. Screenshot-verified URLs ONLY: a Facebook link
    // the website crawl found on the business's site is often a dead or
    // generic page, so it never puts a prospect into the Facebook box.
    const facebookPageUrl = business.metadata?.facebookUrl as string | undefined;
    if (facebookPageUrl) {
      await prospectPersistenceService.setFacebookUrl(prospect.id, facebookPageUrl);
    }

    // In-app feed: a new prospect is the moment the pipeline list changes.
    await notificationService.notify({
      type: "PROSPECT_ADDED",
      title: `New prospect: ${business.name}`,
      body: contactEmail
        ? `Added to the pipeline · ${contactEmail}`
        : "Added to the pipeline — no contact email detected yet",
      href: `/dashboard/pipeline/${prospect.id}`,
      prospectId: prospect.id,
      businessId,
      dedupeKey: `prospect-added:${prospect.id}`,
    });

    return NextResponse.json({ prospect });
  } catch (error) {
    logger.error("[API /prospects] Creation failed:", getErrorMessage(error));

    return NextResponse.json(
      { error: "Failed to create prospect" },
      { status: 500 }
    );
  }
}

/* ============================================================================
 * GET — the pipeline list.
 *
 * This endpoint used to ask for one business and one audit PER PROSPECT. With
 * ~1000 prospects that is ~2000 database round-trips; at 2-3s each on the free
 * tier it never finished inside the function time limit, the request died, and
 * the pipeline page rendered empty. Everything here is now a bounded number of
 * batched queries, run in parallel waves.
 * ========================================================================== */

/**
 * One page of prospects per request. 100 is deliberate: it is exactly the
 * largest `$in` the Data API accepts, so the name and audit-score lookups each
 * stay a single query instead of fanning out into chunks.
 */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

/** Every status the pipeline can hold, so ALL can be summed without a full scan. */
const STATUSES: PipelineStatus[] = [
  "NEW",
  "READY_TO_CONTACT",
  "CONTACTED",
  "FOLLOW_UP",
  "QUALIFIED",
  "CONVERTED",
  "UNQUALIFIED",
  "CLOSED_LOST",
];

/** Counts are re-read at most once a minute; switching tabs costs nothing. */
const COUNT_TTL_MS = 60_000;

/**
 * The Data API refuses to count past 1,000 rows (TooManyDocumentsToCountError),
 * and the catch-all around every count here would turn that refusal into a
 * misleading 0 — an overflowing box would read as empty. When a box overflows
 * the cap, report the cap instead: the badge shows "1k+".
 */
async function capCount(promise: Promise<number>): Promise<number> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof TooManyDocumentsToCountError) return 1000;
    return 0;
  }
}
let countCache: { counts: Record<string, number>; at: number } | null = null;

/**
 * "Has a timestamp" as a filter the Data API actually evaluates correctly.
 *
 * `{ field: { $ne: null } }` also matches documents where the field is MISSING,
 * and `countDocuments` with `$ne` returns 0 even when rows exist. A timestamp
 * can never be older than the epoch, so a string range is the reliable way to
 * say "this really was opened/clicked".
 */
const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

/**
 * The Data API refuses `$in` with more than 100 values ("operator must have at
 * most 100 values"), so every id list is split before it reaches the database.
 * Silently swallowing that error is what made business names read "Unknown" and
 * every audit score read N/A.
 */
const IN_LIMIT = 100;

function chunk<T>(items: T[], size: number = IN_LIMIT): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

interface ProspectRow {
  id: string;
  businessId: string;
  businessSnapshot?: { name?: string } | null;
  [key: string]: unknown;
}

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    const status = searchParams.get("status") as PipelineStatus | null;
    const view = (searchParams.get("view") ?? status ?? "ALL").toUpperCase();
    const q = searchParams.get("q")?.trim() ?? "";

    const requested = Number(searchParams.get("limit") ?? DEFAULT_LIMIT);
    const limit = Number.isFinite(requested)
      ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(requested)))
      : DEFAULT_LIMIT;

    // Name / email search across the WHOLE pipeline, regardless of the
    // active box — the operator types a business name or an email and gets
    // the audit back.
    if (q.length >= 2) {
      const rows = await searchPage(q, limit);
      const enriched = await enrich(rows);
      return NextResponse.json({
        prospects: enriched,
        view: "SEARCH",
        q,
        limit,
        total: enriched.length,
        truncated: false,
      });
    }

    // The page and the box counts do not depend on each other.
    const [page, counts] = await Promise.all([loadPage(view, limit), loadCounts()]);
    const enriched = await enrich(page);

    return NextResponse.json({
      prospects: enriched,
      counts,
      view,
      limit,
      total: counts[view] ?? counts.ALL ?? 0,
      truncated: (counts[view] ?? 0) > enriched.length,
    });
  } catch (error) {
    logger.error("[API /prospects] Fetch failed:", getErrorMessage(error));

    return NextResponse.json({ error: "Failed to fetch prospects" }, { status: 500 });
  }
}

/** Escapes user input so it can be embedded in a $regex filter verbatim. */
function escapeRegExp(q: string): string {
  return q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Name / email search over the whole pipeline: matches business names and
 * any discovered email on the businesses collection, plus the prospect's own
 * contact email and snapshot email/name fields, then loads those prospects.
 * If the Data API rejects a regex filter, falls back to scanning the newest
 * rows in JavaScript — a degraded but working search.
 */
async function searchPage(q: string, limit: number): Promise<ProspectRow[]> {
  const rx = { $regex: escapeRegExp(q), $options: "i" };

  try {
    const businesses = await getBusinessesCollection();
    const bizDocs = (await businesses
      .find(
        {
          $or: [
            { name: rx },
            { "enrichment.preferredEmail": rx },
            { "enrichment.emails.address": rx },
          ],
        },
        { limit: 100, projection: { id: true } }
      )
      .toArray()) as unknown as { id?: string }[];

    const ids = bizDocs.map((doc) => doc.id).filter(Boolean) as string[];

    const or: Record<string, unknown>[] = [
      { contactEmail: rx },
      { "businessSnapshot.preferredEmail": rx },
      { "businessSnapshot.emails": rx },
      { "businessSnapshot.name": rx },
    ];
    for (const group of chunk(ids)) or.push({ businessId: { $in: group } });

    const collection = await getProspectsCollection();
    return (await collection
      .find({ $or: or }, { sort: { createdAt: -1 }, limit })
      .toArray()) as unknown as ProspectRow[];
  } catch (error) {
    logger.warn(
      `[API /prospects] Regex search unavailable, scanning recent rows instead: ${getErrorMessage(error)}`
    );
  }

  // Degraded path: scan the newest rows and match in JavaScript.
  const collection = await getProspectsCollection();
  const rows = (await collection
    .find({}, { sort: { createdAt: -1 }, limit: 200 })
    .toArray()) as unknown as ProspectRow[];
  const needle = q.toLowerCase();
  return rows.filter((row) => {
    const snap = (row.businessSnapshot ?? {}) as {
      name?: string;
      preferredEmail?: string;
      emails?: string[];
    };
    return [
      row.contactEmail,
      snap.name,
      snap.preferredEmail,
      ...(Array.isArray(snap.emails) ? snap.emails : []),
    ]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(needle));
  });
}

async function loadPage(view: string, limit: number): Promise<ProspectRow[]> {
  if (view === "OPENED" || view === "CLICKED") {
    return loadTrackedPage(view, limit);
  }

  const collection = await getProspectsCollection();
  // Newest first: the operator adds audits all day, and an unsorted Find
  // returns an arbitrary slab of the collection — which is exactly how fresh
  // prospects used to vanish from the Pipeline (it showed 100 of 680).
  const rows = await collection
    .find(filterForView(view), { sort: { createdAt: -1 }, limit })
    .toArray();
  return rows as unknown as ProspectRow[];
}

/**
 * The operator's boxes, not the raw database states.
 *
 * DUE NOW is "what I still owe today": audits that are ready but have never
 * been emailed, plus follow-ups due today or overdue. OPENED and CLICKED come
 * from the outreach records the webhooks and the tracking pixel update.
 */
function filterForView(view: string): Record<string, unknown> {
  if (view === "DUE") {
    return {
      $or: [
        { outreachState: "UNCONTACTED" },
        { nextFollowUpAt: { $lte: utcToday() } },
      ],
    };
  }

  if (view === "AWAITING") return { outreachState: "UNCONTACTED" };
  if (view === "EMAILED") return { outreachState: { $ne: "UNCONTACTED" } };
  // The Facebook box: prospects whose Facebook page is known and whose
  // message has not been sent yet. Plain equality — the Data API evaluates
  // it reliably (legacy rows never carry the field, so they stay out).
  if (view === "FACEBOOK") return { facebookStatus: "READY" };
  // The Instagram box: the same unsent-message pool narrowed to prospects
  // whose social data includes an Instagram profile. Membership is read from
  // the prospect's own snapshot — platform names on legacy rows, platform+url
  // pairs on new rows — so the box never needs business-collection lookups.
  // Marking the message sent (from ANY channel) flips facebookStatus to SENT,
  // which removes the row from this box and the Facebook box at once.
  if (view === "INSTAGRAM") {
    return {
      facebookStatus: "READY",
      $or: [
        { "businessSnapshot.socialProfiles.platform": "instagram" },
        { "businessSnapshot.socialPlatforms": "instagram" },
      ],
    };
  }
  if (view === "ALL") return {};

  if (STATUSES.includes(view as PipelineStatus)) {
    return { pipelineStatus: view };
  }

  return {};
}

/**
 * OPENED / CLICKED are read from the outreach records — that is where the
 * provider webhooks and the tracking pixel write the event. The prospects are
 * then loaded by id, so this never scans the whole pipeline.
 */
async function loadTrackedPage(
  view: "OPENED" | "CLICKED",
  limit: number
): Promise<ProspectRow[]> {
  const outreach = await getOutreachCollection();
  const filter =
    view === "OPENED"
      ? { status: "SENT", openedAt: { $gte: EPOCH_ISO } }
      : { status: "SENT", clickedAt: { $gte: EPOCH_ISO } };

  const records = (await outreach
    .find(filter, { limit: 200, projection: { prospectId: true } })
    .toArray()) as unknown as { prospectId?: string }[];

  const ids = [...new Set(records.map((r) => r.prospectId).filter(Boolean))].slice(
    0,
    limit
  ) as string[];

  if (ids.length === 0) return [];

  const collection = await getProspectsCollection();
  const rows = (
    await Promise.all(
      chunk(ids).map((group) =>
        collection.find({ id: { $in: group } }, { limit: group.length }).toArray()
      )
    )
  ).flat();

  return rows as unknown as ProspectRow[];
}

/**
 * Names and audit scores for the rows on screen, in two queries no matter how
 * many rows there are.
 */
async function enrich(rows: ProspectRow[]) {
  if (rows.length === 0) return [];

  const businessIds = [...new Set(rows.map((r) => r.businessId).filter(Boolean))];
  const [names, scores] = await Promise.all([
    loadBusinessNames(businessIds),
    loadAuditScores(businessIds),
  ]);

  return rows
    .map((row) => ({
      ...row,
      businessName:
        names.get(row.businessId) ||
        row.businessSnapshot?.name ||
        "Unknown business",
      auditScore: scores.get(row.businessId) ?? null,
    }))
    .sort(compareProspectsForPipeline as (a: unknown, b: unknown) => number);
}

async function loadBusinessNames(businessIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (businessIds.length === 0) return names;

  try {
    const collection = await getBusinessesCollection();
    const docs = (
      await Promise.all(
        chunk(businessIds).map((group) =>
          collection
            .find(
              { id: { $in: group } },
              { limit: group.length, projection: { id: true, name: true } }
            )
            .toArray()
        )
      )
    ).flat() as unknown as { id?: string; name?: string }[];

    for (const doc of docs) {
      if (doc.id) names.set(doc.id, doc.name ?? "");
    }
  } catch (error) {
    logger.warn(`[API /prospects] Business names unavailable: ${getErrorMessage(error)}`);
  }

  return names;
}

async function loadAuditScores(businessIds: string[]): Promise<Map<string, number>> {
  const scores = new Map<string, number>();
  const newest = new Map<string, string>();
  if (businessIds.length === 0) return scores;

  try {
    const collection = await getAuditsCollection();
    const docs = (
      await Promise.all(
        chunk(businessIds).map((group) =>
          collection
            .find(
              { businessId: { $in: group } },
              {
                limit: group.length,
                projection: { businessId: true, createdAt: true, "audit.overallScore": true },
              }
            )
            .toArray()
        )
      )
    ).flat() as unknown as {
      businessId?: string;
      createdAt?: string;
      audit?: { overallScore?: number };
    }[];

    for (const doc of docs) {
      const score = doc.audit?.overallScore;
      if (!doc.businessId || typeof score !== "number") continue;

      // Keep the newest audit per business, matching getLatestAudit().
      const createdAt = String(doc.createdAt ?? "");
      const previous = newest.get(doc.businessId);
      if (previous !== undefined && previous >= createdAt) continue;

      newest.set(doc.businessId, createdAt);
      scores.set(doc.businessId, score);
    }
  } catch (error) {
    logger.warn(`[API /prospects] Audit scores unavailable: ${getErrorMessage(error)}`);
  }

  return scores;
}

/**
 * One count per box, all in flight together. Counting the whole collection in a
 * single query is not possible — the Data API refuses past 1000 rows — so ALL is
 * summed from the per-status counts instead.
 */
async function loadCounts(): Promise<Record<string, number>> {
  const cached = countCache;
  if (cached && Date.now() - cached.at < COUNT_TTL_MS) return cached.counts;

  const collection = await getProspectsCollection();

  const [statusCounts, due, awaiting, opened, clicked, facebookReady, instagramReady] = await Promise.all([
    Promise.all(
      STATUSES.map((status) =>
        collection.countDocuments({ pipelineStatus: status }, 1000).catch(() => 0)
      )
    ),
    capCount(collection.countDocuments(filterForView("DUE"), 1000)),
    capCount(collection.countDocuments({ outreachState: "UNCONTACTED" }, 1000)),
    countTracked("OPENED"),
    countTracked("CLICKED"),
    capCount(collection.countDocuments({ facebookStatus: "READY" }, 1000)),
    capCount(collection.countDocuments(filterForView("INSTAGRAM"), 1000)),
  ]);

  const counts: Record<string, number> = {
    DUE: due,
    AWAITING: awaiting,
    OPENED: opened,
    CLICKED: clicked,
    FACEBOOK: facebookReady,
    INSTAGRAM: instagramReady,
  };

  STATUSES.forEach((status, index) => {
    counts[status] = statusCounts[index] ?? 0;
  });

  counts.ALL = STATUSES.reduce((sum, status) => sum + (counts[status] ?? 0), 0);

  // Derived, not queried: countDocuments with $ne is unreliable on this API,
  // and "everyone not awaiting" is exactly what the two totals already say.
  counts.EMAILED = Math.max(0, counts.ALL - counts.AWAITING);

  countCache = { counts, at: Date.now() };
  return counts;
}

async function countTracked(view: "OPENED" | "CLICKED"): Promise<number> {
  try {
    const outreach = await getOutreachCollection();
    const filter =
      view === "OPENED"
        ? { status: "SENT", openedAt: { $gte: EPOCH_ISO } }
        : { status: "SENT", clickedAt: { $gte: EPOCH_ISO } };

    return await outreach.countDocuments(filter, 1000);
  } catch (error) {
    logger.warn(`[API /prospects] ${view} count unavailable: ${getErrorMessage(error)}`);
    return 0;
  }
}