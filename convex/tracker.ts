import { readReport, reportStats, rotateReports } from "./resume_reports";
import { assertNotMaintenance } from "./maintenance";
import type { WithoutSystemFields } from "convex/server";
import type { Doc } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import { applyStatus, removeIfUnprogressed } from "./ledger";
import { postingIdentity, preferredApplyUrl } from "./ingest_extract";
import { isClosed } from "./liveness";
import { canonicalTerm } from "./watch_types";
import { effectiveItem, isBlankTerm } from "./match_overrides";
import {
  createManualApplicationInLedger,
  manualApplicationDraftValidator,
} from "./manual_applications";

// Query/mutation functions backing the ConvexStore TrackerStore driver
// (src/store.py). Every endpoint - reads and writes - checks the secret
// passed by the driver against TRACKER_SECRET, so only someone holding the
// secret can read or mutate state. Reads are gated too: the queries return
// per-user tracker data (ticks, ledger, matches) that must not be exposed to
// anyone who merely learns the deployment URL. The driver's Python side
// returns {"status":"error"} and surfaces `errorMessage` when these throw, so
// callers degrade exactly as they do on other API errors.

// The TRACKER_SECRET env var set in the Convex dashboard.
function checkSecret(secret: string) {
  assertNotMaintenance();
  if (secret !== process.env.TRACKER_SECRET) {
    throw new Error("bad secret");
  }
}

const TICK_FIELDS = ["applied", "saved", "dismissed"] as const;

// -- ticks --------------------------------------------------------------

export const getTicks = query({
  args: { user: v.string(), secret: v.string() },
  handler: async (ctx, { user, secret }) => {
    checkSecret(secret);
    const rows = await ctx.db
      .query("ticks")
      .withIndex("by_user", (q) => q.eq("user", user))
      .collect();
    return rows.map((r) => ({
      short: r.short,
      applied: r.applied,
      saved: r.saved,
      dismissed: r.dismissed,
    }));
  },
});

export const setTicks = mutation({
  args: {
    user: v.string(),
    writes: v.array(
      v.object({
        short: v.string(),
        field: v.string(),
        value: v.boolean(),
      }),
    ),
    secret: v.string(),
  },
  handler: async (ctx, { user, writes, secret }) => {
    checkSecret(secret);
    for (const w of writes) {
      if (!(TICK_FIELDS as readonly string[]).includes(w.field)) {
        throw new Error("bad field");
      }
      const existing = await ctx.db
        .query("ticks")
        .withIndex("by_user_short", (q) =>
          q.eq("user", user).eq("short", w.short),
        )
        .first();
      // Ticking applied is what creates the application. Until this existed
      // the ledger was only ever written by the watcher, which mirrors
      // item["applied"] out of its own run state: a tick made in the web UI
      // did not reach the tracker until the next cron (up to 2h), and a
      // manually ingested job - which lives only in this table and never in
      // that run state - could never reach it at all. Writing here makes both
      // immediate. applyStatus backfills the display snapshot from `matches`,
      // so manual rows render properly too.
      if (w.field === "applied") {
        if (w.value) {
          await applyStatus(ctx.db, { user, short: w.short, status: "applied" });
        } else {
          await removeIfUnprogressed(ctx.db, { user, short: w.short });
        }
      }
      if (existing) {
        await ctx.db.patch(existing._id, {
          [w.field]: w.value,
          updatedAt: Date.now(),
        });
      } else {
        // Creating the first tick row must preserve flags already visible
        // from the snapshot. Otherwise hiding a duplicate would also clear
        // its applied/saved state, since ticks override the snapshot.
        const match = await ctx.db.query("matches")
          .withIndex("by_user_short", (q) => q.eq("user", user).eq("short", w.short))
          .first();
        await ctx.db.insert("ticks", {
          user,
          short: w.short,
          applied: match?.item?.applied === true,
          saved: match?.item?.saved === true,
          dismissed: match?.item?.dismissed === true,
          [w.field]: w.value,
          updatedAt: Date.now(),
        });
      }
    }
  },
});

// -- applications ledger ---------------------------------------------------

export const createManualApplication = mutation({
  args: {
    user: v.string(),
    requestId: v.string(),
    draft: manualApplicationDraftValidator,
    secret: v.string(),
  },
  handler: async (ctx, { user, requestId, draft, secret }) => {
    checkSecret(secret);
    return createManualApplicationInLedger(ctx.db, { user, requestId, draft });
  },
});

