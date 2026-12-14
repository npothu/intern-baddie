// The matches list needs only these counts and the JD source. Use the same
// calculation for stored summaries and full reports after an in-page build.
export function summarizeReport<T extends string>(report: {
  jdSource: T;
  projects: { llmRewritten?: boolean; overridden?: boolean }[];
  notes: unknown[];
}) {
  return {
    jdSource: report.jdSource,
    changed: report.projects.filter((p) => p.llmRewritten || p.overridden).length,
    total: report.projects.length,
    notes: report.notes.length,
  };
}
