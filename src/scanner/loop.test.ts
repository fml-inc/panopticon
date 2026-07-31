import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const discoverMock = vi.fn();
const parseFileMock = vi.fn();
const { runSessionSummaryPassMock } = vi.hoisted(() => ({
  runSessionSummaryPassMock: vi.fn(),
}));

vi.mock("../archive/index.js", () => ({
  getArchiveBackend: () => ({ putSync: vi.fn() }),
}));

vi.mock("../db/schema.js", () => ({
  closeDb: vi.fn(),
  getDb: vi.fn(() => ({ transaction: (fn: () => void) => fn })),
  needsClaimsRebuild: vi.fn(() => false),
  needsRawDataResync: vi.fn(() => false),
}));

vi.mock("../db/store.js", () => ({
  updateSessionMessageCounts: vi.fn(),
}));

vi.mock("../intent/asserters/from_scanner.js", () => ({
  rebuildIntentClaimsFromScanner: vi.fn(() => ({ intents: 0, edits: 0 })),
}));

vi.mock("../intent/asserters/landed_from_disk.js", () => ({
  reconcileLandedClaimsFromDisk: vi.fn(() => ({
    checked: 0,
    activeLoadMs: 0,
    activeIntentsLoaded: 0,
    activeEditsLoaded: 0,
  })),
}));

vi.mock("../intent/project.js", () => ({
  rebuildIntentProjection: vi.fn(() => ({
    intents: 0,
    edits: 0,
    sessionSummaries: 0,
    memberships: 0,
    provenance: 0,
    activeLoadMs: 0,
    activeIntentsLoaded: 0,
    activeEditsLoaded: 0,
  })),
}));

vi.mock("../log.js", () => ({
  log: {
    scanner: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  },
}));

vi.mock("../sentry.js", () => ({
  captureException: vi.fn(),
}));

vi.mock("../session_summaries/pass.js", () => ({
  runSessionSummaryPass: runSessionSummaryPassMock,
}));

vi.mock("../targets/registry.js", () => ({
  // loop.ts imports ../targets/index.js, whose adapters self-register at
  // module load — the mock must accept those registerTarget calls.
  registerTarget: () => {},
  getTarget: () => undefined,
  targetIds: () => ["fake"],
  allTargets: () => [
    {
      id: "fake",
      scanner: {
        discover: discoverMock,
        parseFile: parseFileMock,
        normalizeToolCategory: () => "fake",
      },
    },
  ],
}));

vi.mock("./store.js", () => ({
  getMaxOrdinal: vi.fn(() => 0),
  getTurnCount: vi.fn(() => 0),
  getEventCount: vi.fn(() => 0),
  insertMessages: vi.fn(),
  insertScannerEvents: vi.fn(),
  insertTurns: vi.fn(() => 0),
  linkSubagentSessions: vi.fn(() => 0),
  readArchivedSize: vi.fn(() => 0),
  readFileWatermark: vi.fn(() => ({ byteOffset: 0 })),
  readKnownScannerFiles: vi.fn(() => []),
  readSessionIdByScannerFile: vi.fn(() => undefined),
  resetFileForReparse: vi.fn(),
  restoreSyncIds: vi.fn(),
  // Pure function — keep the real implementation so the loop's
  // file-rotation guard exercises real logic.
  shouldResetWatermark: (fileSize: number, watermarkOffset: number) =>
    watermarkOffset > 0 && fileSize < watermarkOffset,
  updateSessionTotals: vi.fn(),
  upsertSession: vi.fn(),
  writeArchivedSize: vi.fn(),
  writeFileWatermark: vi.fn(),
}));

vi.mock("./status.js", () => ({
  clearScannerStatus: vi.fn(),
  writeScannerStatus: vi.fn(),
}));

vi.mock("./claims-rebuild.js", () => ({
  rebuildClaimsDerivedState: vi.fn(),
}));

