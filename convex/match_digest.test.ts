import { beforeAll, describe, expect, test } from "vitest";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { PRUNE_PAGE, unpackDigest } from "./tracker";

// The I/O-saving match push: the digest the watcher diffs against, the paged
// retention prune, and getHealth reading the run log instead of every match.

const SECRET = "test-tracker-secret";

beforeAll(() => {
  process.env.TRACKER_SECRET = SECRET;
});

type T = ReturnType<typeof convexTest>;

async function insertMatch(t: T, short: string, item: Record<string, unknown>) {
  await t.run(async (ctx) => {
    await ctx.db.insert("matches", { user: "u1", short, item, pushedAt: 1 });
  });
}

async function shorts(t: T) {
  const rows = await t.run(async (ctx) => ctx.db.query("matches").collect());
  return rows.map((r) => r.short).sort();
}

async function digest(t: T) {
  return t.query(api.tracker.getMatchDigest, { user: "u1", secret: SECRET });
}

/** The digest's entries as a plain object, for equality checks. */
async function hashes(t: T) {
  const d = await digest(t);
  return d ? Object.fromEntries(unpackDigest(d.packed)) : null;
}

describe("pushMatches digest", () => {
  test("records hashes off the row and leaves the digest alone without them", async () => {
    const t = convexTest(schema);
    expect(await digest(t)).toBeNull();

    await t.mutation(api.tracker.pushMatches, {
      user: "u1", secret: SECRET,
      items: [{ short: "aaaaaaaaaaaa", title: "A", hash: "h1" }],
    });
    expect(await digest(t)).toEqual({ packed: "aaaaaaaaaaaa:h1", sweptAt: null });
    const [row] = await t.run(async (ctx) => ctx.db.query("matches").collect());
    expect(row.item).toEqual({ short: "aaaaaaaaaaaa", title: "A" });

    // A second chunk adds to the same digest; a hashless push (preview seed)
    // upserts the row but never touches the digest.
    await t.mutation(api.tracker.pushMatches, {
      user: "u1", secret: SECRET,
      items: [{ short: "bbbbbbbbbbbb", title: "B", hash: "h2" },
              { short: "cccccccccccc", title: "C" }],
    });
    expect(await hashes(t)).toEqual({ aaaaaaaaaaaa: "h1", bbbbbbbbbbbb: "h2" });
    expect(await shorts(t)).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"]);
  });

  test("deleteMatch forgets the hash so the watcher pushes the row again", async () => {
    const t = convexTest(schema);
    await t.mutation(api.tracker.pushMatches, {
      user: "u1", secret: SECRET,
      items: [{ short: "aaaaaaaaaaaa", title: "A", hash: "h1" }],
    });
    const res = await t.mutation(api.tracker.deleteMatch, {
      user: "u1", short: "aaaaaaaaaaaa", secret: SECRET,
    });
    expect(res.willReturn).toBe(true);
    expect(await hashes(t)).toEqual({});
  });
});

