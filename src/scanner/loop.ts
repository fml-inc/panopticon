import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { config } from "../config.js";
import {
  beginDatabaseRebuildGate,
  type DatabaseRebuildGateHandle,
} from "../db/rebuild-gate.js";
import {
  closeDb,
  getDb,
  needsClaimsRebuild,
  needsRawDataResync,
} from "../db/schema.js";
import { updateSessionMessageCounts } from "../db/store.js";
import { rebuildIntentClaimsFromScanner } from "../intent/asserters/from_scanner.js";
import { reconcileLandedClaimsFromDisk } from "../intent/asserters/landed_from_disk.js";
import { rebuildIntentProjection } from "../intent/project.js";
// Import targets so they self-register before we iterate the registry
import "../targets/index.js";
import { getArchiveBackend } from "../archive/index.js";
import { log } from "../log.js";
import { captureException } from "../sentry.js";
import { runSessionSummaryPass as runSessionSummaryPassSafe } from "../session_summaries/pass.js";
import { allTargets } from "../targets/registry.js";
import type {
  DiscoveredFile,
  ParseResult,
  TargetScannerSpec,
} from "../targets/types.js";
import { rebuildClaimsDerivedState } from "./claims-rebuild.js";
import { clearScannerStatus, writeScannerStatus } from "./status.js";
import {
  getEventCount,
  getMaxOrdinal,
  getTurnCount,
  insertMessages,
  insertScannerEvents,
  insertTurns,
  linkSubagentSessions,
  readArchivedSize,
  readFileWatermark,
  readKnownScannerFiles,
  readSessionIdByScannerFile,
  resetFileForReparse,
  shouldResetWatermark,
  updateSessionTotals,
  upsertSession,
  writeArchivedSize,
  writeFileWatermark,
} from "./store.js";
import type { ScannerHandle, ScannerOptions } from "./types.js";

const DEFAULT_IDLE_MS = 60_000;
const DEFAULT_CATCHUP_MS = 5_000;
const SCAN_STATUS_EVERY_MS = 5_000;
const MAX_PROFILE_DETAILS = 5;
const SLOW_SCAN_DETAIL_MS = 250;

interface ScanTargetProfile {
  source: string;
  filesDiscovered: number;
  filesScanned: number;
  turns: number;
  touchedSessions: number;
  reparses: number;
  parseMs: number;
  dbWriteMs: number;
  archiveMs: number;
}

interface ScanFileProfile {
  source: string;
  filePath: string;
  parseMs: number;
  dbWriteMs: number;
  archiveMs: number;
  totalMs: number;
  turns: number;
  messages: number;
  events: number;
  forks: number;
  sessionsTouched: number;
  reparsedFromStart: boolean;
}

interface ScanSessionProfile {
  sessionId: string;
  scannerMs: number;
  scannerIntents: number;
  scannerEdits: number;
  reconcileMs: number;
  reconciledEdits: number;
  reconcileActiveLoadMs: number;
  reconcileActiveIntentsLoaded: number;
  reconcileActiveEditsLoaded: number;
  projectionMs: number;
  projectedIntents: number;
  projectedEdits: number;
  projectedSessionSummaries: number;
  memberships: number;
  provenance: number;
  projectionActiveLoadMs: number;
  projectionActiveIntentsLoaded: number;
  projectionActiveEditsLoaded: number;
  totalMs: number;
}

interface ScanProfile {
  totalMs: number;
  parseMs: number;
  dbWriteMs: number;
  archiveMs: number;
  rebuildScannerMs: number;
  reconcileMs: number;
  projectionMs: number;
  linkMs: number;
  linkedSessions: number;
  targets: ScanTargetProfile[];
  files: ScanFileProfile[];
  sessions: ScanSessionProfile[];
}

interface ScanOnceOptions {
  profileLabel?: string;
  logDetails?: boolean;
  progressEveryMs?: number;
  onProgress?: (progress: ScanProgress) => void;
}

interface ScanOnceResult {
  filesScanned: number;
  newTurns: number;
  touchedSessions: string[];
  profile: ScanProfile;
}

interface ScanProgress {
  label: string;
  elapsedMs: number;
  phase: "files" | "sessions";
  processedFiles: number;
  discoveredFiles: number;
  filesScanned: number;
  newTurns: number;
  touchedSessions: number;
  currentSource?: string;
  processedSessions?: number;
  totalSessions?: number;
  currentSessionId?: string;
}

export interface ScannerLoopState {
  reparseChecked: boolean;
  ready: boolean;
  startedAtMs: number;
}

export interface ScannerTickResult extends ScannerLoopState {
  hadWork: boolean;
  becameReady: boolean;
}

function formatMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  if (ms >= 100) return `${Math.round(ms)}ms`;
  return `${ms.toFixed(1)}ms`;
}

async function runSessionSummaryPass(
  logSummary: (msg: string) => void,
): Promise<{
  updated: number;
}> {
  return runSessionSummaryPassSafe({
    log: logSummary,
    enrichmentLog: (msg) => log.scanner.info(msg),
    enrichmentLimit: config.sessionSummaryScannerEnrichLimit ?? 1,
    onEnrichmentError: (err) => {
      log.scanner.error(
        `Session summary enrichment error: ${err instanceof Error ? err.message : err}`,
      );
    },
  });
}

function sortByDurationDesc<T extends { totalMs: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => b.totalMs - a.totalMs);
}

function logScanProfile(
  result: ScanOnceResult,
  opts: ScanOnceOptions | undefined,
): void {
  const label = opts?.profileLabel ?? "scan";
  const prefix = `${label} profile`;
  const { profile } = result;
  log.scanner.debug(
    `${prefix}: total=${formatMs(profile.totalMs)} files=${result.filesScanned} turns=${result.newTurns} touched_sessions=${result.touchedSessions.length} phases(parse=${formatMs(profile.parseMs)} db=${formatMs(profile.dbWriteMs)} archive=${formatMs(profile.archiveMs)} claims=${formatMs(profile.rebuildScannerMs)} landed=${formatMs(profile.reconcileMs)} projection=${formatMs(profile.projectionMs)} link=${formatMs(profile.linkMs)})`,
  );

  const shouldLogDetails =
    opts?.logDetails === true || profile.totalMs >= SLOW_SCAN_DETAIL_MS;
  if (!shouldLogDetails) return;

  for (const target of profile.targets) {
    log.scanner.debug(
      `${prefix} target: source=${target.source} discovered=${target.filesDiscovered} scanned=${target.filesScanned} turns=${target.turns} touched_sessions=${target.touchedSessions} reparses=${target.reparses} parse=${formatMs(target.parseMs)} db=${formatMs(target.dbWriteMs)} archive=${formatMs(target.archiveMs)}`,
    );
  }

  for (const file of sortByDurationDesc(profile.files).slice(
    0,
    MAX_PROFILE_DETAILS,
  )) {
    log.scanner.debug(
      `${prefix} file: total=${formatMs(file.totalMs)} source=${file.source} turns=${file.turns} messages=${file.messages} events=${file.events} forks=${file.forks} touched_sessions=${file.sessionsTouched} parse=${formatMs(file.parseMs)} db=${formatMs(file.dbWriteMs)} archive=${formatMs(file.archiveMs)} reparsed=${file.reparsedFromStart ? "yes" : "no"} path=${file.filePath}`,
    );
  }

  for (const session of sortByDurationDesc(profile.sessions).slice(
    0,
    MAX_PROFILE_DETAILS,
  )) {
    log.scanner.debug(
      `${prefix} session: total=${formatMs(session.totalMs)} session=${session.sessionId} claims=${formatMs(session.scannerMs)} intents=${session.scannerIntents} edits=${session.scannerEdits} landed=${formatMs(session.reconcileMs)} checked=${session.reconciledEdits} active_load=${formatMs(session.reconcileActiveLoadMs)} active_intents=${session.reconcileActiveIntentsLoaded} active_edits=${session.reconcileActiveEditsLoaded} projection=${formatMs(session.projectionMs)} projected_intents=${session.projectedIntents} projected_edits=${session.projectedEdits} summaries=${session.projectedSessionSummaries} memberships=${session.memberships} provenance=${session.provenance} projection_active_load=${formatMs(session.projectionActiveLoadMs)} projection_active_intents=${session.projectionActiveIntentsLoaded} projection_active_edits=${session.projectionActiveEditsLoaded}`,
    );
  }
}

function writeActiveScanStatus(
  startedAtMs: number,
  isStartupScan: boolean,
  progress?: ScanProgress,
): void {
  const filesPhase = isStartupScan ? "startup_scan" : "incremental_scan";
  const sessionsPhase = isStartupScan
    ? "startup_process"
    : "incremental_process";
  const phase = progress?.phase === "sessions" ? sessionsPhase : filesPhase;
  const message =
    progress?.phase === "sessions"
      ? isStartupScan
        ? "Processing touched sessions from startup scan..."
        : "Processing touched sessions..."
      : isStartupScan
        ? "Running startup scan..."
        : "Scanning session files...";

  writeScannerStatus({
    pid: process.pid,
    phase,
    message,
    startedAtMs,
    elapsedMs: progress?.elapsedMs ?? Date.now() - startedAtMs,
    processedFiles: progress?.processedFiles,
    discoveredFiles: progress?.discoveredFiles,
    filesScanned: progress?.filesScanned,
    newTurns: progress?.newTurns,
    touchedSessions: progress?.touchedSessions,
    currentSource: progress?.currentSource,
    processedSessions: progress?.processedSessions,
    totalSessions: progress?.totalSessions,
    currentSessionId: progress?.currentSessionId,
  });
}

