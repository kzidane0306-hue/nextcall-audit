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
import {
  filterForView,
  invalidatePipelineCache,
  loadPipelinePage,
} from "@/lib/pipelineCache";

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

    // The list cache must not hide the new row.
    invalidatePipelineCache();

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
/**
 * Ceiling for the in-JavaScript search fallback. Astra's Data API rejects
 * `$regex`, so name search degrades to a scan of the collections; the pipeline
 * is far above the old 200-document window, which hid most prospects.
 */
const MAX_SCAN_LIMIT = 5000;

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
    // Off the response path: the next name search reads the index instead of
    // scanning the pipeline again.
    warmSearchIndex();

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

type SearchIndexEntry = { id: string; text: string };

type SearchIndex = { builtAt: number; entries: SearchIndexEntry[] };

const SEARCH_INDEX_TTL_MS = 10 * 60 * 1000;
/** Rows per background walk step — keeps every query inside the 45 s budget. */
const SEARCH_WALK_ROWS = 200;
let searchIndex: SearchIndex | null = null;
let searchIndexBuild: Promise<SearchIndex> | null = null;

/** Lowercased haystack of every field the operator can reasonably type. */
function searchText(row: ProspectRow): string {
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
    .map((value) => String(value).toLowerCase())
    .join(" \u0000 ");
}

/**
 * Walks the pipeline in 200-row steps and publishes the index after each one.
 *
 * A single read of the whole collection takes ~50 s — past the 45 s command
 * timeout — so the old one-shot scan never finished and name search always
 * came back empty. Stepwise, every query stays around 4-7 s and a search
 * typed while the walk is still running answers from the rows indexed so far.
 */
async function buildSearchIndex(): Promise<SearchIndex> {
  const collection = await getProspectsCollection();
  const projection = {
    _id: 1,
    id: 1,
    contactEmail: 1,
    "businessSnapshot.name": 1,
    "businessSnapshot.preferredEmail": 1,
    "businessSnapshot.emails": 1,
  } as const;

  const entries: SearchIndexEntry[] = [];
  const seen = new Set<string>();

  for (let skip = 0; skip < MAX_SCAN_LIMIT; skip += SEARCH_WALK_ROWS) {
    // A sorted find is truncated at 50 documents, so each step is 4 slices.
    const offsets: number[] = [];
    for (let i = 0; i < SEARCH_WALK_ROWS; i += 50) offsets.push(skip + i);

    const slices = await Promise.all(
      offsets.map((offset) =>
        collection
          .find({}, { sort: { createdAt: -1 }, skip: offset, limit: 50, projection })
          .toArray()
      )
    );
    const rows = slices.flat() as unknown as (ProspectRow & { _id?: string; id?: string })[];
    if (rows.length === 0) break;

    for (const row of rows) {
      const id = String(row.id ?? row._id ?? "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const text = searchText(row);
      if (text) entries.push({ id, text });
    }

    // Publish progress: searches work against a growing index, not nothing.
    searchIndex = { builtAt: Date.now(), entries: [...entries] };
    if (rows.length < SEARCH_WALK_ROWS) break;
  }

  const built: SearchIndex = { builtAt: Date.now(), entries };
  searchIndex = built;
  return built;
}

async function getSearchIndex(): Promise<SearchIndexEntry[]> {
  if (searchIndex && Date.now() - searchIndex.builtAt < SEARCH_INDEX_TTL_MS) {
    return searchIndex.entries;
  }
  if (!searchIndexBuild) {
    searchIndexBuild = buildSearchIndex().finally(() => {
      searchIndexBuild = null;
    });
  }
  try {
    return (await searchIndexBuild).entries;
  } catch (error) {
    logger.warn(`[API /prospects] Search index build failed: ${getErrorMessage(error)}`);
    // A stale or partial index still answers; only a first-ever failure is empty.
    return searchIndex?.entries ?? [];
  }
}

/**
 * Builds the index off the request path so the first search is instant.
 * The list endpoint calls this; failures are logged inside getSearchIndex.
 */
function warmSearchIndex(): void {
  if (searchIndex && Date.now() - searchIndex.builtAt < SEARCH_INDEX_TTL_MS) return;
  void getSearchIndex();
}

/**
 * Name / email search over the pipeline.
 *
 * The Data API does not support `$regex` (it answers "Unsupported filter
 * operator '$regex'"), so there is no server-side text search to try: the
 * match runs against the background-built index, then the matching prospects
 * are loaded by id.
 */
async function searchPage(q: string, limit: number): Promise<ProspectRow[]> {
  const needle = q.toLowerCase();
  const entries = await getSearchIndex();

  const ids = entries.filter((entry) => entry.text.includes(needle)).map((entry) => entry.id);
  if (ids.length === 0) return [];

  const collection = await getProspectsCollection();
  const rows = (await collection
    .find({ id: { $in: ids.slice(0, limit) } }, { limit })
    .toArray()) as unknown as ProspectRow[];

  return rows.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
}

/**
 * The boxes are paged straight from Astra (lib/pipelineCache): a bounded,
 * newest-first page of 50-row slices. OPENED and CLICKED are read from the
 * outreach records the webhooks and the tracking pixel update.
 */
async function loadPage(view: string, limit: number): Promise<ProspectRow[]> {
  if (view === "OPENED" || view === "CLICKED") {
    return loadTrackedPage(view, limit);
  }

  return (await loadPipelinePage(view, limit)) as unknown as ProspectRow[];
}

/**
 * The operator's boxes, not the raw database states.
 *
 * DUE NOW is "what I still owe today": audits that are ready but have never
 * been emailed, plus follow-ups due today or overdue. OPENED and CLICKED come
 * from the outreach records the webhooks and the tracking pixel update.
 *
 * The filter definitions live in lib/pipelineCache so the box list and the box
 * count can never disagree; OPENED/CLICKED are handled by loadTrackedPage.
 */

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

  const [statusCounts, due, awaiting, opened, clicked, facebookReady, instagramReady, estimatedAll] =
    await Promise.all([
      // capCount, not `.catch(() => 0)`: a box with more than 1,000 rows used
      // to report 0 (the Data API refuses the count), so CONTACTED and
      // FOLLOW_UP badges read empty while holding thousands of prospects.
      Promise.all(
        STATUSES.map((status) =>
          capCount(collection.countDocuments({ pipelineStatus: status }, 1000))
        )
      ),
      capCount(collection.countDocuments(filterForView("DUE"), 1000)),
      capCount(collection.countDocuments({ outreachState: "UNCONTACTED" }, 1000)),
      countTracked("OPENED"),
      countTracked("CLICKED"),
      capCount(collection.countDocuments({ facebookStatus: "READY" }, 1000)),
      capCount(collection.countDocuments(filterForView("INSTAGRAM"), 1000)),
      // The real collection size — the per-status sum misses every row whose
      // status is absent or unknown, which made ALL read 90 on a 4,000-row
      // pipeline.
      collection.estimatedDocumentCount().catch(() => null),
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

  const statusSum = STATUSES.reduce((sum, status) => sum + (counts[status] ?? 0), 0);
  counts.ALL = typeof estimatedAll === "number" && estimatedAll > 0 ? estimatedAll : statusSum;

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