export const getLedger = query({
  args: { user: v.string(), secret: v.string() },
  handler: async (ctx, { user, secret }) => {
    checkSecret(secret);
    const rows = await ctx.db
      .query("applications")
      .withIndex("by_user", (q) => q.eq("user", user))
      .collect();
    return rows.map((r) => ({
      short: r.short,
      status: r.status,
      note: r.note,
      history: r.history,
      snapshot: r.snapshot,
      createdAt: r.createdAt,
      dueAt: r.dueAt,
      snoozedUntil: r.snoozedUntil,
    }));
  },
});

// Deadline + snooze writes live outside applyStatus on purpose: applyStatus
// no-ops on a repeated status, which would swallow half of all deadline edits,
// and neither field is a history event (src/ledger.py knows nothing of them).
// Both require an existing ledger row - a deadline on a job you never applied
// to has nowhere to live, and the caller treats {ok:false} as "tick applied
// first".
export const setDueAt = mutation({
  args: {
    user: v.string(),
    short: v.string(),
    dueAt: v.union(v.string(), v.null()),
    secret: v.string(),
  },
  handler: async (ctx, { user, short, dueAt, secret }) => {
    checkSecret(secret);
    const existing = await ctx.db
      .query("applications")
      .withIndex("by_user_short", (q) => q.eq("user", user).eq("short", short))
      .first();
    if (!existing) return { ok: false as const, error: "application not found" };
    await ctx.db.patch(existing._id, { dueAt: dueAt ?? undefined });
    return { ok: true as const };
  },
});

export const setSnooze = mutation({
  args: {
    user: v.string(),
    short: v.string(),
    snoozedUntil: v.union(v.string(), v.null()),
    secret: v.string(),
  },
  handler: async (ctx, { user, short, snoozedUntil, secret }) => {
    checkSecret(secret);
    const existing = await ctx.db
      .query("applications")
      .withIndex("by_user_short", (q) => q.eq("user", user).eq("short", short))
      .first();
    if (!existing) return { ok: false as const, error: "application not found" };
    await ctx.db.patch(existing._id, { snoozedUntil: snoozedUntil ?? undefined });
    return { ok: true as const };
  },
});

export const recordStatus = mutation({
  args: {
    user: v.string(),
    short: v.string(),
    status: v.string(),
    note: v.optional(v.string()),
    snapshot: v.optional(v.any()),
    secret: v.string(),
  },
  handler: async (ctx, { user, short, status, note, snapshot, secret }) => {
    checkSecret(secret);
    // Shared ledger write (convex/ledger.ts): same-status dedupe, history
    // append, create-if-missing, and snapshot backfill from the matches table
    // when no snapshot is available - mail-sync writes go through the same
    // helper so the two paths can't drift.
    await applyStatus(ctx.db, { user, short, status, note, snapshot });
  },
});

// -- match snapshot --------------------------------------------------------

/** The user's digest row, if any (see `matchDigests` in schema.ts). */
async function loadDigest(ctx: MutationCtx | QueryCtx, user: string) {
  return ctx.db
    .query("matchDigests")
    .withIndex("by_user", (q) => q.eq("user", user))
    .first();
}

/** "short:hash" lines -> Map. Malformed lines are ignored. */
export function unpackDigest(packed: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of (packed ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) out.set(line.slice(0, i), line.slice(i + 1));
  }
  return out;
}

export function packDigest(hashes: Map<string, string>): string {
  return [...hashes].map(([short, hash]) => `${short}:${hash}`).join("\n");
}

/** Write `hashes` (and optionally `sweptAt`) to the user's digest row,
 * creating it on first use. */
async function saveDigest(
  ctx: MutationCtx,
  user: string,
  existing: Doc<"matchDigests"> | null,
  hashes: Map<string, string>,
  sweptAt?: number,
) {
  const patch: { packed: string; sweptAt?: number } = { packed: packDigest(hashes) };
  if (sweptAt !== undefined) patch.sweptAt = sweptAt;
  if (existing) {
    await ctx.db.patch(existing._id, patch);
  } else {
    await ctx.db.insert("matchDigests", { user, ...patch });
  }
}

/** Drop `short` from the user's digest so the watcher pushes it again if it
 * is still in its state. No-op when there is no digest or no entry. */