describe("pruneMatches retention", () => {
  const CUTOFF = "2026-10-29";

  test("drops expired and absent rows but keeps manual, applied, saved and ledger rows", async () => {
    const t = convexTest(schema);
    await insertMatch(t, "recent000001", { added: "2026-12-01" });
    await insertMatch(t, "expired00001", { added: "2026-09-01" });
    await insertMatch(t, "absent000001", { added: "2026-12-01" });
    await insertMatch(t, "noadded00001", {});
    await insertMatch(t, "manual000001", { added: "2026-09-01", source: "manual" });
    await insertMatch(t, "applied00001", { added: "2026-09-01" });
    await insertMatch(t, "saved0000001", { added: "2026-09-01" });
    await insertMatch(t, "snapsaved001", { added: "2026-09-01", saved: true });
    await insertMatch(t, "ledger000001", { added: "2026-09-01" });
    await insertMatch(t, "untick000001", { added: "2026-09-01", applied: true });
    await t.run(async (ctx) => {
      const tick = { user: "u1", dismissed: false, updatedAt: 1 };
      await ctx.db.insert("ticks", { ...tick, short: "applied00001", applied: true, saved: false });
      await ctx.db.insert("ticks", { ...tick, short: "saved0000001", applied: false, saved: true });
      // A tick row overrides the snapshot flag: unticked means not applied.
      await ctx.db.insert("ticks", { ...tick, short: "untick000001", applied: false, saved: false });
      await ctx.db.insert("applications", {
        user: "u1", short: "ledger000001", status: "applied", history: [],
        createdAt: "2026-09-02T00:00:00Z",
      });
    });
    await t.mutation(api.tracker.pushMatches, {
      user: "u1", secret: SECRET,
      items: [{ short: "zzzzzzzzzzzz", added: "2026-12-01", hash: "hz" }],
    });
    // Seed digest entries for rows the prune will delete.
    await t.run(async (ctx) => {
      const d = await ctx.db.query("matchDigests").first();
      await ctx.db.patch(d!._id, {
        packed: `${d!.packed}\nexpired00001:x\nabsent000001:y`,
      });
    });

    const keep = ["recent000001", "expired00001", "noadded00001", "manual000001",
      "applied00001", "saved0000001", "snapsaved001", "ledger000001",
      "untick000001", "zzzzzzzzzzzz"];
    const res = await t.mutation(api.tracker.pruneMatches, {
      user: "u1", keepPacked: keep.join("\n"), cutoff: CUTOFF, secret: SECRET,
    });
    expect(res).toMatchObject({ isDone: true, deleted: 3 });
    expect(await shorts(t)).toEqual([
      "applied00001", "ledger000001", "manual000001", "noadded00001",
      "recent000001", "saved0000001", "snapsaved001", "zzzzzzzzzzzz",
    ]);
    expect(await hashes(t)).toEqual({ zzzzzzzzzzzz: "hz" });
    expect(typeof (await digest(t))?.sweptAt).toBe("number");
  });

  test("a keep list past Convex's 8,192-value array cap still works packed", async () => {
    const t = convexTest(schema);
    await insertMatch(t, "recent000001", { added: "2026-12-01" });
    const keep = Array.from({ length: 9500 }, (_, i) => `k${String(i).padStart(11, "0")}`);
    keep.push("recent000001");
    await t.mutation(api.tracker.pruneMatches, {
      user: "u1", keepPacked: keep.join("\n"), cutoff: CUTOFF, secret: SECRET,
    });
    expect(await shorts(t)).toEqual(["recent000001"]);
  });

  test("without a cutoff only absence prunes and sweptAt is not stamped", async () => {
    const t = convexTest(schema);
    await insertMatch(t, "expired00001", { added: "2020-01-01" });
    await insertMatch(t, "absent000001", { added: "2026-12-01" });
    await t.mutation(api.tracker.pruneMatches, {
      user: "u1", keep: ["expired00001"], secret: SECRET,
    });
    expect(await shorts(t)).toEqual(["expired00001"]);
    expect(await digest(t)).toBeNull();
  });

  test("pages through a table larger than one page", async () => {
    const t = convexTest(schema);
    const total = PRUNE_PAGE + 7;
    await t.run(async (ctx) => {
      for (let i = 0; i < total; i++) {
        await ctx.db.insert("matches", {
          user: "u1", short: `s${String(i).padStart(11, "0")}`,
          item: { added: "2020-01-01" }, pushedAt: 1,
        });
      }
    });
    let cursor: string | null = null;
    let calls = 0;
    let deleted = 0;
    for (;;) {
      const res: { isDone: boolean; cursor: string; deleted: number } =
        await t.mutation(api.tracker.pruneMatches, {
          user: "u1", keep: [], cutoff: "2026-10-29", cursor, secret: SECRET,
        });
      calls += 1;
      deleted += res.deleted;
      if (res.isDone) break;
      cursor = res.cursor;
    }
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(deleted).toBe(total);
    expect(await shorts(t)).toEqual([]);
    expect(typeof (await digest(t))?.sweptAt).toBe("number");
  });
});

describe("getHealth", () => {
  test("watcherPushedAt is the latest recorded watcher run", async () => {
    const t = convexTest(schema);
    const health = () => t.query(api.tracker.getHealth, { user: "u1", secret: SECRET });
    expect((await health()).watcherPushedAt).toBeNull();
    await t.run(async (ctx) => {
      await ctx.db.insert("watchRuns", { user: "u1", at: 1000, newMatches: 1 });
      await ctx.db.insert("watchRuns", { user: "u1", at: 3000, newMatches: 0 });
      await ctx.db.insert("watchRuns", { user: "u1", at: 2000, newMatches: 2 });
      await ctx.db.insert("watchRuns", { user: "u2", at: 9000, newMatches: 2 });
    });
    expect((await health()).watcherPushedAt).toBe(3000);
  });

  test("runs whose match sync failed do not count as synced", async () => {
    const t = convexTest(schema);
    await t.run(async (ctx) => {
      await ctx.db.insert("watchRuns", { user: "u1", at: 1000, newMatches: 1, matchesSynced: true });
      await ctx.db.insert("watchRuns", { user: "u1", at: 2000, newMatches: 0, matchesSynced: false });
    });
    const h = await t.query(api.tracker.getHealth, { user: "u1", secret: SECRET });
    expect(h.watcherPushedAt).toBe(1000);
  });

  test("the digest holds more entries than a Convex object's 1,024 fields", async () => {
    const t = convexTest(schema);
    const items = Array.from({ length: 1500 }, (_, i) => ({
      short: `s${String(i).padStart(11, "0")}`, hash: `h${i}`,
    }));
    await t.mutation(api.tracker.pushMatches, { user: "u1", secret: SECRET, items });
    expect(Object.keys((await hashes(t)) ?? {})).toHaveLength(1500);
  });
});