export function scanOnce(opts?: ScanOnceOptions): ScanOnceResult {
  const startedAt = performance.now();
  getDb(); // ensure DB is accessible

  const label = opts?.profileLabel ?? "scan";
  const progressEveryMs = opts?.progressEveryMs ?? 15_000;
  let filesScanned = 0;
  let newTurns = 0;
  const touchedSessions = new Set<string>();
  const fileProfiles: ScanFileProfile[] = [];
  const targetProfiles = new Map<string, ScanTargetProfile>();
  const targetTouchedSessions = new Map<string, Set<string>>();
  let parseMs = 0;
  let dbWriteMs = 0;
  let archiveMs = 0;
  let rebuildScannerMs = 0;
  let reconcileMs = 0;
  let projectionMs = 0;
  let linkMs = 0;
  let linkedSessions = 0;
  let processedFiles = 0;
  let discoveredFiles = 0;
  let processedSessions = 0;
  let lastProgressAt = startedAt;
  let lastProgressKey = "";

  const emitProgress = (
    phase: "files" | "sessions",
    force = false,
    currentSource?: string,
    currentSessionId?: string,
  ) => {
    if (!opts?.onProgress) return;
    const now = performance.now();
    const progressKey = `${phase}:${processedFiles}:${processedSessions}`;
    if (!force && now - lastProgressAt < progressEveryMs) return;
    if (force && lastProgressKey === progressKey) return;
    lastProgressAt = now;
    lastProgressKey = progressKey;
    opts.onProgress({
      label,
      elapsedMs: now - startedAt,
      phase,
      processedFiles,
      discoveredFiles,
      filesScanned,
      newTurns,
      touchedSessions: touchedSessions.size,
      currentSource,
      processedSessions: phase === "sessions" ? processedSessions : undefined,
      totalSessions: phase === "sessions" ? touchedSessions.size : undefined,
      currentSessionId,
    });
  };

  const discoveredTargets: Array<{
    source: string;
    scanner: TargetScannerSpec;
    files: DiscoveredFile[];
  }> = [];
  for (const target of allTargets()) {
    if (!target.scanner) continue;
    const filePaths = new Set<string>();
    for (const { filePath } of target.scanner.discover()) {
      filePaths.add(filePath);
    }
    for (const filePath of readKnownScannerFiles(target.id)) {
      filePaths.add(filePath);
    }
    const files = [...filePaths].map((filePath) => ({ filePath }));
    discoveredFiles += files.length;
    discoveredTargets.push({
      source: target.id,
      scanner: target.scanner,
      files,
    });
  }

  if (discoveredFiles > 0) {
    emitProgress("files", true);
  }

  for (const target of discoveredTargets) {
    const source = target.source;
    const targetProfile = targetProfiles.get(source) ?? {
      source,
      filesDiscovered: 0,
      filesScanned: 0,
      turns: 0,
      touchedSessions: 0,
      reparses: 0,
      parseMs: 0,
      dbWriteMs: 0,
      archiveMs: 0,
    };
    targetProfiles.set(source, targetProfile);
    if (!targetTouchedSessions.has(source)) {
      targetTouchedSessions.set(source, new Set<string>());
    }

    targetProfile.filesDiscovered += target.files.length;

    for (const { filePath } of target.files) {
      try {
        const fileStartedAt = performance.now();
        let fileParseMs = 0;
        let fileDbWriteMs = 0;
        let fileArchiveMs = 0;
        let reparsedFromStart = false;
        const watermark = readFileWatermark(filePath);
        let offset = watermark.byteOffset;
        let parserState = offset > 0 ? watermark.parserState : undefined;

        // Detect file rotation/truncation/recreation: if the file is
        // smaller than the recorded watermark, the offset is meaningless.
        // Reset and reparse from byte 0. statSync may throw if the file
        // is gone — let parseFile handle that case below.
        if (offset > 0) {
          let currentSize: number | null = null;
          try {
            currentSize = fs.statSync(filePath).size;
          } catch {
            currentSize = null;
          }
          if (
            currentSize !== null &&
            shouldResetWatermark(currentSize, offset)
          ) {
            log.scanner.warn(
              `${filePath}: file size ${currentSize} < watermark ${offset}, resetting (truncated/recreated)`,
            );
            const resetSessionId =
              watermark.sessionId ??
              readSessionIdByScannerFile(filePath, source);
            resetFileForReparse(filePath, resetSessionId);
            offset = 0;
            parserState = undefined;
          }
        }

        // Stateful parsers cannot safely resume from a byte watermark without
        // the matching parser checkpoint. Reset before parseFile so this also
        // repairs dormant files that have no bytes appended after an upgrade.
        if (
          offset > 0 &&
          target.scanner.validateParserState &&
          !target.scanner.validateParserState(parserState)
        ) {
          log.scanner.warn(
            `${filePath}: parser checkpoint missing or invalid at watermark ${offset}, resetting`,
          );
          const resetSessionId =
            watermark.sessionId ?? readSessionIdByScannerFile(filePath, source);
          resetFileForReparse(filePath, resetSessionId);
          offset = 0;
          parserState = undefined;
        }

        let parseStartedAt = performance.now();
        let result = target.scanner.parseFile(filePath, offset, parserState);
        fileParseMs += performance.now() - parseStartedAt;
        if (!result) {
          parseMs += fileParseMs;
          targetProfile.parseMs += fileParseMs;
          continue;
        }

        if (offset > 0 && !result.meta?.sessionId) {
          rehydrateIncrementalSession(
            result,
            watermark.sessionId,
            filePath,
            source,
          );
        }

        // If incremental parse detected a DAG fork, reset watermark
        // and reparse from byte 0 so fork detection runs on the full file.
        if (result.needsFullReparse && offset > 0) {
          reparsedFromStart = true;
          targetProfile.reparses += 1;
          resetFileForReparse(filePath, result.meta?.sessionId);
          offset = 0;
          parserState = undefined;
          parseStartedAt = performance.now();
          result = target.scanner.parseFile(filePath, 0, parserState);
          fileParseMs += performance.now() - parseStartedAt;
          if (!result) {
            parseMs += fileParseMs;
            targetProfile.parseMs += fileParseMs;
            continue;
          }
          log.scanner.debug(`Reparsing ${filePath} from start (fork detected)`);
        }

        filesScanned++;
        targetProfile.filesScanned += 1;
        parseMs += fileParseMs;
        targetProfile.parseMs += fileParseMs;

        // When reading from byte 0 (full file), turn indices start at 0 so
        // INSERT OR IGNORE deduplicates. When incremental (offset > 0),
        // re-index from existing turn count — unless the parser produces
        // absolute indices (e.g. Gemini re-reads the full JSON file).
        if (offset > 0 && result.meta?.sessionId && !result.absoluteIndices) {
          const existingCount = getTurnCount(result.meta.sessionId, source);
          if (existingCount > 0) {
            reindexTurns(result, existingCount);
          }
          // Re-index message ordinals for incremental reads
          if (result.messages.length > 0) {
            const maxOrd = getMaxOrdinal(result.meta.sessionId);
            reindexMessages(result, maxOrd + 1);
          }
        }
        if (
          result.meta?.sessionId &&
          result.events.length > 0 &&
          !result.absoluteIndices
        ) {
          const eventStart =
            offset > 0 ? getEventCount(result.meta.sessionId, source) : 0;
          reindexEvents(result, eventStart);
        }

        if (!result.meta?.sessionId) {
          if (offset > 0) {
            captureException(
              new Error("Incremental scanner chunk missing session metadata"),
              {
                component: "scanner",
                file_path: filePath,
                source,
                byte_offset: offset,
                new_byte_offset: result.newByteOffset,
              },
            );
          }
          // Fail open for now: keep advancing the watermark so one bad
          // incremental chunk does not stall the scanner indefinitely.
          writeFileWatermark(
            filePath,
            result.newByteOffset,
            result.meta?.sessionId,
            result.parserState,
          );
          continue;
        }

        // Each session's rows commit in their own transaction. The file
        // watermark is advanced only AFTER the main session and every fork are
        // durable (below), so a crash mid-file leaves the watermark unmoved and
        // the next scan reprocesses the whole file. Reprocessing is idempotent:
        // scanner inserts are INSERT OR IGNORE / deterministic-sync_id upserts,
        // so re-running cannot duplicate turns, messages, or tool calls. When
        // the parser returns multiple sessions (state.db holds many), advancing
        // the watermark inside the first session's transaction would strand the
        // rest on any later error.
        const sessionId = result.meta.sessionId;
        const fileMeta = result.meta;
        const fileResult = result;
        const db = getDb();
        const writeStartedAt = performance.now();
        // Count turns that were actually inserted or changed (not just
        // re-emitted), so an unchanged re-snapshot doesn't keep the loop at its
        // catch-up cadence or look like work.
        let changedTurns = 0;
        db.transaction(() => {
          upsertSession(fileMeta, filePath, source);

          if (fileResult.turns.length > 0) {
            changedTurns = insertTurns(fileResult.turns, source);
          }

          if (fileResult.events.length > 0) {
            insertScannerEvents(fileResult.events, source);
          }

          if (
            fileResult.messages.length > 0 ||
            fileResult.orphanedToolResults?.size
          ) {
            insertMessages(fileResult.messages, fileResult.orphanedToolResults);
            updateSessionMessageCounts(sessionId);
          }
          if (
            fileResult.turns.length > 0 ||
            fileResult.events.length > 0 ||
            fileResult.messages.length > 0 ||
            fileResult.orphanedToolResults?.size
          ) {
            // Tool calls are inserted with messages, so recompute all scanner
            // totals only after every row from this checkpoint is durable.
            updateSessionTotals(sessionId);
          }
        })();
        fileDbWriteMs += performance.now() - writeStartedAt;
        dbWriteMs += fileDbWriteMs;
        targetProfile.dbWriteMs += fileDbWriteMs;
        touchedSessions.add(sessionId);
        targetTouchedSessions.get(source)?.add(sessionId);

        newTurns += changedTurns;
        targetProfile.turns += result.turns.length;

        // Process fork results (additional sessions from DAG analysis)
        if (result.forks) {
          for (const fork of result.forks) {
            if (!fork.meta?.sessionId) continue;
            if (fork.events.length > 0) {
              reindexEvents(fork, 0);
            }
            const forkSessionId = fork.meta.sessionId;
            const forkMeta = fork.meta;
            const forkWriteStartedAt = performance.now();
            let forkChangedTurns = 0;
            db.transaction(() => {
              upsertSession(forkMeta, filePath, source);
              if (fork.turns.length > 0) {
                forkChangedTurns = insertTurns(fork.turns, source);
              }
              if (fork.events.length > 0) {
                insertScannerEvents(fork.events, source);
              }
              if (fork.messages.length > 0 || fork.orphanedToolResults?.size) {
                insertMessages(fork.messages, fork.orphanedToolResults);
                updateSessionMessageCounts(forkSessionId);
              }
              if (
                fork.turns.length > 0 ||
                fork.events.length > 0 ||
                fork.messages.length > 0 ||
                fork.orphanedToolResults?.size
              ) {
                updateSessionTotals(forkSessionId);
              }
              // No watermark — shared file, one watermark for the whole file
            })();
            const forkWriteMs = performance.now() - forkWriteStartedAt;
            fileDbWriteMs += forkWriteMs;
            dbWriteMs += forkWriteMs;
            targetProfile.dbWriteMs += forkWriteMs;
            touchedSessions.add(forkSessionId);
            targetTouchedSessions.get(source)?.add(forkSessionId);
            newTurns += forkChangedTurns;
            targetProfile.turns += fork.turns.length;
          }
        }

        // Advance the file watermark only after the main session and all forks
        // are durable. A crash before this point leaves the watermark unmoved
        // and the next scan reprocesses the file idempotently.
        writeFileWatermark(
          filePath,
          result.newByteOffset,
          fileMeta.sessionId,
          result.parserState,
        );

        // Archive raw file for 100% recall
        const archiveStartedAt = performance.now();
        try {
          const fileSize = fs.statSync(filePath).size;
          const archivedSize = readArchivedSize(filePath);
          if (fileSize > archivedSize) {
            const rawContent = fs.readFileSync(filePath);
            getArchiveBackend().putSync(
              result.meta.sessionId,
              source,
              rawContent,
            );
            writeArchivedSize(filePath, fileSize);
          }
        } catch (archiveErr) {
          // Archive failure is non-fatal
          log.scanner.warn(
            `Archive error for ${filePath}: ${archiveErr instanceof Error ? archiveErr.message : archiveErr}`,
          );
        } finally {
          fileArchiveMs += performance.now() - archiveStartedAt;
          archiveMs += fileArchiveMs;
          targetProfile.archiveMs += fileArchiveMs;
        }

        fileProfiles.push({
          source,
          filePath,
          parseMs: fileParseMs,
          dbWriteMs: fileDbWriteMs,
          archiveMs: fileArchiveMs,
          totalMs: performance.now() - fileStartedAt,
          turns:
            result.turns.length +
            (result.forks?.reduce((sum, fork) => sum + fork.turns.length, 0) ??
              0),
          messages:
            result.messages.length +
            (result.forks?.reduce(
              (sum, fork) => sum + fork.messages.length,
              0,
            ) ?? 0),
          events:
            result.events.length +
            (result.forks?.reduce((sum, fork) => sum + fork.events.length, 0) ??
              0),
          forks: result.forks?.length ?? 0,
          sessionsTouched: 1 + (result.forks?.length ?? 0),
          reparsedFromStart,
        });
      } finally {
        processedFiles += 1;
        emitProgress("files", false, source);
      }
    }
  }

  if (discoveredFiles > 0) {
    emitProgress("files", true);
  }

  for (const profile of targetProfiles.values()) {
    profile.touchedSessions =
      targetTouchedSessions.get(profile.source)?.size ?? 0;
  }

  const sessionProfiles: ScanSessionProfile[] = [];

  // Link subagent sessions to parents after all files are processed
  if (filesScanned > 0) {
    if (touchedSessions.size > 0) {
      emitProgress("sessions", true);
      for (const sessionId of touchedSessions) {
        const sessionProfile: ScanSessionProfile = {
          sessionId,
          scannerMs: 0,
          scannerIntents: 0,
          scannerEdits: 0,
          reconcileMs: 0,
          reconciledEdits: 0,
          reconcileActiveLoadMs: 0,
          reconcileActiveIntentsLoaded: 0,
          reconcileActiveEditsLoaded: 0,
          projectionMs: 0,
          projectedIntents: 0,
          projectedEdits: 0,
          projectedSessionSummaries: 0,
          memberships: 0,
          provenance: 0,
          projectionActiveLoadMs: 0,
          projectionActiveIntentsLoaded: 0,
          projectionActiveEditsLoaded: 0,
          totalMs: 0,
        };

        let phaseStartedAt = performance.now();
        const scannerResult = rebuildIntentClaimsFromScanner({ sessionId });
        sessionProfile.scannerMs = performance.now() - phaseStartedAt;
        sessionProfile.scannerIntents = scannerResult.intents;
        sessionProfile.scannerEdits = scannerResult.edits;
        rebuildScannerMs += sessionProfile.scannerMs;

        phaseStartedAt = performance.now();
        const landedResult = reconcileLandedClaimsFromDisk({ sessionId });
        sessionProfile.reconcileMs = performance.now() - phaseStartedAt;
        sessionProfile.reconciledEdits = landedResult.checked;
        sessionProfile.reconcileActiveLoadMs = landedResult.activeLoadMs;
        sessionProfile.reconcileActiveIntentsLoaded =
          landedResult.activeIntentsLoaded;
        sessionProfile.reconcileActiveEditsLoaded =
          landedResult.activeEditsLoaded;
        reconcileMs += sessionProfile.reconcileMs;

        phaseStartedAt = performance.now();
        const projectionResult = rebuildIntentProjection({
          sessionId,
          debounceSessionSummaries: true,
        });
        sessionProfile.projectionMs = performance.now() - phaseStartedAt;
        sessionProfile.projectedIntents = projectionResult.intents;
        sessionProfile.projectedEdits = projectionResult.edits;
        sessionProfile.projectedSessionSummaries =
          projectionResult.sessionSummaries;
        sessionProfile.memberships = projectionResult.memberships;
        sessionProfile.provenance = projectionResult.provenance;
        sessionProfile.projectionActiveLoadMs = projectionResult.activeLoadMs;
        sessionProfile.projectionActiveIntentsLoaded =
          projectionResult.activeIntentsLoaded;
        sessionProfile.projectionActiveEditsLoaded =
          projectionResult.activeEditsLoaded;
        projectionMs += sessionProfile.projectionMs;

        sessionProfile.totalMs =
          sessionProfile.scannerMs +
          sessionProfile.reconcileMs +
          sessionProfile.projectionMs;
        sessionProfiles.push(sessionProfile);
        processedSessions += 1;
        emitProgress("sessions", false, undefined, sessionId);
      }
      emitProgress("sessions", true);
    }
    const linkStartedAt = performance.now();
    linkedSessions = linkSubagentSessions();
    linkMs += performance.now() - linkStartedAt;
    if (linkedSessions > 0) {
      log.scanner.debug(
        `Linked ${linkedSessions} subagent session${linkedSessions > 1 ? "s" : ""}`,
      );
    }
    const scanSummary = `Scanned ${filesScanned} files, ${newTurns} new turns`;
    if (newTurns > 0) {
      log.scanner.info(scanSummary);
    } else {
      log.scanner.debug(scanSummary);
    }
  }

  const result: ScanOnceResult = {
    filesScanned,
    newTurns,
    touchedSessions: [...touchedSessions],
    profile: {
      totalMs: performance.now() - startedAt,
      parseMs,
      dbWriteMs,
      archiveMs,
      rebuildScannerMs,
      reconcileMs,
      projectionMs,
      linkMs,
      linkedSessions,
      targets: [...targetProfiles.values()],
      files: fileProfiles,
      sessions: sessionProfiles,
    },
  };

  if (filesScanned > 0 || opts?.logDetails === true) {
    logScanProfile(result, opts);
  }

  return result;
}