export async function forgetDigestEntry(ctx: MutationCtx, user: string, short: string) {
  const digest = await loadDigest(ctx, user);
  if (!digest) return;
  const hashes = unpackDigest(digest.packed);
  if (!hashes.delete(short)) return;
  await saveDigest(ctx, user, digest, hashes);
}

/**
 * The watcher's view of what it already pushed: {packed, sweptAt} ("short:hash"
 * lines, see schema.ts), or null before the first digest-aware push. One
 * small document, so the watcher can skip unchanged matches without reading
 * the matches table.
 */
export const getMatchDigest = query({
  args: { user: v.string(), secret: v.string() },
  handler: async (ctx, { user, secret }) => {
    checkSecret(secret);
    const digest = await loadDigest(ctx, user);
    if (!digest) return null;
    return { packed: digest.packed, sweptAt: digest.sweptAt ?? null };
  },
});

export const pushMatches = mutation({
  args: {
    user: v.string(),
    items: v.array(v.any()),
    secret: v.string(),
  },
  handler: async (ctx, { user, items, secret }) => {
    checkSecret(secret);
    // Pure upsert: the driver chunks a large snapshot across several calls,
    // so a prune here would delete every earlier chunk's rows. See
    // pruneMatches, called after the chunks with the whole kept set.
    //
    // An item may carry a transient `hash` (the watcher's content hash of the
    // item as sent). It is recorded in the user's digest, never on the row,
    // so the next run can skip the item while it stays unchanged. Callers
    // that send no hash (the preview seed, tests) leave the digest alone.
    const digest = await loadDigest(ctx, user);
    let hashes: Map<string, string> | null = null;
    for (const item of items) {
      const short = item.short;
      const hash = typeof item.hash === "string" ? item.hash : null;
      if ("hash" in item) delete item.hash;
      if (hash) {
        hashes ??= unpackDigest(digest?.packed);
        hashes.set(short, hash);
      }
      // The watcher attaches acquired JD text as a transient `jd` field so
      // the snapshot item itself stays lean; it lands in the row's
      // jobDescription column (where requestBuild/getJobDescription read),
      // and never overwrites a JD that is already on the row - the row's
      // copy may be a user paste.
      const jd = typeof item.jd === "string" ? item.jd : null;
      if ("jd" in item) delete item.jd;
      const existing = await ctx.db
        .query("matches")
        .withIndex("by_user_short", (q) =>
          q.eq("user", user).eq("short", short),
        )
        .first();
      if (existing?.item?.url && item.url
          && postingIdentity(existing.item.url)
          && postingIdentity(existing.item.url) === postingIdentity(item.url)) {
        item.url = preferredApplyUrl(existing.item.url, item.url);
      }
      // A blank incoming term - including the watcher's "Unknown term"
      // display sentinel, sent on every push - never erases a known one:
      // the stored term may come from the JD backfill (term_backfill.ts),
      // which the watcher's title-only view of the job cannot see.
      if (existing && isBlankTerm(item.term) && !isBlankTerm(existing.item?.term)) {
        item.term = existing.item.term;
        if (existing.item.termConfidence) item.termConfidence = existing.item.termConfidence;
      }
      const row: WithoutSystemFields<Doc<"matches">> = { user, short, item, pushedAt: Date.now() };
      if (jd && !existing?.jobDescription) {
        row.jobDescription = jd;
      }
      if (existing) {
        await ctx.db.patch(existing._id, row);
      } else {
        await ctx.db.insert("matches", row);
      }
    }
    if (hashes) await saveDigest(ctx, user, digest, hashes);
  },
});

/** Rows scanned per pruneMatches call; the driver loops on the cursor. */
export const PRUNE_PAGE = 500;

/** True when the user has acted on `short` in a way that makes it history:
 * applied or saved (tick row, else the snapshot flags), or an applications
 * ledger entry. Such rows are never pruned. */
async function isProtected(ctx: MutationCtx, row: Doc<"matches">): Promise<boolean> {
  const tick = await ctx.db
    .query("ticks")
    .withIndex("by_user_short", (q) => q.eq("user", row.user).eq("short", row.short))
    .first();
  // Tick rows override the snapshot flags, exactly as the web app reads them.
  const applied = tick ? tick.applied : row.item?.applied === true;
  const saved = tick ? tick.saved : row.item?.saved === true;
  if (applied || saved) return true;
  const ledger = await ctx.db
    .query("applications")
    .withIndex("by_user_short", (q) => q.eq("user", row.user).eq("short", row.short))
    .first();
  return ledger !== null;
}

