import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("../config.js", () => {
  const _fs = require("node:fs");
  const _os = require("node:os");
  const _path = require("node:path");
  const tmpDir = _path.join(_os.tmpdir(), "pano-scanner-store-test");
  return {
    config: {
      dataDir: tmpDir,
      dbPath: _path.join(tmpDir, "panopticon.db"),
      port: 4318,
      host: "127.0.0.1",
      serverPidFile: _path.join(tmpDir, "panopticon.pid"),
    },
    ensureDataDir: () => _fs.mkdirSync(tmpDir, { recursive: true }),
  };
});

import { config } from "../config.js";
import { closeDb, getDb } from "../db/schema.js";
import type { ParsedMessage } from "../targets/types.js";
import {
  insertMessages,
  readFileWatermark,
  resetFileForReparse,
  shouldResetWatermark,
  upsertSession,
  writeFileWatermark,
} from "./store.js";

function makeAssistantToolMessage(args: {
  sessionId: string;
  inputJson: string;
  toolName?: string;
  timestampMs?: number;
}): ParsedMessage {
  return {
    sessionId: args.sessionId,
    ordinal: 0,
    role: "assistant",
    content: "",
    timestampMs: args.timestampMs ?? 2,
    hasThinking: false,
    hasToolUse: true,
    isSystem: false,
    contentLength: 0,
    hasContextTokens: false,
    hasOutputTokens: false,
    toolCalls: [
      {
        toolUseId: `call-${args.toolName ?? "exec-command"}`,
        toolName: args.toolName ?? "exec_command",
        category: "Bash",
        inputJson: args.inputJson,
        timestampMs: args.timestampMs ?? 2,
      },
    ],
    toolResults: new Map(),
  };
}

