import { summarizeReport } from "../shared/resume-report";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";

// Keep just the counts and JD warning used by the matches list. Older
// builds stored an object, newer ones store opaque JSON. Preserve either
// verbatim, even if a legacy payload cannot be summarized.
export function reportStats(value: unknown) {
  try {
    const report = typeof value === "string" ? JSON.parse(value) : value;
    if (!Array.isArray(report?.projects) || !Array.isArray(report.notes) ||
        typeof report.jdSource !== "string") return undefined;
    return summarizeReport<string>(report);
  } catch {
    return undefined;
  }
}

export async function saveReport(ctx: MutationCtx, report: unknown) {
  if (report == null) return undefined;
  const id = await ctx.db.insert("resumeReports", { report });
  return { id, stats: reportStats(report) };
}

export async function readReport(ctx: QueryCtx, row: Doc<"resumes">) {
  return row.reportRef ? (await ctx.db.get(row.reportRef.id))?.report ?? null : row.report ?? null;
}

// Both the watcher upload and the native builder retain exactly one previous
// build. Move legacy inline reports out on the next write as well.
export async function rotateReports(ctx: MutationCtx, row: Doc<"resumes">) {
  if (row.prevReportRef) await ctx.db.delete(row.prevReportRef.id);
  return {
    prevReportRef: row.reportRef ?? await saveReport(ctx, row.report),
    prevReport: undefined,
    reportRef: undefined,
    report: undefined,
  };
}

export async function deleteReports(ctx: MutationCtx, row: Doc<"resumes">) {
  if (row.reportRef) await ctx.db.delete(row.reportRef.id);
  if (row.prevReportRef) await ctx.db.delete(row.prevReportRef.id);
}