/**
 * Delete watcher rows that are no longer wanted, one page of PRUNE_PAGE rows
 * per call. A row goes when it is absent from `keep` (the watcher's whole
 * state list) or, with `cutoff` (YYYY-MM-DD), when its item was added before
 * that date. Never deleted: manually added rows, and rows the user applied
 * to, saved, or has a ledger entry for (isProtected). Deleted rows also leave
 * the digest. When the last page is done and a cutoff was given, the
 * digest's `sweptAt` is stamped so the watcher can sweep about once a day.
 *
 * Returns {isDone, cursor, deleted}; the driver calls again with `cursor`
 * until isDone. Paging is what keeps a large table inside one mutation's
 * limits (the single-call version failed at ~9k rows).
 */
export const pruneMatches = mutation({
  args: {
    user: v.string(),
    // Either form. `keepPacked` (newline-separated shorts) is what the
    // watcher sends: a Convex array holds at most 8,192 values and the
    // watcher's state list is larger than that, which is what made the
    // single-array version fail on every run.
    keep: v.optional(v.array(v.string())),
    keepPacked: v.optional(v.string()),
    secret: v.string(),
    cutoff: v.optional(v.string()),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, { user, keep, keepPacked, secret, cutoff, cursor }) => {
    checkSecret(secret);
    const kept = new Set(keep ?? []);
    for (const short of (keepPacked ?? "").split("\n")) {
      if (short) kept.add(short);
    }
    const page = await ctx.db
      .query("matches")
      .withIndex("by_user", (q) => q.eq("user", user))
      // Byte cap as in migrations.ts: rows can carry up to 20k chars of JD.
      .paginate({
        cursor: cursor ?? null,
        numItems: PRUNE_PAGE,
        maximumBytesRead: 4 * 1024 * 1024,
      });
    const digest = await loadDigest(ctx, user);
    let hashes: Map<string, string> | null = null;
    let deleted = 0;
    for (const row of page.page) {
      // Manually ingested rows are outside the watcher's snapshot: they live
      // only in this table, never in the run state that builds `keep`. Pruning
      // them would delete every hand-added job on the next watcher run (the
      // cron is every 2h), so the snapshot only governs the rows it owns.
      if (row.item?.source === "manual") continue;
      const added = row.item?.added;
      const expired = cutoff !== undefined && typeof added === "string"
        && added !== "" && added < cutoff;
      if (kept.has(row.short) && !expired) continue;
      if (await isProtected(ctx, row)) continue;
      await ctx.db.delete(row._id);
      deleted += 1;
      if (digest) {
        hashes ??= unpackDigest(digest.packed);
        hashes.delete(row.short);
      }
    }
    const stamp = page.isDone && cutoff !== undefined ? Date.now() : undefined;
    if (hashes || stamp !== undefined) {
      await saveDigest(ctx, user, digest, hashes ?? unpackDigest(digest?.packed), stamp);
    }
    return { isDone: page.isDone, cursor: page.continueCursor, deleted };
  },
});

/**
 * Remove a single match, permanently for hand-added jobs.
 *
 * Distinct from hiding, which only sets the `dismissed` tick and leaves the row
 * in place under the Hidden filter. Until this existed the only thing that ever
 * deleted a match was the watcher's snapshot prune, so a manually added job -
 * which that prune deliberately skips - could never be removed at all.
 *
 * The ingest records for the job go with it, otherwise the next attempt to add
 * the same URL is refused by a record whose match no longer exists.
 *
 * Deliberately untouched:
 *  - the applications ledger, which is the permanent record of an application
 *    and is never pruned;
 *  - the ticks row, so re-adding the same job restores its applied/saved state
 *    rather than silently losing it.
 *
 * `willReturn` reports that this row came from the watcher rather than a manual
 * add, so deleting it only lasts until the next watcher run re-pushes it. The
 * caller decides what to do about that; hiding is usually what was wanted.
 */