function makeGitRepo(slug: string): string {
  const repoRoot = fs.mkdtempSync(path.join(config.dataDir, "repo-"));
  execFileSync("git", ["init"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync(
    "git",
    ["remote", "add", "origin", `git@github.com:${slug}.git`],
    {
      cwd: repoRoot,
      stdio: "ignore",
    },
  );
  return repoRoot;
}

beforeAll(() => {
  fs.rmSync(config.dataDir, { recursive: true, force: true });
  fs.mkdirSync(config.dataDir, { recursive: true });
  getDb();
});

afterAll(() => {
  closeDb();
  fs.rmSync(config.dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = getDb();
  db.prepare("DELETE FROM scanner_file_watermarks").run();
  db.prepare("DELETE FROM scanner_turns").run();
  db.prepare("DELETE FROM scanner_events").run();
  db.prepare("DELETE FROM tool_calls").run();
  db.prepare("DELETE FROM messages").run();
  db.prepare("DELETE FROM session_repositories").run();
  db.prepare("DELETE FROM session_cwds").run();
  db.prepare("DELETE FROM sessions").run();
});

describe("shouldResetWatermark", () => {
  it("returns false when the watermark is at byte 0 (fresh file)", () => {
    // Even if currentSize is somehow weird, a 0 watermark means we're
    // about to reparse from the start anyway — nothing to reset.
    expect(shouldResetWatermark(0, 0)).toBe(false);
    expect(shouldResetWatermark(100, 0)).toBe(false);
  });

  it("returns false when the file has grown (or stayed equal)", () => {
    expect(shouldResetWatermark(500, 100)).toBe(false);
    expect(shouldResetWatermark(100, 100)).toBe(false);
  });

  it("returns true when the file is smaller than the watermark", () => {
    // Truncation: rotated log, `> file`, partial overwrite.
    expect(shouldResetWatermark(50, 100)).toBe(true);
    // Recreation with smaller content: rm + new file.
    expect(shouldResetWatermark(0, 100)).toBe(true);
  });

  it("does not detect same-size replacement (acknowledged limitation)", () => {
    // File replaced with content of identical length — cannot detect via
    // size alone. Documented in the function comment; would need an
    // inode/mtime check to catch.
    expect(shouldResetWatermark(100, 100)).toBe(false);
  });
});

describe("file watermark parser state", () => {
  it("writes the offset and parser state in the same checkpoint", () => {
    const filePath = path.join(config.dataDir, "stateful-session.jsonl");
    const parserState = {
      pendingToolCalls: [
        {
          callId: "call-1",
          name: "exec_command",
          arguments: '{"cmd":"pwd"}',
        },
      ],
      pendingAssistantContent: "working",
    };

    writeFileWatermark(filePath, 123, "session-1", parserState);

    expect(readFileWatermark(filePath)).toEqual({
      byteOffset: 123,
      sessionId: "session-1",
      parserState,
    });
  });

  it("treats malformed persisted parser state as absent", () => {
    const filePath = path.join(config.dataDir, "malformed-state.jsonl");
    getDb()
      .prepare(
        `INSERT INTO scanner_file_watermarks (
           file_path, byte_offset, last_scanned_ms, session_id, parser_state
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(filePath, 456, 1, "session-2", "{not-json");

    expect(readFileWatermark(filePath)).toEqual({
      byteOffset: 456,
      sessionId: "session-2",
      parserState: undefined,
    });
  });

  it("does not advance the offset when parser state serialization fails", () => {
    const filePath = path.join(config.dataDir, "circular-state.jsonl");
    const previousState = { pendingToolCalls: ["call-1"] };
    writeFileWatermark(filePath, 100, "session-3", previousState);

    const circularState: { self?: unknown } = {};
    circularState.self = circularState;

    expect(() =>
      writeFileWatermark(filePath, 200, "session-3", circularState),
    ).toThrow(/circular/i);
    expect(readFileWatermark(filePath)).toEqual({
      byteOffset: 100,
      sessionId: "session-3",
      parserState: previousState,
    });
  });

  it("clears parser state when the next checkpoint omits it", () => {
    const filePath = path.join(config.dataDir, "cleared-state.jsonl");
    writeFileWatermark(filePath, 100, "session-4", {
      pendingToolCalls: ["call-1"],
    });

    writeFileWatermark(filePath, 200, "session-4");

    expect(readFileWatermark(filePath)).toEqual({
      byteOffset: 200,
      sessionId: "session-4",
      parserState: undefined,
    });
  });

  it("rolls back the complete reparse reset when a detail deletion fails", () => {
    const db = getDb();
    const sessionId = "atomic-reset-session";
    const filePath = path.join(config.dataDir, "atomic-reset.jsonl");
    upsertSession({ sessionId, startedAtMs: 1 }, filePath, "codex");
    insertMessages([
      makeAssistantToolMessage({
        sessionId,
        inputJson: JSON.stringify({ cmd: "pwd" }),
      }),
    ]);
    db.prepare(
      `INSERT INTO scanner_turns (
         session_id, source, turn_index, timestamp_ms, sync_id
       ) VALUES (?, ?, ?, ?, ?)`,
    ).run(sessionId, "codex", 0, 1, "turn-sync-id");
    db.prepare(
      `INSERT INTO scanner_events (
         session_id, source, event_index, event_type, timestamp_ms, sync_id
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, "codex", 0, "tool_call", 1, "event-sync-id");
    writeFileWatermark(filePath, 123, sessionId, { schemaVersion: 1 });
    db.exec(`
      CREATE TRIGGER fail_atomic_reset_message_delete
      BEFORE DELETE ON messages
      BEGIN
        SELECT RAISE(ABORT, 'forced reset failure');
      END
    `);

    try {
      expect(() => resetFileForReparse(filePath, sessionId)).toThrow(
        /forced reset failure/,
      );

      expect(readFileWatermark(filePath)).toEqual({
        byteOffset: 123,
        sessionId,
        parserState: { schemaVersion: 1 },
      });
      for (const table of [
        "scanner_turns",
        "scanner_events",
        "messages",
        "tool_calls",
      ]) {
        expect(
          db
            .prepare(
              `SELECT COUNT(*) AS count FROM ${table} WHERE session_id = ?`,
            )
            .get(sessionId),
        ).toEqual({ count: 1 });
      }
    } finally {
      db.exec("DROP TRIGGER IF EXISTS fail_atomic_reset_message_delete");
    }
  });
});

describe("scanner tool input attribution", () => {
  it("records exec_command workdir as a session cwd and repository", () => {
    const sessionId = "scanner-workdir-session";
    const launchCwd = fs.mkdtempSync(path.join(config.dataDir, "workspace-"));
    const repoRoot = makeGitRepo("fml-inc/panopticon");

    upsertSession(
      {
        sessionId,
        cwd: launchCwd,
        startedAtMs: 1,
      },
      path.join(config.dataDir, "session.jsonl"),
      "codex",
    );
    insertMessages([
      makeAssistantToolMessage({
        sessionId,
        inputJson: JSON.stringify({
          cmd: "sed -n '1,240p' README.md",
          workdir: repoRoot,
        }),
      }),
    ]);

    const cwds = getDb()
      .prepare(
        `SELECT cwd FROM session_cwds
         WHERE session_id = ?
         ORDER BY first_seen_ms ASC, cwd ASC`,
      )
      .all(sessionId) as Array<{ cwd: string }>;
    const repos = getDb()
      .prepare(
        `SELECT repository FROM session_repositories
         WHERE session_id = ?
         ORDER BY repository ASC`,
      )
      .all(sessionId) as Array<{ repository: string }>;

    expect(cwds.map((r) => r.cwd)).toEqual([launchCwd, repoRoot]);
    expect(repos.map((r) => r.repository)).toEqual(["fml-inc/panopticon"]);
  });

  it("records EnterWorktree path as a session cwd and repository", () => {
    const sessionId = "scanner-enter-worktree-session";
    const launchCwd = fs.mkdtempSync(path.join(config.dataDir, "workspace-"));
    const worktreeRoot = makeGitRepo("fml-inc/panopticon");

    upsertSession(
      {
        sessionId,
        cwd: launchCwd,
        startedAtMs: 1,
      },
      path.join(config.dataDir, "session.jsonl"),
      "codex",
    );
    insertMessages([
      makeAssistantToolMessage({
        sessionId,
        toolName: "EnterWorktree",
        inputJson: JSON.stringify({
          path: worktreeRoot,
        }),
      }),
    ]);

    const cwds = getDb()
      .prepare(
        `SELECT cwd FROM session_cwds
         WHERE session_id = ?
         ORDER BY first_seen_ms ASC, cwd ASC`,
      )
      .all(sessionId) as Array<{ cwd: string }>;
    const repos = getDb()
      .prepare(
        `SELECT repository FROM session_repositories
         WHERE session_id = ?
         ORDER BY repository ASC`,
      )
      .all(sessionId) as Array<{ repository: string }>;

    expect(cwds.map((r) => r.cwd)).toEqual([launchCwd, worktreeRoot]);
    expect(repos.map((r) => r.repository)).toEqual(["fml-inc/panopticon"]);
  });

  it("records repo-only path fields as repositories without adding cwds", () => {
    const sessionId = "scanner-repo-path-session";
    const launchCwd = fs.mkdtempSync(path.join(config.dataDir, "workspace-"));
    const repoRoot = makeGitRepo("fml-inc/panopticon");
    const srcDir = path.join(repoRoot, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    const filePath = path.join(srcDir, "index.ts");
    fs.writeFileSync(filePath, "export {};\n");

    upsertSession(
      {
        sessionId,
        cwd: launchCwd,
        startedAtMs: 1,
      },
      path.join(config.dataDir, "session.jsonl"),
      "codex",
    );
    insertMessages([
      makeAssistantToolMessage({
        sessionId,
        inputJson: JSON.stringify({
          repo_root: repoRoot,
          dir_path: srcDir,
          file_path: filePath,
          path: srcDir,
        }),
      }),
    ]);

    const cwds = getDb()
      .prepare(
        `SELECT cwd FROM session_cwds
         WHERE session_id = ?
         ORDER BY first_seen_ms ASC, cwd ASC`,
      )
      .all(sessionId) as Array<{ cwd: string }>;
    const repos = getDb()
      .prepare(
        `SELECT repository FROM session_repositories
         WHERE session_id = ?
         ORDER BY repository ASC`,
      )
      .all(sessionId) as Array<{ repository: string }>;

    expect(cwds.map((r) => r.cwd)).toEqual([launchCwd]);
    expect(repos.map((r) => r.repository)).toEqual(["fml-inc/panopticon"]);
  });

  it("records tool input repository slugs directly", () => {
    const sessionId = "scanner-repository-slug-session";
    const launchCwd = fs.mkdtempSync(path.join(config.dataDir, "workspace-"));

    upsertSession(
      {
        sessionId,
        cwd: launchCwd,
        startedAtMs: 1,
      },
      path.join(config.dataDir, "session.jsonl"),
      "codex",
    );
    insertMessages([
      makeAssistantToolMessage({
        sessionId,
        inputJson: JSON.stringify({
          repository: "fml-inc/panopticon",
        }),
      }),
    ]);

    const cwds = getDb()
      .prepare(
        `SELECT cwd FROM session_cwds
         WHERE session_id = ?
         ORDER BY first_seen_ms ASC, cwd ASC`,
      )
      .all(sessionId) as Array<{ cwd: string }>;
    const repos = getDb()
      .prepare(
        `SELECT repository FROM session_repositories
         WHERE session_id = ?
         ORDER BY repository ASC`,
      )
      .all(sessionId) as Array<{ repository: string }>;

    expect(cwds.map((r) => r.cwd)).toEqual([launchCwd]);
    expect(repos.map((r) => r.repository)).toEqual(["fml-inc/panopticon"]);
  });
});