function reindexTurns(result: ParseResult, startIndex: number): void {
  for (let i = 0; i < result.turns.length; i++) {
    result.turns[i].turnIndex = startIndex + i;
  }
}

function reindexMessages(result: ParseResult, startOrdinal: number): void {
  for (let i = 0; i < result.messages.length; i++) {
    result.messages[i].ordinal = startOrdinal + i;
  }
}

function reindexEvents(result: ParseResult, startIndex: number): void {
  for (let i = 0; i < result.events.length; i++) {
    result.events[i].eventIndex = startIndex + i;
  }
}

function rehydrateIncrementalSession(
  result: ParseResult,
  knownSessionId: string | undefined,
  filePath: string,
  source: string,
): void {
  const sessionId =
    knownSessionId ?? readSessionIdByScannerFile(filePath, source);
  if (!sessionId) return;

  result.meta = {
    ...result.meta,
    sessionId: result.meta?.sessionId ?? sessionId,
  };
  for (const turn of result.turns) {
    if (!turn.sessionId) turn.sessionId = sessionId;
  }
  for (const event of result.events) {
    if (!event.sessionId) event.sessionId = sessionId;
  }
  for (const message of result.messages) {
    if (!message.sessionId) message.sessionId = sessionId;
  }
}

export async function runScannerTickInProcess(
  state: ScannerLoopState,
): Promise<ScannerTickResult> {
  let { reparseChecked, ready } = state;
  let hadWork = false;
  let becameReady = false;

  try {
    // On first tick, check if data version requires a full reparse.
    if (!reparseChecked) {
      reparseChecked = true;
      if (needsRawDataResync()) {
        log.scanner.info("Data version outdated — running atomic reparse...");
        try {
          const { reparseAll } = await import("./reparse.js");
          const result = reparseAll((msg) => log.scanner.debug(msg));
          clearScannerStatus();
          if (!result.success) {
            log.scanner.error(`Reparse failed: ${result.error ?? "unknown"}`);
          }
        } catch (err) {
          clearScannerStatus();
          log.scanner.error(
            `Reparse error: ${err instanceof Error ? err.message : err}`,
          );
        }
        return {
          ...state,
          reparseChecked,
          ready,
          hadWork: true,
          becameReady,
        };
      }
      if (needsClaimsRebuild()) {
        log.scanner.info(
          "Claims data outdated — rebuilding from local raw data...",
        );
        try {
          rebuildClaimsDerivedState((msg) => log.scanner.info(msg));
          clearScannerStatus();
        } catch (err) {
          log.scanner.error(
            `Claims rebuild error: ${err instanceof Error ? err.message : err}`,
          );
        }
        return {
          ...state,
          reparseChecked,
          ready,
          hadWork: true,
          becameReady,
        };
      }
    }

    try {
      const isStartupScan = !ready;
      const scanStatusStartedAtMs = Date.now();
      writeActiveScanStatus(scanStatusStartedAtMs, isStartupScan);
      const { newTurns } = scanOnce({
        profileLabel: isStartupScan ? "startup scan" : "scan",
        logDetails: isStartupScan,
        progressEveryMs: SCAN_STATUS_EVERY_MS,
        onProgress: (progress) => {
          writeActiveScanStatus(scanStatusStartedAtMs, isStartupScan, progress);
        },
      });
      hadWork = newTurns > 0;
      clearScannerStatus();

      if (!ready) {
        ready = true;
        becameReady = true;
        clearScannerStatus();
        log.scanner.info(
          `Scanner ready in ${formatMs(Date.now() - state.startedAtMs)}`,
        );
      }

      // Only generate summaries when idle and scanner is ready.
      if (!hadWork && ready) {
        try {
          const summaryStartedAt = performance.now();
          const result = await runSessionSummaryPass((msg) =>
            log.scanner.debug(msg),
          );
          const summaryMessage = `Session summary pass: updated=${result.updated} total=${formatMs(performance.now() - summaryStartedAt)}`;
          if (result.updated > 0) {
            log.scanner.info(summaryMessage);
          } else {
            log.scanner.debug(summaryMessage);
          }
        } catch (err) {
          log.scanner.error(
            `Session summary error: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
    } catch (err) {
      clearScannerStatus();
      log.scanner.error(
        `Scan error: ${err instanceof Error ? err.message : err}`,
      );
    }
  } catch (err) {
    clearScannerStatus();
    log.scanner.error(
      `Scanner tick error: ${err instanceof Error ? err.message : err}`,
    );
  }

  return {
    ...state,
    reparseChecked,
    ready,
    hadWork,
    becameReady,
  };
}

interface ScannerWorkerMessage {
  ok: boolean;
  result?: ScannerTickResult;
  error?: string;
}

interface StartupRebuildGateReason {
  phase: "reparse_init" | "claims_rebuild_init";
  message: string;
}

function getScannerWorkerUrl(): URL {
  const override = process.env.PANOPTICON_SCANNER_WORKER_PATH;
  if (override) return pathToFileURL(override);

  const currentPath = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentPath);
  const entryDir = path.dirname(process.argv[1] ?? currentPath);
  const candidates = [
    path.join(currentDir, "worker.js"),
    path.join(currentDir, "worker.ts"),
    path.join(currentDir, "scanner-worker.js"),
    path.join(entryDir, "scanner-worker.js"),
    path.join(entryDir, "scanner", "worker.js"),
  ];
  const workerPath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!workerPath) {
    throw new Error(
      `Scanner worker script not found; checked ${candidates.join(", ")}`,
    );
  }
  return pathToFileURL(workerPath);
}

function runScannerTickInWorker(
  state: ScannerLoopState,
): Promise<ScannerTickResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(getScannerWorkerUrl(), {
      workerData: { state },
    });
    let settled = false;

    worker.once("message", (message: ScannerWorkerMessage) => {
      settled = true;
      if (message?.ok && message.result) {
        resolve(message.result);
        return;
      }
      reject(new Error(message?.error ?? "Scanner worker failed"));
    });
    worker.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    worker.once("exit", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        reject(new Error("Scanner worker exited without a result"));
      } else {
        reject(new Error(`Scanner worker exited with code ${code}`));
      }
    });
  });
}

function detectStartupRebuildGateReason(): StartupRebuildGateReason | null {
  try {
    if (needsRawDataResync()) {
      return {
        phase: "reparse_init",
        message: "Startup scanner worker is running atomic reparse...",
      };
    }
    if (needsClaimsRebuild()) {
      return {
        phase: "claims_rebuild_init",
        message: "Startup scanner worker is rebuilding derived state...",
      };
    }
  } catch (err) {
    log.scanner.error(
      `Startup rebuild preflight error: ${err instanceof Error ? err.message : err}`,
    );
  } finally {
    // The preflight opens the parent process DB handle to inspect data
    // versions. Close it before a worker can swap or rebuild the database.
    closeDb();
  }
  return null;
}

export function createScannerLoop(opts: ScannerOptions): ScannerHandle {
  const idleMs = opts.idleIntervalMs ?? DEFAULT_IDLE_MS;
  const catchUpMs = opts.catchUpIntervalMs ?? DEFAULT_CATCHUP_MS;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopping = false;
  let ticking = false;
  let state: ScannerLoopState = {
    reparseChecked: false,
    ready: false,
    startedAtMs: 0,
  };

  function scheduleNext(hadWork: boolean): void {
    if (stopping) return;
    const delay = hadWork ? catchUpMs : idleMs;
    timer = setTimeout(() => {
      void tick();
    }, delay);
    if (!opts.keepAlive && timer.unref) {
      timer.unref();
    }
  }

  async function tick(): Promise<void> {
    if (stopping || ticking) return;
    ticking = true;

    try {
      const shouldRunInWorker = opts.runInWorker === true && !state.ready;
      const result = shouldRunInWorker
        ? await (async () => {
            const gateReason = detectStartupRebuildGateReason();
            const rebuildGate: DatabaseRebuildGateHandle | null = gateReason
              ? beginDatabaseRebuildGate(gateReason)
              : null;
            try {
              return await runScannerTickInWorker(state);
            } finally {
              // The worker owns its own module-level SQLite singleton. If the
              // main thread opened a DB handle during a worker reparse, close
              // it before releasing the parent gate so later requests reopen
              // the post-swap database file.
              closeDb();
              rebuildGate?.release();
            }
          })()
        : await runScannerTickInProcess(state);
      state = {
        reparseChecked: result.reparseChecked,
        ready: result.ready,
        startedAtMs: result.startedAtMs,
      };
      if (result.becameReady) {
        opts.onReady?.();
      }
      if (!stopping) {
        scheduleNext(result.hadWork);
      }
    } catch (err) {
      clearScannerStatus();
      log.scanner.error(
        `Scanner tick error: ${err instanceof Error ? err.message : err}`,
      );
      if (!stopping) scheduleNext(true);
    } finally {
      ticking = false;
    }
  }

  return {
    start() {
      if (timer) return;
      stopping = false;
      state = {
        reparseChecked: false,
        ready: false,
        startedAtMs: Date.now(),
      };
      clearScannerStatus();
      log.scanner.info("Starting scanner");
      void tick();
    },
    stop() {
      stopping = true;
      clearScannerStatus();
      if (timer) {
        clearTimeout(timer);
        timer = null;
        log.scanner.info("Stopped scanner");
      }
    },
  };
}