export const deleteMatch = mutation({
  args: { user: v.string(), short: v.string(), secret: v.string() },
  handler: async (ctx, { user, short, secret }) => {
    checkSecret(secret);
    const row = await ctx.db
      .query("matches")
      .withIndex("by_user_short", (q) => q.eq("user", user).eq("short", short))
      .first();
    if (!row) return { deleted: false, willReturn: false, ingestsRemoved: 0 };

    const isManual = row.item?.source === "manual";
    await ctx.db.delete(row._id);
    // Forget the watcher's hash too, or the next run would treat the row as
    // already pushed and it would never come back (see willReturn).
    if (!isManual) await forgetDigestEntry(ctx, user, short);

    const ingests = await ctx.db
      .query("manualIngests")
      .withIndex("by_user_short", (q) => q.eq("user", user).eq("short", short))
      .collect();
    for (const ing of ingests) {
      await ctx.db.delete(ing._id);
    }

    return {
      deleted: true,
      willReturn: !isManual,
      ingestsRemoved: ingests.length,
    };
  },
});

export const getMatches = query({
  args: { user: v.string(), secret: v.string() },
  handler: async (ctx, { user, secret }) => {
    checkSecret(secret);
    const rows = await ctx.db
      .query("matches")
      .withIndex("by_user", (q) => q.eq("user", user))
      .collect();
    // Liveness probe (liveness_probe.ts): closed only for the URL the row
    // shows now, and never for a row with a ledger entry - an application
    // that progressed keeps its ledger row even after the applied tick is
    // undone, and its posting closing is not news. The ledger is read only
    // when some row is closed. Applied ticks are masked by the readers
    // (web/app/(app)/page.tsx).
    const closedShorts = rows.filter((r) => isClosed(r.liveness, r.item?.url)).map((r) => r.short);
    const ledgerShorts = new Set<string>();
    if (closedShorts.length) {
      const apps = await ctx.db
        .query("applications")
        .withIndex("by_user", (q) => q.eq("user", user))
        .collect();
      for (const a of apps) ledgerShorts.add(a.short);
    }
    // Item payloads in by_user index order; patched rows keep their
    // position, so this is index order, not insertion order.
    return rows.map((r) => ({
      ...effectiveItem(r),
      hasJobDescription: Boolean(r.jobDescription?.trim()),
      ...(isClosed(r.liveness, r.item?.url) && !ledgerShorts.has(r.short) ? { closed: true } : {}),
    }));
  },
});

// Fields PATCH /matches/<short> may correct. Extension point: see
// match_overrides.ts for the full list of edits a new field needs.
const MATCH_PATCH_FIELDS = {
  // A term string sets the correction; null clears it (back to the inferred term).
  term: v.optional(v.union(v.string(), v.null())),
};

/**
 * Correct fields of one match (today: its term). Stored as an override beside
 * the item so the next watcher push does not undo it. Returns the effective
 * item, or { ok: false, reason: "not_found" }.
 */
export const patchMatch = mutation({
  args: {
    user: v.string(),
    short: v.string(),
    patch: v.object(MATCH_PATCH_FIELDS),
    secret: v.string(),
  },
  handler: async (ctx, { user, short, patch, secret }) => {
    checkSecret(secret);
    const row = await ctx.db
      .query("matches")
      .withIndex("by_user_short", (q) => q.eq("user", user).eq("short", short))
      .first();
    if (!row) return { ok: false as const, reason: "not_found", error: "Match not found." };
    const overrides: NonNullable<Doc<"matches">["overrides"]> = { ...row.overrides, updatedAt: Date.now() };
    if (patch.term !== undefined) {
      if (patch.term === null) {
        delete overrides.term;
      } else {
        const term = canonicalTerm(patch.term);
        if (!term) {
          return { ok: false as const, reason: "invalid", error: `"${patch.term}" is not a term like "Summer 2027".` };
        }
        overrides.term = term;
      }
    }
    await ctx.db.patch(row._id, { overrides });
    return { ok: true as const, item: effectiveItem({ item: row.item, overrides }) };
  },
});

// -- resume storage (built .docx artifacts) --------------------------------

// Hands out a Convex file-storage upload URL. The driver POSTs the raw .docx
// bytes to it (Content-Type the DOCX mime), reads the { storageId } from the
// response, then calls attachResume. Gated by the secret like every endpoint:
// anyone without TRACKER_SECRET can't mint storage space here.
export const generateResumeUploadUrl = mutation({
  args: { user: v.string(), short: v.string(), secret: v.string() },
  handler: async (ctx, { secret }) => {
    checkSecret(secret);
    return await ctx.storage.generateUploadUrl();
  },
});

