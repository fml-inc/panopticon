import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getTarget } from "./index.js";

const codex = getTarget("codex")!;
const cleanupDirs: string[] = [];

afterAll(() => {
  for (const dir of cleanupDirs)
    fs.rmSync(dir, { recursive: true, force: true });
});

function writeCodexSession(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pano-codex-scanner-"));
  cleanupDirs.push(dir);
  const filePath = path.join(dir, "session.jsonl");
  fs.writeFileSync(
    filePath,
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
  return filePath;
}

function appendCodexSession(filePath: string, lines: unknown[]): void {
  fs.appendFileSync(
    filePath,
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
}

function persistedParserState(parserState: unknown): unknown {
  return JSON.parse(JSON.stringify(parserState));
}

describe("codex scanner", () => {
  it("preserves a tool lifecycle and assistant state across checkpoints", () => {
    const firstChunk = [
      {
        timestamp: "2026-07-14T00:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "codex-incremental-session",
          cwd: "/workspace/panopticon",
          timestamp: "2026-07-14T00:00:00.000Z",
        },
      },
      {
        timestamp: "2026-07-14T00:00:01.000Z",
        type: "turn_context",
        payload: { model: "gpt-5-codex" },
      },
      {
        timestamp: "2026-07-14T00:00:02.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "inspect the repository" },
      },
      {
        timestamp: "2026-07-14T00:00:03.000Z",
        type: "response_item",
        payload: {
          type: "reasoning",
          content: [{ type: "reasoning_text", text: "Check status first" }],
          summary: [],
        },
      },
      {
        timestamp: "2026-07-14T00:00:04.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "I’ll inspect it." }],
        },
      },
      {
        timestamp: "2026-07-14T00:00:05.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "call-status",
          arguments: '{"cmd":"git status --short"}',
        },
      },
    ];
    const secondChunk = [
      {
        timestamp: "2026-07-14T00:00:06.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call-status",
          output: " M src/index.ts",
        },
      },
    ];
    const thirdChunk = [
      {
        timestamp: "2026-07-14T00:00:07.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 20,
              output_tokens: 5,
              cached_input_tokens: 3,
              reasoning_output_tokens: 2,
            },
          },
        },
      },
    ];
    const filePath = writeCodexSession(firstChunk);

    const first = codex.scanner!.parseFile(filePath, 0)!;
    expect(codex.scanner!.validateParserState?.(first.parserState)).toBe(true);
    expect(first.messages).toHaveLength(1);
    expect(first.events.map((event) => event.eventIndex)).toEqual([0, 1]);

    appendCodexSession(filePath, secondChunk);
    const second = codex.scanner!.parseFile(
      filePath,
      first.newByteOffset,
      persistedParserState(first.parserState),
    )!;
    expect(second.messages).toHaveLength(0);
    expect(second.events[0].eventIndex).toBe(2);

    appendCodexSession(filePath, thirdChunk);
    const third = codex.scanner!.parseFile(
      filePath,
      second.newByteOffset,
      persistedParserState(second.parserState),
    )!;
    expect(third.turns[0]).toMatchObject({
      turnIndex: 1,
      model: "gpt-5-codex",
      role: "assistant",
    });
    expect(third.messages[0]).toMatchObject({
      ordinal: 1,
      model: "gpt-5-codex",
      hasThinking: true,
      hasToolUse: true,
    });
    expect(third.messages[0].content).toContain("Check status first");
    expect(third.messages[0].content).toContain("I’ll inspect it.");
    expect(third.messages[0].toolCalls[0]).toMatchObject({
      toolUseId: "call-status",
      toolName: "exec_command",
    });
    expect(third.messages[0].toolResults.get("call-status")).toMatchObject({
      contentRaw: " M src/index.ts",
    });

    const oneShotPath = writeCodexSession([
      ...firstChunk,
      ...secondChunk,
      ...thirdChunk,
    ]);
    const oneShot = codex.scanner!.parseFile(oneShotPath, 0)!;
    expect([...first.turns, ...second.turns, ...third.turns]).toEqual(
      oneShot.turns,
    );
    expect([...first.events, ...second.events, ...third.events]).toEqual(
      oneShot.events,
    );
    expect([...first.messages, ...second.messages, ...third.messages]).toEqual(
      oneShot.messages,
    );
    expect(third.parserState).toEqual(oneShot.parserState);
  });

  it("keeps result-before-call and synthetic call IDs across checkpoints", () => {
    const filePath = writeCodexSession([
      {
        timestamp: "2026-07-14T00:00:00.000Z",
        type: "session_meta",
        payload: { id: "codex-out-of-order-session" },
      },
      {
        timestamp: "2026-07-14T00:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "late-call",
          output: "already finished",
        },
      },
      {
        timestamp: "2026-07-14T00:00:02.000Z",
        type: "response_item",
        payload: { type: "function_call", name: "read_file" },
      },
    ]);
    const first = codex.scanner!.parseFile(filePath, 0)!;

    appendCodexSession(filePath, [
      {
        timestamp: "2026-07-14T00:00:03.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "late-call",
          arguments: '{"cmd":"pwd"}',
        },
      },
      {
        timestamp: "2026-07-14T00:00:04.000Z",
        type: "response_item",
        payload: { type: "function_call", name: "write_file" },
      },
      {
        timestamp: "2026-07-14T00:00:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 1, output_tokens: 1 },
          },
        },
      },
    ]);
    const second = codex.scanner!.parseFile(
      filePath,
      first.newByteOffset,
      persistedParserState(first.parserState),
    )!;

    expect(second.messages[0].toolCalls.map((call) => call.toolUseId)).toEqual([
      "read_file-1",
      "late-call",
      "write_file-2",
    ]);
    expect(second.messages[0].toolResults.get("late-call")).toMatchObject({
      contentRaw: "already finished",
    });
  });

  it("does not retain a late result for an already-completed call", () => {
    const filePath = writeCodexSession([
      {
        timestamp: "2026-07-14T00:00:00.000Z",
        type: "session_meta",
        payload: { id: "codex-late-result-session" },
      },
      {
        timestamp: "2026-07-14T00:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "reused-call",
          arguments: '{"cmd":"first"}',
        },
      },
      {
        timestamp: "2026-07-14T00:00:02.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 1, output_tokens: 1 } },
        },
      },
    ]);
    const first = codex.scanner!.parseFile(filePath, 0)!;

    appendCodexSession(filePath, [
      {
        timestamp: "2026-07-14T00:00:03.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "reused-call",
          output: "late result",
        },
      },
      {
        timestamp: "2026-07-14T00:00:04.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "reused-call",
          arguments: '{"cmd":"second"}',
        },
      },
      {
        timestamp: "2026-07-14T00:00:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 1, output_tokens: 1 } },
        },
      },
    ]);
    const second = codex.scanner!.parseFile(
      filePath,
      first.newByteOffset,
      persistedParserState(first.parserState),
    )!;

    expect(second.messages[0].toolCalls[0].toolUseId).toBe("reused-call");
    expect(second.messages[0].toolResults.has("reused-call")).toBe(false);
  });

  it("carries web-search matching state across incremental reads", () => {
    const filePath = writeCodexSession([
      {
        timestamp: "2026-07-14T00:00:00.000Z",
        type: "session_meta",
        payload: { id: "codex-web-checkpoint-session" },
      },
      {
        timestamp: "2026-07-14T00:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "web_search_end",
          call_id: "web-call",
          query: "panopticon scanner",
          action: { type: "search", query: "panopticon scanner" },
        },
      },
    ]);
    const first = codex.scanner!.parseFile(filePath, 0)!;

    appendCodexSession(filePath, [
      {
        timestamp: "2026-07-14T00:00:02.000Z",
        type: "response_item",
        payload: { type: "web_search_call", status: "completed" },
      },
      {
        timestamp: "2026-07-14T00:00:03.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 2, output_tokens: 1 },
          },
        },
      },
    ]);
    const second = codex.scanner!.parseFile(
      filePath,
      first.newByteOffset,
      persistedParserState(first.parserState),
    )!;

    expect(second.messages[0].toolCalls[0]).toMatchObject({
      toolUseId: "web-call",
      toolName: "web_search",
    });
    expect(second.messages[0].toolCalls[0].inputJson).toContain(
      "panopticon scanner",
    );
  });

  it("captures persisted agent reasoning events as assistant thinking", () => {
    const filePath = writeCodexSession([
      {
        timestamp: "2026-05-24T15:45:59.000Z",
        type: "session_meta",
        payload: {
          id: "codex-reasoning-event-session",
          cwd: "/workspace/panopticon",
          timestamp: "2026-05-24T15:45:59.000Z",
        },
      },
      {
        timestamp: "2026-05-24T15:46:00.000Z",
        type: "event_msg",
        payload: {
          type: "agent_reasoning_raw_content",
          text: "Raw reasoning from the legacy event",
        },
      },
      {
        timestamp: "2026-05-24T15:46:01.000Z",
        type: "response_item",
        payload: {
          type: "reasoning",
          summary: [],
          content: null,
          encrypted_content: "opaque",
        },
      },
      {
        timestamp: "2026-05-24T15:46:02.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 10,
              output_tokens: 2,
              cached_input_tokens: 0,
              reasoning_output_tokens: 3,
            },
          },
        },
      },
    ]);

    const result = codex.scanner!.parseFile(filePath, 0)!;

    expect(result.messages[0]).toMatchObject({
      role: "assistant",
      hasThinking: true,
    });
    expect(result.messages[0].content).toBe(
      "[Thinking]\nRaw reasoning from the legacy event\n[/Thinking]",
    );
    const rawReasoning = result.events.find(
      (event) => event.eventType === "reasoning_raw_content",
    );
    expect(rawReasoning?.content).toBe("Raw reasoning from the legacy event");
  });

  it("prefers raw reasoning item content over reasoning summaries", () => {
    const filePath = writeCodexSession([
      {
        timestamp: "2026-05-24T15:45:59.000Z",
        type: "session_meta",
        payload: {
          id: "codex-raw-reasoning-session",
          cwd: "/workspace/panopticon",
          timestamp: "2026-05-24T15:45:59.000Z",
        },
      },
      {
        timestamp: "2026-05-24T15:46:00.000Z",
        type: "response_item",
        payload: {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "Summary reasoning" }],
          content: [
            {
              type: "reasoning_text",
              text: "Raw reasoning from the response item",
            },
          ],
          encrypted_content: null,
        },
      },
      {
        timestamp: "2026-05-24T15:46:01.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 10,
              output_tokens: 2,
              cached_input_tokens: 0,
              reasoning_output_tokens: 3,
            },
          },
        },
      },
    ]);

    const result = codex.scanner!.parseFile(filePath, 0)!;

    expect(result.messages[0].content).toBe(
      "[Thinking]\nRaw reasoning from the response item\n[/Thinking]",
    );
    expect(
      result.events.find((event) => event.eventType === "reasoning"),
    ).toMatchObject({
      content: "Raw reasoning from the response item",
      metadata: {
        content_count: 1,
        summary_count: 1,
      },
    });
  });

  it("captures skill usage when Codex opens a SKILL.md file", () => {
    const skillPath = path.join(
      os.homedir(),
      ".codex",
      "skills",
      "panopticon-review",
      "SKILL.md",
    );
    const filePath = writeCodexSession([
      {
        timestamp: "2026-05-24T15:45:59.000Z",
        type: "session_meta",
        payload: {
          id: "codex-skill-session",
          cwd: "/workspace/panopticon",
          timestamp: "2026-05-24T15:45:59.000Z",
        },
      },
      {
        timestamp: "2026-05-24T15:46:00.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "call-skill",
          arguments: JSON.stringify({ cmd: `sed -n '1,120p' ${skillPath}` }),
        },
      },
      {
        timestamp: "2026-05-24T15:46:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call-skill",
          output: "# PR Review\n",
        },
      },
      {
        timestamp: "2026-05-24T15:46:02.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 10,
              output_tokens: 2,
              cached_input_tokens: 0,
              reasoning_output_tokens: 0,
            },
          },
        },
      },
    ]);

    const result = codex.scanner!.parseFile(filePath, 0)!;

    expect(result.messages[0].toolCalls[0]).toMatchObject({
      toolName: "exec_command",
      skillName: "panopticon-review",
    });
  });

  it("handles common Codex skill path edge cases without overmatching", () => {
    const filePath = writeCodexSession([
      {
        timestamp: "2026-05-24T15:45:59.000Z",
        type: "session_meta",
        payload: {
          id: "codex-skill-edge-session",
          cwd: "/workspace/panopticon",
          timestamp: "2026-05-24T15:45:59.000Z",
        },
      },
      {
        timestamp: "2026-05-24T15:46:00.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "call-home",
          arguments: JSON.stringify({
            cmd: "cat $HOME/.codex/skills/review/SKILL.md",
          }),
        },
      },
      {
        timestamp: "2026-05-24T15:46:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "call-braced-home",
          arguments: JSON.stringify({
            cmd: "cat $" + "{HOME}/.codex/skills/plan/SKILL.md",
          }),
        },
      },
      {
        timestamp: "2026-05-24T15:46:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "call-system",
          arguments: JSON.stringify({
            cmd: "cat ~/.codex/skills/.system/SKILL.md",
          }),
        },
      },
      {
        timestamp: "2026-05-24T15:46:03.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "read_file",
          call_id: "call-read-file",
          arguments: JSON.stringify({
            path: "~/.codex/skills/not-a-command/SKILL.md",
          }),
        },
      },
      {
        timestamp: "2026-05-24T15:46:04.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "call-invalid-json",
          arguments: "not json",
        },
      },
      {
        timestamp: "2026-05-24T15:46:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 10,
              output_tokens: 2,
              cached_input_tokens: 0,
              reasoning_output_tokens: 0,
            },
          },
        },
      },
    ]);

    const result = codex.scanner!.parseFile(filePath, 0)!;

    expect(
      result.messages[0].toolCalls.map((toolCall) => toolCall.skillName),
    ).toEqual(["review", "plan", undefined, undefined, undefined]);
  });
});
