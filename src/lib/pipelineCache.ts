import "server-only";

import { getProspectsCollection } from "@/lib/db";
import { logger } from "@/lib/logger";
import { getErrorMessage } from "@/lib/errors";
import { PipelineStatus } from "@/types";

/**
 * Pipeline pages, queried straight from Astra and cached per (view, limit).
 *
 * Why not one big in-memory scan: the collection is ~4,000 documents and the
 * Data API serves them at roughly 10-13 ms per row, so reading the whole
 * collection takes ~50 s — longer than the 45 s request timeout, which is
 * exactly why the pipeline page used to answer 500. A bounded page is cheap:
 * 200 rows in 1.7-6.8 s depending on the filter.
 *
 * Two Data API quirks shape this module:
 *   1. ANY sorted query is silently truncated to 50 documents (no error), so a
 *      page larger than 50 is fetched as parallel 50-row slices using `skip`,
 *      which does work with `sort`.
 *   2. `$regex` is not a supported filter operator, so the boxes are plain
 *      equality/range filters (see filterForView).
 */

export type PipelineRow = {
  id: string;
  businessId: string;
  createdAt?: string;
  pipelineStatus?: string;
  outreachState?: string;
  facebookStatus?: string;
  contactEmail?: string | null;
  nextFollowUpAt?: string | null;
  businessSnapshot?: {
    name?: string;
    socialProfiles?: (string | { platform?: string })[];
    socialPlatforms?: string[];
    [key: string]: unknown;
  } | null;
  _id?: string;
  [key: string]: unknown;
};

/** Astra truncates a sorted find at 50 documents; pages are fetched in 50s. */
const PAGE_CHUNK = 50;
/** Ceiling for one pipeline page (matches MAX_LIMIT in the API route). */
const MAX_ROWS = 200;
/** Pages are reused for a minute so switching boxes costs nothing. */
const PAGE_TTL_MS = 60_000;

const PROJECTION = {
  _id: 1,
  id: 1,
  businessId: 1,
  createdAt: 1,
  pipelineStatus: 1,
  outreachState: 1,
  facebookStatus: 1,
  contactEmail: 1,
  nextFollowUpAt: 1,
  "businessSnapshot.name": 1,
  "businessSnapshot.socialProfiles": 1,
  "businessSnapshot.socialPlatforms": 1,
} as const;

type PageCacheEntry = { at: number; rows: PipelineRow[] };
const pageCache = new Map<string, PageCacheEntry>();
const inFlight = new Map<string, Promise<PipelineRow[]>>();

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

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

/**
 * The operator's boxes as Data API filters. Also used by the route's box
 * counts, so a box and its badge can never disagree about what it holds.
 */
export function filterForView(view: string): Record<string, unknown> {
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
  if (view === "INSTAGRAM") {
    return {
      facebookStatus: "READY",
      $or: [
        { "businessSnapshot.socialProfiles.platform": "instagram" },
        { "businessSnapshot.socialPlatforms": "instagram" },
      ],
    };
  }

  if (STATUSES.includes(view as PipelineStatus)) return { pipelineStatus: view };

  return {};
}

function cacheKey(view: string, limit: number): string {
  return `${view}:${limit}`;
}

/** Newest-first page, fetched as parallel 50-row slices (sorted finds cap at 50). */
async function fetchPage(view: string, want: number): Promise<PipelineRow[]> {
  const collection = await getProspectsCollection();
  const filter = filterForView(view);

  const offsets: number[] = [];
  for (let skip = 0; skip < want; skip += PAGE_CHUNK) offsets.push(skip);

  const slices = await Promise.all(
    offsets.map((skip) =>
      collection
        .find(filter, {
          sort: { createdAt: -1 },
          skip,
          limit: PAGE_CHUNK,
          projection: PROJECTION,
        })
        .toArray()
    )
  );

  // Rows can shift between slices when something is inserted mid-flight, so a
  // duplicate is dropped and the page is re-sorted by createdAt.
  const seen = new Set<string>();
  const rows: PipelineRow[] = [];
  for (const slice of slices) {
    for (const row of slice as unknown as PipelineRow[]) {
      const key = String(row._id ?? row.id ?? "");
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      rows.push(row);
    }
  }

  rows.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
  return rows.slice(0, want);
}

/** Newest-first page for a box, served from a 60 s cache when warm. */
export async function loadPipelinePage(view: string, limit: number): Promise<PipelineRow[]> {
  const want = Math.min(MAX_ROWS, Math.max(1, Math.floor(limit) || MAX_ROWS));
  const key = cacheKey(view, want);

  const cached = pageCache.get(key);
  if (cached && Date.now() - cached.at < PAGE_TTL_MS) return cached.rows;

  let pending = inFlight.get(key);
  if (!pending) {
    pending = fetchPage(view, want)
      .then((rows) => {
        pageCache.set(key, { at: Date.now(), rows });
        return rows;
      })
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, pending);
  }

  try {
    return await pending;
  } catch (error) {
    logger.warn(`[PipelineCache] Page ${view} failed: ${getErrorMessage(error)}`);
    // A stale page beats an error screen.
    if (cached) return cached.rows;
    throw error;
  }
}

/** Drops every cached page so the next read reloads from the database. */
export function invalidatePipelineCache(): void {
  pageCache.clear();
}
