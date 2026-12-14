import { beforeEach, expect, test } from "vitest";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const args = { user: "alice", secret: "test-secret" };
beforeEach(() => { process.env.TRACKER_SECRET = args.secret; });

test("legacy and migrated links, summaries and full reports agree across restore and deletion", async () => {
  const t = convexTest(schema);
  const report = {
    jdSource: "stub", projects: [{ overridden: true }, {}], notes: ["one"],
    outline: ["x".repeat(50_000)],
  };
  const prevReport = JSON.stringify({ ...report, jdSource: "manual" });
  const key = { ...args, short: "job" };
  const id = await t.run(async (ctx) => {
    const storageId = await ctx.storage.store(new Blob(["pdf"]));
    const prevStorageId = await ctx.storage.store(new Blob(["old"]));
    const row = { user: args.user, short: key.short, storageId, filename: "a.pdf", updatedAt: 1 };
    await ctx.db.insert("resumes", { ...row, user: "bob" });
    return ctx.db.insert("resumes", {
      ...row, artifactFormat: "pdf", prevStorageId, report, prevReport,
      docxStorageId: await ctx.storage.store(new Blob(["docx"])),
    });
  });
  const [full] = await t.query(api.tracker.getResumeUrls, args);
  expect(full.report).toEqual(report);
  expect(full.docxUrl).toBeTruthy();
  for (const moved of [1, 0]) {
    expect(await t.query(api.tracker.getResumeLinks, args)).toEqual([{ short: key.short, url: full.url }]);
    expect(await t.query(api.tracker.getResumeUrls, { ...args, summariesOnly: true }))
      .toEqual([{ ...full, report: null, stats: { jdSource: "stub", total: 2, changed: 1, notes: 1 } }]);
    expect(await t.action(internal.migrations.moveResumeReports, {})).toBe(moved);
    expect(await t.query(api.tracker.getResumeUrls, key)).toEqual([full]);
  }
  const stored = await t.run((ctx) => ctx.db.get(id));
  expect(stored?.report).toBeUndefined();
  expect(stored?.prevReport).toBeUndefined();
  expect(await t.query(api.tracker.getResumeUrls, { ...args, short: "missing" })).toEqual([]);
  await expect(t.query(api.tracker.getResumeLinks, { ...args, secret: "bad" })).rejects.toThrow("bad secret");

  await t.mutation(api.tracker.restoreResume, key);
  expect(await t.query(api.tracker.getResumeLinks, args)).toEqual([{ short: key.short, url: full.prevUrl }]);
  expect((await t.query(api.tracker.getResumeUrls, key))[0].report).toBe(prevReport);
  await t.mutation(api.tracker.attachResume, {
    ...key, filename: "new.docx", storageId: await t.run(ctx => ctx.storage.store(new Blob(["new"]))),
  });
  expect((await t.query(api.tracker.getResumeUrls, key))[0].report).toBeNull();
  expect(await t.run(ctx => ctx.db.query("resumeReports").collect())).toHaveLength(1);
  // A report doc already gone must not block rebuilds or deletes.
  await t.run(async (ctx) => {
    for (const doc of await ctx.db.query("resumeReports").collect()) await ctx.db.delete(doc._id);
  });
  await t.mutation(api.tracker.attachResume, {
    ...key, filename: "newer.docx", storageId: await t.run(ctx => ctx.storage.store(new Blob(["newer"]))),
  });
  await t.mutation(api.resume.deleteResume, key);
  expect(await t.run(ctx => ctx.db.query("resumeReports").collect())).toEqual([]);
  expect(await t.query(api.tracker.getResumeLinks, args)).toEqual([]);
});
