import { ensureSessionSummaryProjections } from "./query.js";

export async function runSessionSummaryPass(_opts: {
  log: (msg: string) => void;
  enrichmentLog?: (msg: string) => void;
  onEnrichmentError: (err: unknown) => void;
  enrichmentLimit?: number;
}): Promise<{
  updated: number;
}> {
  ensureSessionSummaryProjections();
  return { updated: 0 };
}