// Records a built resume's storage id on its (user, short) row. Keep-N=2:
// the previous build slides into the prev* fields (one-click restore in the
// web app) and whatever prev* held before is the object that gets deleted, so
// a rebuild still never leaks an orphaned file - it just orphans one build
// later than it used to.
export const attachResume = mutation({
  args: {
    user: v.string(),
    short: v.string(),
    filename: v.string(),
    storageId: v.id("_storage"),
    secret: v.string(),
  },
  handler: async (ctx, { user, short, filename, storageId, secret }) => {
    checkSecret(secret);
    const existing = await ctx.db
      .query("resumes")
      .withIndex("by_user_short", (q) =>
        q.eq("user", user).eq("short", short),
      )
      .first();
    if (existing) {
      if (existing.prevStorageId) {
        await ctx.storage.delete(existing.prevStorageId);
      }
      if (existing.prevDocxStorageId) {
        await ctx.storage.delete(existing.prevDocxStorageId);
      }
      await ctx.db.patch(existing._id, {
        filename,
        storageId,
        artifactFormat: "docx",
        docxStorageId: undefined,
        docxFilename: undefined,
        updatedAt: Date.now(),
        prevStorageId: existing.storageId,
        prevFilename: existing.filename,
        prevArtifactFormat: existing.artifactFormat ?? "docx",
        prevDocxStorageId: existing.docxStorageId,
        prevDocxFilename: existing.docxFilename,
        prevUpdatedAt: existing.updatedAt,
        ...await rotateReports(ctx, existing),
      });
    } else {
      await ctx.db.insert("resumes", {
        user,
        short,
        filename,
        storageId,
        artifactFormat: "docx",
        updatedAt: Date.now(),
      });
    }
  },
});

// Swap the complete current and previous bundles. The report and companion
// DOCX travel with their PDF so a refresh or restore cannot separate the
// selection scores from the artifact they describe.
export const restoreResume = mutation({
  args: { user: v.string(), short: v.string(), secret: v.string() },
  handler: async (ctx, { user, short, secret }) => {
    checkSecret(secret);
    const existing = await ctx.db
      .query("resumes")
      .withIndex("by_user_short", (q) => q.eq("user", user).eq("short", short))
      .first();
    if (!existing || !existing.prevStorageId) {
      return { ok: false as const, error: "no previous version to restore" };
    }
    await ctx.db.patch(existing._id, {
      filename: existing.prevFilename ?? existing.filename,
      storageId: existing.prevStorageId,
      artifactFormat: existing.prevArtifactFormat ?? "docx",
      docxStorageId: existing.prevDocxStorageId,
      docxFilename: existing.prevDocxFilename,
      updatedAt: Date.now(),
      prevStorageId: existing.storageId,
      prevFilename: existing.filename,
      prevArtifactFormat: existing.artifactFormat ?? "docx",
      prevDocxStorageId: existing.docxStorageId,
      prevDocxFilename: existing.docxFilename,
      prevUpdatedAt: existing.updatedAt,
      reportRef: existing.prevReportRef,
      prevReportRef: existing.reportRef,
      report: existing.prevReport,
      prevReport: existing.report,
    });
    return { ok: true as const };
  },
});

// The watcher needs only the current storage URL, never previous files,
// DOCX companions or reports.
export const getResumeLinks = query({
  args: { user: v.string(), secret: v.string() },
  handler: async (ctx, { user, secret }) => {
    checkSecret(secret);
    const out = [];
    for await (const row of ctx.db.query("resumes").withIndex("by_user", q => q.eq("user", user))) {
      const url = await ctx.storage.getUrl(row.storageId);
      if (url) out.push({ short: row.short, url });
    }
    return out;
  },
});