import { readDatabaseRebuildGateStatus } from "../db/rebuild-gate.js";
import {
  closeDb,
  needsClaimsRebuild,
  needsRawDataResync,
} from "../db/schema.js";
import { captureException } from "../sentry.js";
import { createScannerLoop, scanOnce } from "./loop.js";
import {
  insertMessages,
  insertScannerEvents,
  insertTurns,
  readFileWatermark,
  readKnownScannerFiles,
  readSessionIdByScannerFile,
  updateSessionTotals,
  upsertSession,
  writeFileWatermark,
} from "./store.js";

describe("scanOnce progress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    discoverMock.mockReset();
    parseFileMock.mockReset();
    runSessionSummaryPassMock.mockReset();
    runSessionSummaryPassMock.mockResolvedValue({ updated: 0 });
    vi.mocked(needsRawDataResync).mockReturnValue(false);
    vi.mocked(needsClaimsRebuild).mockReturnValue(false);
    vi.mocked(readFileWatermark).mockReturnValue({ byteOffset: 0 });
    vi.mocked(readKnownScannerFiles).mockReturnValue([]);
    vi.mocked(readSessionIdByScannerFile).mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports progress across discovered files", () => {
    discoverMock.mockReturnValue([
      { filePath: "a.jsonl" },
      { filePath: "b.jsonl" },
    ]);
    parseFileMock.mockReturnValue(null);
    const onProgress = vi.fn();

    const result = scanOnce({
      profileLabel: "reparse scan",
      progressEveryMs: 0,
      onProgress,
    });

    expect(result.filesScanned).toBe(0);
    expect(onProgress).toHaveBeenCalledTimes(3);
    expect(onProgress.mock.calls[0]?.[0]).toMatchObject({
      label: "reparse scan",
      processedFiles: 0,
      discoveredFiles: 2,
      filesScanned: 0,
      newTurns: 0,
      touchedSessions: 0,
    });
    expect(onProgress.mock.calls[1]?.[0]).toMatchObject({
      processedFiles: 1,
      discoveredFiles: 2,
      currentSource: "fake",
    });
    expect(onProgress.mock.calls[2]?.[0]).toMatchObject({
      phase: "files",
      processedFiles: 2,
      discoveredFiles: 2,
      currentSource: "fake",
    });
  });

  it("includes known scanner file paths when target discovery is empty", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pano-loop-test-"));
    const filePath = path.join(tempDir, "session.json");
    fs.writeFileSync(filePath, "fixture");

    discoverMock.mockReturnValue([]);
    vi.mocked(readKnownScannerFiles).mockReturnValue([filePath]);
    parseFileMock.mockReturnValue({
      meta: { sessionId: "session-known" },
      turns: [],
      events: [],
      messages: [],
      newByteOffset: 7,
    });

    const result = scanOnce();

    expect(result.filesScanned).toBe(1);
    expect(parseFileMock).toHaveBeenCalledWith(filePath, 0);
    expect(vi.mocked(upsertSession)).toHaveBeenCalledWith(
      { sessionId: "session-known" },
      filePath,
      "fake",
    );
  });

  it("reports touched-session processing after file scanning", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pano-loop-test-"));
    const filePath = path.join(tempDir, "session.jsonl");
    fs.writeFileSync(filePath, "fixture");

    discoverMock.mockReturnValue([{ filePath }]);
    parseFileMock.mockReturnValue({
      meta: { sessionId: "session-1" },
      turns: [],
      events: [],
      messages: [],
      newByteOffset: 7,
    });
    const onProgress = vi.fn();

    const result = scanOnce({
      profileLabel: "scan",
      progressEveryMs: 0,
      onProgress,
    });

    expect(result.filesScanned).toBe(1);
    expect(onProgress.mock.calls.at(-1)?.[0]).toMatchObject({
      label: "scan",
      phase: "sessions",
      processedFiles: 1,
      discoveredFiles: 1,
      processedSessions: 1,
      totalSessions: 1,
      currentSessionId: "session-1",
    });
  });

  it("rehydrates incremental chunks from the existing session row", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pano-loop-test-"));
    const filePath = path.join(tempDir, "session.jsonl");
    fs.writeFileSync(filePath, "fixture");

    discoverMock.mockReturnValue([{ filePath }]);
    vi.mocked(readFileWatermark).mockReturnValue({
      byteOffset: 7,
      sessionId: "session-1",
    });
    parseFileMock.mockReturnValue({
      turns: [
        {
          sessionId: "",
          turnIndex: 0,
          timestampMs: 10,
          role: "assistant",
          inputTokens: 1,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
        },
      ],
      events: [
        {
          sessionId: "",
          eventType: "agent_message",
          timestampMs: 11,
        },
      ],
      messages: [
        {
          sessionId: "",
          ordinal: 0,
          role: "assistant",
          content: "hello",
          timestampMs: 12,
          hasThinking: false,
          hasToolUse: false,
          isSystem: false,
          contentLength: 5,
          hasContextTokens: false,
          hasOutputTokens: false,
          toolCalls: [],
          toolResults: new Map(),
        },
      ],
      newByteOffset: 42,
    });

    const result = scanOnce();

    expect(result.filesScanned).toBe(1);
    expect(vi.mocked(upsertSession)).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "session-1" }),
      filePath,
      "fake",
    );
    expect(vi.mocked(insertTurns)).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          sessionId: "session-1",
          turnIndex: 0,
        }),
      ],
      "fake",
    );
    expect(vi.mocked(insertMessages)).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          sessionId: "session-1",
          ordinal: 1,
        }),
      ],
      undefined,
    );
    expect(vi.mocked(readSessionIdByScannerFile)).not.toHaveBeenCalled();
    expect(vi.mocked(writeFileWatermark)).toHaveBeenCalledWith(
      filePath,
      42,
      "session-1",
    );
  });

  it("advances the file watermark only after fork sessions are written", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pano-loop-test-"));
    const filePath = path.join(tempDir, "state.db");
    fs.writeFileSync(filePath, "fixture");

    discoverMock.mockReturnValue([{ filePath }]);
    parseFileMock.mockReturnValue({
      meta: { sessionId: "main" },
      turns: [],
      events: [],
      messages: [],
      newByteOffset: 99,
      forks: [
        {
          meta: { sessionId: "fork-1" },
          turns: [],
          events: [],
          messages: [],
          newByteOffset: 99,
        },
      ],
    });

    scanOnce();

    // The fork session is persisted, and the single watermark write happens
    // strictly after it — a crash mid-forks leaves the watermark unmoved so
    // the next scan reprocesses the whole file rather than skipping the fork.
    expect(vi.mocked(upsertSession)).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "fork-1" }),
      filePath,
      "fake",
    );
    const lastUpsertOrder = Math.max(
      ...vi.mocked(upsertSession).mock.invocationCallOrder,
    );
    const firstWatermarkOrder = Math.min(
      ...vi.mocked(writeFileWatermark).mock.invocationCallOrder,
    );
    expect(firstWatermarkOrder).toBeGreaterThan(lastUpsertOrder);
    expect(vi.mocked(writeFileWatermark)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(writeFileWatermark)).toHaveBeenCalledWith(
      filePath,
      99,
      "main",
    );
  });

  it("falls back to the existing session row when the watermark has no session id", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pano-loop-test-"));
    const filePath = path.join(tempDir, "session.jsonl");
    fs.writeFileSync(filePath, "fixture");

    discoverMock.mockReturnValue([{ filePath }]);
    vi.mocked(readFileWatermark).mockReturnValue({ byteOffset: 7 });
    vi.mocked(readSessionIdByScannerFile).mockReturnValue("session-2");
    parseFileMock.mockReturnValue({
      turns: [],
      events: [],
      messages: [],
      newByteOffset: 42,
    });

    scanOnce();

    expect(vi.mocked(readSessionIdByScannerFile)).toHaveBeenCalledWith(
      filePath,
      "fake",
    );
    expect(vi.mocked(writeFileWatermark)).toHaveBeenCalledWith(
      filePath,
      42,
      "session-2",
    );
  });

  it("reports incremental chunks that still have no session metadata", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pano-loop-test-"));
    const filePath = path.join(tempDir, "session.jsonl");
    fs.writeFileSync(filePath, "fixture");

    discoverMock.mockReturnValue([{ filePath }]);
    vi.mocked(readFileWatermark).mockReturnValue({ byteOffset: 7 });
    vi.mocked(readSessionIdByScannerFile).mockReturnValue(undefined);
    parseFileMock.mockReturnValue({
      turns: [],
      events: [],
      messages: [],
      newByteOffset: 42,
    });

    const result = scanOnce();

    expect(result.filesScanned).toBe(1);
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        component: "scanner",
        file_path: filePath,
        source: "fake",
        byte_offset: 7,
        new_byte_offset: 42,
      }),
    );
    expect(vi.mocked(writeFileWatermark)).toHaveBeenCalledWith(
      filePath,
      42,
      undefined,
    );
    expect(vi.mocked(upsertSession)).not.toHaveBeenCalled();
  });

  it("drops a second start while an async tick is already in progress", async () => {
    vi.useFakeTimers();
    discoverMock.mockReturnValue([]);

    let resolveTick:
      | ((
          value: { updated: number } | PromiseLike<{ updated: number }>,
        ) => void)
      | null = null;
    runSessionSummaryPassMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTick = resolve;
        }),
    );

    const handle = createScannerLoop({
      idleIntervalMs: 10,
      catchUpIntervalMs: 10,
    });

    handle.start();
    await vi.waitFor(() => {
      expect(runSessionSummaryPassMock).toHaveBeenCalledTimes(1);
    });

    handle.start();
    await vi.advanceTimersByTimeAsync(50);

    expect(runSessionSummaryPassMock).toHaveBeenCalledTimes(1);
    expect(discoverMock).toHaveBeenCalledTimes(1);

    const releaseTick =
      resolveTick ??
      ((_value: { updated: number }) => {
        throw new Error("expected the first scanner tick to remain in flight");
      });
    releaseTick({ updated: 0 });
    await Promise.resolve();
    handle.stop();
  });

  it("closes the main-thread db handle after a startup worker tick", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pano-worker-test-"));
    const workerPath = path.join(tempDir, "worker.mjs");
    fs.writeFileSync(
      workerPath,
      `import { parentPort, workerData } from "node:worker_threads";
parentPort.postMessage({
  ok: true,
  result: {
    ...workerData.state,
    reparseChecked: true,
    ready: true,
    hadWork: false,
    becameReady: true,
  },
});
`,
    );
    const previousWorkerPath = process.env.PANOPTICON_SCANNER_WORKER_PATH;
    process.env.PANOPTICON_SCANNER_WORKER_PATH = workerPath;
    const onReady = vi.fn();
    const handle = createScannerLoop({
      runInWorker: true,
      idleIntervalMs: 10_000,
      catchUpIntervalMs: 10_000,
      onReady,
    });

    try {
      handle.start();
      await vi.waitFor(() => {
        expect(closeDb).toHaveBeenCalled();
      });

      await vi.waitFor(() => {
        expect(onReady).toHaveBeenCalledTimes(1);
      });
    } finally {
      handle.stop();
      if (previousWorkerPath === undefined) {
        delete process.env.PANOPTICON_SCANNER_WORKER_PATH;
      } else {
        process.env.PANOPTICON_SCANNER_WORKER_PATH = previousWorkerPath;
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("holds a parent rebuild gate while a startup worker reparse runs", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pano-worker-test-"));
    const workerPath = path.join(tempDir, "worker.mjs");
    fs.writeFileSync(
      workerPath,
      `import { parentPort, workerData } from "node:worker_threads";
setTimeout(() => {
  parentPort.postMessage({
    ok: true,
    result: {
      ...workerData.state,
      reparseChecked: true,
      ready: true,
      hadWork: false,
      becameReady: true,
    },
  });
}, 100);
`,
    );
    vi.mocked(needsRawDataResync).mockReturnValue(true);
    const previousWorkerPath = process.env.PANOPTICON_SCANNER_WORKER_PATH;
    process.env.PANOPTICON_SCANNER_WORKER_PATH = workerPath;
    const handle = createScannerLoop({
      runInWorker: true,
      idleIntervalMs: 10_000,
      catchUpIntervalMs: 10_000,
    });

    try {
      handle.start();
      await vi.waitFor(() => {
        expect(readDatabaseRebuildGateStatus()).toMatchObject({
          source: "parent_gate",
          phase: "reparse_init",
        });
      });

      await vi.waitFor(() => {
        expect(readDatabaseRebuildGateStatus()).toBeNull();
      });
    } finally {
      handle.stop();
      if (previousWorkerPath === undefined) {
        delete process.env.PANOPTICON_SCANNER_WORKER_PATH;
      } else {
        process.env.PANOPTICON_SCANNER_WORKER_PATH = previousWorkerPath;
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("scanOnce session totals ordering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    discoverMock.mockReset();
    parseFileMock.mockReset();
    runSessionSummaryPassMock.mockResolvedValue({ updated: 0 });
    vi.mocked(needsRawDataResync).mockReturnValue(false);
    vi.mocked(needsClaimsRebuild).mockReturnValue(false);
    vi.mocked(readFileWatermark).mockReturnValue({ byteOffset: 0 });
    vi.mocked(readKnownScannerFiles).mockReturnValue([]);
    vi.mocked(readSessionIdByScannerFile).mockReturnValue(undefined);
  });

  function scanSingleFile(parseResult: Record<string, unknown>) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pano-loop-test-"));
    const filePath = path.join(tempDir, "session.jsonl");
    fs.writeFileSync(filePath, "fixture");
    discoverMock.mockReturnValue([{ filePath }]);
    parseFileMock.mockReturnValue({ newByteOffset: 7, ...parseResult });
    scanOnce();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  it("recomputes totals after events and messages are inserted", () => {
    // Single-pass ingestion of a complete file: totals derive from
    // tool_calls/scanner_events rows, so they must be computed after those
    // inserts or the session keeps empty tool/event counts forever.
    scanSingleFile({
      meta: { sessionId: "session-1" },
      turns: [{ id: "t1" }],
      events: [{ id: "e1" }],
      messages: [{ id: "m1" }],
    });

    expect(vi.mocked(updateSessionTotals)).toHaveBeenCalledWith("session-1");
    const totalsOrder =
      vi.mocked(updateSessionTotals).mock.invocationCallOrder[0] ?? 0;
    const eventsOrder =
      vi.mocked(insertScannerEvents).mock.invocationCallOrder[0] ?? Infinity;
    const messagesOrder =
      vi.mocked(insertMessages).mock.invocationCallOrder[0] ?? Infinity;
    const turnsOrder =
      vi.mocked(insertTurns).mock.invocationCallOrder[0] ?? Infinity;
    expect(totalsOrder).toBeGreaterThan(eventsOrder);
    expect(totalsOrder).toBeGreaterThan(messagesOrder);
    expect(totalsOrder).toBeGreaterThan(turnsOrder);
  });

  it("recomputes totals even when a pass has events but no turns", () => {
    scanSingleFile({
      meta: { sessionId: "session-2" },
      turns: [],
      events: [{ id: "e1" }],
      messages: [{ id: "m1" }],
    });

    expect(vi.mocked(updateSessionTotals)).toHaveBeenCalledWith("session-2");
  });

  it("skips totals when a pass writes nothing", () => {
    scanSingleFile({
      meta: { sessionId: "session-3" },
      turns: [],
      events: [],
      messages: [],
    });

    expect(vi.mocked(updateSessionTotals)).not.toHaveBeenCalled();
  });

  it("recomputes fork totals after the fork's inserts", () => {
    scanSingleFile({
      meta: { sessionId: "session-4" },
      turns: [{ id: "t1" }],
      events: [],
      messages: [],
      forks: [
        {
          meta: { sessionId: "fork-1" },
          turns: [],
          events: [{ id: "fe1", ordinal: 0 }],
          messages: [{ id: "fm1" }],
        },
      ],
    });

    expect(vi.mocked(updateSessionTotals)).toHaveBeenCalledWith("fork-1");
    const forkTotalsOrder =
      vi.mocked(updateSessionTotals).mock.invocationCallOrder[
        vi.mocked(updateSessionTotals).mock.calls.length - 1
      ] ?? 0;
    const lastEventsOrder =
      vi.mocked(insertScannerEvents).mock.invocationCallOrder.at(-1) ??
      Infinity;
    expect(forkTotalsOrder).toBeGreaterThan(lastEventsOrder);
  });
});
