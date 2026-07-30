import { beforeEach, describe, expect, it, vi } from "vitest";

const { ensureSessionSummaryProjectionsMock } = vi.hoisted(() => ({
  ensureSessionSummaryProjectionsMock: vi.fn(),
}));

vi.mock("./query.js", () => ({
  ensureSessionSummaryProjections: ensureSessionSummaryProjectionsMock,
}));

import { runSessionSummaryPass } from "./pass.js";

describe("runSessionSummaryPass", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps deterministic local projections without running LLM enrichment", async () => {
    const result = await runSessionSummaryPass({
      log: vi.fn(),
      onEnrichmentError: vi.fn(),
    });

    expect(ensureSessionSummaryProjectionsMock).toHaveBeenCalledOnce();
    expect(result).toEqual({ updated: 0 });
  });
});