// Default to full reports for existing clients and GET /resumes. The web
// list asks for summaries, then the dialog loads a single full build.
export const getResumeUrls = query({
  args: {
    user: v.string(), secret: v.string(),
    short: v.optional(v.string()), summariesOnly: v.optional(v.boolean()),
  },
  handler: async (ctx, { user, secret, short, summariesOnly }) => {
    checkSecret(secret);
    const rows = short === undefined
      ? await ctx.db.query("resumes").withIndex("by_user", q => q.eq("user", user)).collect()
      : await ctx.db.query("resumes").withIndex("by_user_short", q =>
          q.eq("user", user).eq("short", short)).collect();
    const out: {
      short: string;
      url: string;
      filename: string;
      updatedAt: number;
      report: unknown;
      stats?: ReturnType<typeof reportStats>;
      format: "pdf" | "docx";
      docxUrl: string | null;
      docxFilename: string | null;
      prevUrl: string | null;
      prevFilename: string | null;
      prevFormat: "pdf" | "docx" | null;
      prevDocxUrl: string | null;
      prevDocxFilename: string | null;
    }[] = [];
    for (const row of rows) {
      const url = await ctx.storage.getUrl(row.storageId);
      if (url) {
        out.push({
          short: row.short,
          url,
          filename: row.filename,
          updatedAt: row.updatedAt,
          report: summariesOnly ? null : await readReport(ctx, row),
          ...(summariesOnly ? { stats: row.reportRef?.stats ?? reportStats(row.report) } : {}),
          format: row.artifactFormat ?? "docx",
          docxUrl: row.docxStorageId
            ? await ctx.storage.getUrl(row.docxStorageId)
            : row.artifactFormat === "pdf"
              ? null
              : url,
          docxFilename:
            row.docxFilename ?? (row.artifactFormat === "pdf" ? null : row.filename),
          prevUrl: row.prevStorageId
            ? await ctx.storage.getUrl(row.prevStorageId)
            : null,
          prevFilename: row.prevFilename ?? null,
          prevFormat: row.prevStorageId
            ? row.prevArtifactFormat ?? "docx"
            : null,
          prevDocxUrl: row.prevDocxStorageId
            ? await ctx.storage.getUrl(row.prevDocxStorageId)
            : row.prevStorageId && row.prevArtifactFormat !== "pdf"
              ? await ctx.storage.getUrl(row.prevStorageId)
              : null,
          prevDocxFilename:
            row.prevDocxFilename ??
            (row.prevStorageId && row.prevArtifactFormat !== "pdf"
              ? row.prevFilename ?? null
              : null),
        });
      }
    }
    return out;
  },
});

// -- pipeline health --------------------------------------------------------

// One cheap aggregate for the header's health dot: watcher freshness (newest
// matches push), mail-sync account state, pending inbox actions, and builds
// stuck past a sane ceiling. Everything here is already in the tables the
// page fetches - this just folds it server-side so the header costs one call.
const STUCK_BUILD_MS = 15 * 60 * 1000;

export const getHealth = query({
  args: { user: v.string(), secret: v.string() },
  handler: async (ctx, { user, secret }) => {
    checkSecret(secret);
    // The watcher's last successful match sync, from its run log (a few
    // indexed rows) rather than the newest matches.pushedAt: that took a full
    // matches scan on every page load, and the watcher no longer rewrites
    // unchanged rows, so pushedAt would go stale on quiet runs anyway. Runs
    // whose sync failed (matchesSynced: false) are skipped so a broken push
    // shows as stale, as it did before; the log keeps 7 days.
    let watcherPushedAt: number | null = null;
    const runs = ctx.db
      .query("watchRuns")
      .withIndex("by_user_at", (q) => q.eq("user", user))
      .order("desc");
    for await (const run of runs) {
      if (run.matchesSynced !== false) {
        watcherPushedAt = run.at;
        break;
      }
    }
    const account = await ctx.db
      .query("mailAccounts")
      .withIndex("by_user", (q) => q.eq("user", user))
      .first();
    const pending = await ctx.db
      .query("inboxActions")
      .withIndex("by_user_state", (q) => q.eq("user", user).eq("state", "pending"))
      .collect();
    const builds = await ctx.db
      .query("resumeBuilds")
      .withIndex("by_user", (q) => q.eq("user", user))
      .collect();
    const now = Date.now();
    const stuckBuilds = builds.filter(
      (b) => b.status === "building" && now - b.startedAt > STUCK_BUILD_MS,
    ).length;
    return {
      watcherPushedAt,
      mail: account
        ? {
            email: account.email,
            lastPushAt: account.lastPushAt ?? null,
            lastSyncAt: account.lastSyncAt ?? null,
            lastError: account.lastError ?? null,
            watchExpiration: account.watchExpiration ?? null,
          }
        : null,
      pendingInbox: pending.length,
      stuckBuilds,
    };
  },
});
