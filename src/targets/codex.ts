import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultToolCategory } from "../scanner/categories.js";
import { readNewLines } from "../scanner/reader.js";
import { registerTarget } from "./registry.js";
import type { ParsedToolCall, ParseResult, TargetAdapter } from "./types.js";

const CODEX_TOOL_CATEGORIES: Record<string, string> = {
  shell_command: "Bash",
  shell: "Bash",
  exec_command: "Bash",
  write_stdin: "Bash",
  run_command: "Bash",
  read_file: "Read",
  write_file: "Write",
  create_file: "Write",
  edit_file: "Edit",
  apply_patch: "Edit",
  list_dir: "Glob",
  grep_search: "Grep",
  finder: "Grep",
  spawn_agent: "Task",
  web_search: "Web",
};

function codexToolCategory(toolName: string): string {
  return CODEX_TOOL_CATEGORIES[toolName] ?? defaultToolCategory(toolName);
}

function extractCodexSkillName(
  toolName: string,
  inputJson: string | undefined,
): string | undefined {
  if (toolName !== "exec_command" || !inputJson) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(inputJson);
  } catch {
    return undefined;
  }
  const command =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? ((parsed as Record<string, unknown>).cmd ??
        (parsed as Record<string, unknown>).command)
      : undefined;
  const commandText = Array.isArray(command)
    ? command
        .filter((part): part is string => typeof part === "string")
        .join(" ")
    : typeof command === "string"
      ? command
      : undefined;
  if (!commandText) return undefined;

  const normalizedCommandText = commandText.replaceAll("\\", "/");
  const normalizedSkillsDir = CODEX_SKILLS_DIR.replaceAll("\\", "/");
  const escapedSkillsDir = normalizedSkillsDir.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&",
  );
  const patterns = [
    new RegExp(`${escapedSkillsDir}/([^/]+)/SKILL\\.md`),
    /(?:^|\s|['"])(?:~|\$HOME|\$\{HOME\})\/\.codex\/skills\/([^/]+)\/SKILL\.md/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(normalizedCommandText);
    if (match?.[1] && match[1] !== ".system") return match[1];
  }
  return undefined;
}

const CODEX_SYSTEM_PREFIXES = [
  "# AGENTS.md",
  "<environment_context>",
  "<INSTRUCTIONS>",
  "<subagent_notification>",
];

function isCodexSystemMessage(content: string): boolean {
  return CODEX_SYSTEM_PREFIXES.some((p) => content.startsWith(p));
}

const CODEX_DIR =
  process.env.PANOPTICON_CODEX_DIR ?? path.join(os.homedir(), ".codex");
const CODEX_HOOKS_JSON = path.join(CODEX_DIR, "hooks.json");
const CODEX_SKILLS_DIR = path.join(CODEX_DIR, "skills");

interface CodexToolResult {
  contentLength: number;
  contentRaw: string;
  timestampMs?: number;
}

interface CodexPendingWebSearch {
  callId?: string;
  query?: string;
  action?: Record<string, unknown>;
}

/** JSON-only checkpoint carried between incremental reads of one JSONL file. */
interface CodexIncrementalStateV1 {
  schemaVersion: 1;
  meta?: NonNullable<ParseResult["meta"]>;
  currentModel?: string;
  firstPrompt?: string;
  nextTurnIndex: number;
  nextMessageOrdinal: number;
  nextEventIndex: number;
  pendingToolCalls: ParsedToolCall[];
  pendingAssistantContent: string;
  pendingAssistantHasThinking: boolean;
  pendingAssistantThinkingContent: string[];
  toolResultsByCallId: Record<string, CodexToolResult>;
  toolNamesByCallId: Record<string, string>;
  recentCompletedToolCallIds: string[];
  pendingWebSearches: CodexPendingWebSearch[];
  nextSyntheticToolCallIndex: number;
}

const MAX_UNMATCHED_TOOL_RESULTS = 128;
const MAX_UNMATCHED_TOOL_RESULT_CHARACTERS = 4 * 1024 * 1024;
const MAX_RETAINED_TOOL_RESULTS = 8192;
const MAX_RETAINED_TOOL_RESULT_CHARACTERS = 8 * 1024 * 1024;
const MAX_RECENT_COMPLETED_TOOL_CALLS = 256;
const MAX_RETAINED_TOOL_NAMES = 8192;
const MAX_RETAINED_TOOL_NAME_CHARACTERS = 1024 * 1024;
const MAX_PENDING_TOOL_CALLS = 8192;
const MAX_PENDING_TOOL_CALL_CHARACTERS = 4 * 1024 * 1024;
const MAX_PENDING_WEB_SEARCHES = 256;
const MAX_PENDING_WEB_SEARCH_CHARACTERS = 1024 * 1024;
const MAX_PENDING_ASSISTANT_CHARACTERS = 4 * 1024 * 1024;
const MAX_PENDING_THINKING_ITEMS = 1024;
const MAX_PENDING_THINKING_CHARACTERS = 1024 * 1024;

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalNumber(value: unknown): boolean {
  return value === undefined || typeof value === "number";
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isCodexToolResult(value: unknown): value is CodexToolResult {
  const result = asRecord(value);
  return (
    result !== undefined &&
    typeof result.contentLength === "number" &&
    typeof result.contentRaw === "string" &&
    isOptionalNumber(result.timestampMs)
  );
}

function isParsedToolCall(value: unknown): value is ParsedToolCall {
  const call = asRecord(value);
  return (
    call !== undefined &&
    typeof call.toolUseId === "string" &&
    typeof call.toolName === "string" &&
    typeof call.category === "string" &&
    isOptionalString(call.inputJson) &&
    isOptionalString(call.skillName) &&
    isOptionalString(call.subagentSessionId) &&
    isOptionalNumber(call.timestampMs)
  );
}

function isCodexSessionMeta(value: unknown): boolean {
  if (value === undefined) return true;
  const meta = asRecord(value);
  return (
    meta !== undefined &&
    typeof meta.sessionId === "string" &&
    isOptionalString(meta.parentSessionId) &&
    isOptionalString(meta.relationshipType) &&
    isOptionalString(meta.model) &&
    isOptionalString(meta.cwd) &&
    isOptionalString(meta.cliVersion) &&
    isOptionalNumber(meta.startedAtMs) &&
    isOptionalString(meta.firstPrompt)
  );
}

function isStringRecord(value: unknown): value is Record<string, string> {
  const record = asRecord(value);
  return (
    record !== undefined &&
    Object.values(record).every((entry) => typeof entry === "string")
  );
}

function isToolResultRecord(
  value: unknown,
): value is Record<string, CodexToolResult> {
  const record = asRecord(value);
  return record !== undefined && Object.values(record).every(isCodexToolResult);
}

function isPendingWebSearch(value: unknown): value is CodexPendingWebSearch {
  const search = asRecord(value);
  return (
    search !== undefined &&
    isOptionalString(search.callId) &&
    isOptionalString(search.query) &&
    (search.action === undefined || asRecord(search.action) !== undefined)
  );
}

function isCodexIncrementalState(
  value: unknown,
): value is CodexIncrementalStateV1 {
  const state = asRecord(value);
  return (
    state !== undefined &&
    state.schemaVersion === 1 &&
    isCodexSessionMeta(state.meta) &&
    isOptionalString(state.currentModel) &&
    isOptionalString(state.firstPrompt) &&
    isNonNegativeInteger(state.nextTurnIndex) &&
    isNonNegativeInteger(state.nextMessageOrdinal) &&
    isNonNegativeInteger(state.nextEventIndex) &&
    Array.isArray(state.pendingToolCalls) &&
    state.pendingToolCalls.every(isParsedToolCall) &&
    typeof state.pendingAssistantContent === "string" &&
    typeof state.pendingAssistantHasThinking === "boolean" &&
    Array.isArray(state.pendingAssistantThinkingContent) &&
    state.pendingAssistantThinkingContent.every(
      (entry) => typeof entry === "string",
    ) &&
    isToolResultRecord(state.toolResultsByCallId) &&
    isStringRecord(state.toolNamesByCallId) &&
    Array.isArray(state.recentCompletedToolCallIds) &&
    state.recentCompletedToolCallIds.every(
      (entry) => typeof entry === "string",
    ) &&
    Array.isArray(state.pendingWebSearches) &&
    state.pendingWebSearches.every(isPendingWebSearch) &&
    isNonNegativeInteger(state.nextSyntheticToolCallIndex)
  );
}

function createCodexIncrementalState(): CodexIncrementalStateV1 {
  return {
    schemaVersion: 1,
    nextTurnIndex: 0,
    nextMessageOrdinal: 0,
    nextEventIndex: 0,
    pendingToolCalls: [],
    pendingAssistantContent: "",
    pendingAssistantHasThinking: false,
    pendingAssistantThinkingContent: [],
    toolResultsByCallId: {},
    toolNamesByCallId: {},
    recentCompletedToolCallIds: [],
    pendingWebSearches: [],
    nextSyntheticToolCallIndex: 0,
  };
}

function cloneCodexIncrementalState(
  state: CodexIncrementalStateV1,
): CodexIncrementalStateV1 {
  return {
    ...state,
    meta: state.meta ? { ...state.meta } : undefined,
    pendingToolCalls: state.pendingToolCalls.map((call) => ({ ...call })),
    pendingAssistantThinkingContent: [...state.pendingAssistantThinkingContent],
    toolResultsByCallId: Object.fromEntries(
      Object.entries(state.toolResultsByCallId).map(([callId, result]) => [
        callId,
        { ...result },
      ]),
    ),
    toolNamesByCallId: { ...state.toolNamesByCallId },
    recentCompletedToolCallIds: [...state.recentCompletedToolCallIds],
    pendingWebSearches: state.pendingWebSearches.map((search) => ({
      ...search,
      action: search.action ? { ...search.action } : undefined,
    })),
  };
}

function trimCodexIncrementalState(state: CodexIncrementalStateV1): void {
  if (state.pendingAssistantContent.length > MAX_PENDING_ASSISTANT_CHARACTERS) {
    state.pendingAssistantContent = state.pendingAssistantContent.slice(
      -MAX_PENDING_ASSISTANT_CHARACTERS,
    );
  }

  let thinkingCharacters = state.pendingAssistantThinkingContent.reduce(
    (total, content) => total + content.length,
    0,
  );
  while (
    state.pendingAssistantThinkingContent.length > MAX_PENDING_THINKING_ITEMS ||
    thinkingCharacters > MAX_PENDING_THINKING_CHARACTERS
  ) {
    const expired = state.pendingAssistantThinkingContent.shift();
    if (expired === undefined) break;
    thinkingCharacters -= expired.length;
  }

  let pendingToolCharacters = state.pendingToolCalls.reduce(
    (total, call) =>
      total +
      call.toolUseId.length +
      call.toolName.length +
      (call.inputJson?.length ?? 0),
    0,
  );
  while (
    state.pendingToolCalls.length > MAX_PENDING_TOOL_CALLS ||
    pendingToolCharacters > MAX_PENDING_TOOL_CALL_CHARACTERS
  ) {
    const expired = state.pendingToolCalls.shift();
    if (!expired) break;
    pendingToolCharacters -=
      expired.toolUseId.length +
      expired.toolName.length +
      (expired.inputJson?.length ?? 0);
    delete state.toolResultsByCallId[expired.toolUseId];
  }

  let pendingSearchCharacters = state.pendingWebSearches.reduce(
    (total, search) => total + (stringifyValue(search)?.length ?? 0),
    0,
  );
  while (
    state.pendingWebSearches.length > MAX_PENDING_WEB_SEARCHES ||
    pendingSearchCharacters > MAX_PENDING_WEB_SEARCH_CHARACTERS
  ) {
    const expired = state.pendingWebSearches.shift();
    if (!expired) break;
    pendingSearchCharacters -= stringifyValue(expired)?.length ?? 0;
  }

  const pendingCallIds = new Set(
    state.pendingToolCalls.map((call) => call.toolUseId),
  );
  const retainedNameIds = Object.keys(state.toolNamesByCallId);
  let retainedNameCharacters = retainedNameIds.reduce(
    (total, callId) =>
      total + callId.length + state.toolNamesByCallId[callId].length,
    0,
  );
  while (
    retainedNameIds.length > MAX_RETAINED_TOOL_NAMES ||
    retainedNameCharacters > MAX_RETAINED_TOOL_NAME_CHARACTERS
  ) {
    const expiredIndex = retainedNameIds.findIndex(
      (callId) => !pendingCallIds.has(callId),
    );
    if (expiredIndex < 0) break;
    const [expiredCallId] = retainedNameIds.splice(expiredIndex, 1);
    if (expiredCallId === undefined) break;
    retainedNameCharacters -=
      expiredCallId.length + state.toolNamesByCallId[expiredCallId].length;
    delete state.toolNamesByCallId[expiredCallId];
  }

  const unmatchedResultIds = Object.keys(state.toolResultsByCallId).filter(
    (callId) => !Object.hasOwn(state.toolNamesByCallId, callId),
  );
  let unmatchedResultCharacters = unmatchedResultIds.reduce(
    (total, callId) => total + state.toolResultsByCallId[callId].contentLength,
    0,
  );
  while (
    unmatchedResultIds.length > MAX_UNMATCHED_TOOL_RESULTS ||
    unmatchedResultCharacters > MAX_UNMATCHED_TOOL_RESULT_CHARACTERS
  ) {
    const expiredCallId = unmatchedResultIds.shift();
    if (expiredCallId === undefined) break;
    unmatchedResultCharacters -=
      state.toolResultsByCallId[expiredCallId].contentLength;
    delete state.toolResultsByCallId[expiredCallId];
  }

  const retainedResultIds = Object.keys(state.toolResultsByCallId);
  let retainedResultCharacters = retainedResultIds.reduce(
    (total, callId) => total + state.toolResultsByCallId[callId].contentLength,
    0,
  );
  while (
    retainedResultIds.length > MAX_RETAINED_TOOL_RESULTS ||
    retainedResultCharacters > MAX_RETAINED_TOOL_RESULT_CHARACTERS
  ) {
    const expiredCallId = retainedResultIds.shift();
    if (expiredCallId === undefined) break;
    retainedResultCharacters -=
      state.toolResultsByCallId[expiredCallId].contentLength;
    delete state.toolResultsByCallId[expiredCallId];
  }

  state.recentCompletedToolCallIds = state.recentCompletedToolCallIds.slice(
    -MAX_RECENT_COMPLETED_TOOL_CALLS,
  );
}

// PascalCase event names matching the Codex hooks engine schema
const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "Stop",
];
const HOOK_EVENT_KEY_LABELS: Record<string, string> = {
  SessionStart: "session_start",
  UserPromptSubmit: "user_prompt_submit",
  PreToolUse: "pre_tool_use",
  PermissionRequest: "permission_request",
  PostToolUse: "post_tool_use",
  Stop: "stop",
};
const HOOK_TIMEOUT_SEC = 10;

function readHooksJson(): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(CODEX_HOOKS_JSON, "utf-8"));
  } catch {
    return {};
  }
}

function writeHooksJson(data: Record<string, unknown>): void {
  fs.mkdirSync(CODEX_DIR, { recursive: true });
  fs.writeFileSync(CODEX_HOOKS_JSON, `${JSON.stringify(data, null, 2)}\n`);
}

function codexSourcePath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    try {
      return path.join(
        fs.realpathSync(path.dirname(filePath)),
        path.basename(filePath),
      );
    } catch {
      return filePath;
    }
  }
}

function quoteCommandArg(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`;
}

function writeWindowsHookLauncher(pluginRoot: string): string {
  const launcherPath = path.join(
    pluginRoot,
    "bin",
    "panopticon-codex-hook.cmd",
  );
  fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
  fs.writeFileSync(
    launcherPath,
    [
      "@echo off",
      "setlocal",
      'node "%~dp0hook-handler" %*',
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n"),
  );
  return launcherPath;
}

function codexHookCommand(
  pluginRoot: string,
  port: number,
  proxy: boolean | undefined,
): string {
  const hookBin = path.join(pluginRoot, "bin", "hook-handler");
  if (process.platform !== "win32") {
    return `node ${quoteCommandArg(hookBin)} codex ${port}${
      proxy ? " --proxy" : ""
    }`;
  }

  const launcherPath = writeWindowsHookLauncher(pluginRoot);
  return `cmd.exe /d /s /c ""${launcherPath}" codex ${port}${
    proxy ? " --proxy" : ""
  }"`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function hasCodexSubagentSource(payload: Record<string, unknown>): boolean {
  const source = asRecord(payload.source);
  return source?.subagent != null;
}

function codexHookStateKey(
  sourcePath: string,
  event: string,
  groupIndex: number,
  handlerIndex: number,
): string {
  return `${sourcePath}:${
    HOOK_EVENT_KEY_LABELS[event] ?? event
  }:${groupIndex}:${handlerIndex}`;
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalJsonValue);
  }
  const record = asRecord(value);
  if (!record) return value;

  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const child = record[key];
    if (child !== undefined) {
      sorted[key] = canonicalJsonValue(child);
    }
  }
  return sorted;
}

function codexVersionForToml(value: unknown): string {
  const serialized = JSON.stringify(canonicalJsonValue(value));
  return `sha256:${createHash("sha256").update(serialized).digest("hex")}`;
}

function codexCommandHookHash(event: string, command: string): string {
  return codexVersionForToml({
    event_name: HOOK_EVENT_KEY_LABELS[event] ?? event,
    hooks: [
      {
        async: false,
        command,
        timeout: HOOK_TIMEOUT_SEC,
        type: "command",
      },
    ],
  });
}

function panopticonHookHandlerIndexes(
  group: Record<string, unknown>,
): number[] {
  const hooks = Array.isArray(group.hooks) ? group.hooks : [];
  const indexes: number[] = [];
  hooks.forEach((entry, index) => {
    const command = asRecord(entry)?.command;
    if (typeof command === "string" && command.includes("panopticon")) {
      indexes.push(index);
    }
  });
  return indexes;
}

function removePanopticonHookGroups(
  hooks: Record<string, unknown>,
  sourcePath: string,
): string[] {
  const removedStateKeys: string[] = [];

  for (const event of HOOK_EVENTS) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;

    const kept: unknown[] = [];
    groups.forEach((group, groupIndex) => {
      const groupRecord = asRecord(group);
      if (!groupRecord) {
        kept.push(group);
        return;
      }

      const handlerIndexes = panopticonHookHandlerIndexes(groupRecord);
      if (handlerIndexes.length === 0) {
        kept.push(groupRecord);
        return;
      }

      for (const handlerIndex of handlerIndexes) {
        removedStateKeys.push(
          codexHookStateKey(sourcePath, event, groupIndex, handlerIndex),
        );
      }
    });

    if (kept.length > 0) {
      hooks[event] = kept;
    } else {
      delete hooks[event];
    }
  }

  return removedStateKeys;
}

function removeHookStateEntries(
  config: Record<string, unknown>,
  keys: string[],
): void {
  if (keys.length === 0) return;

  const hooks = asRecord(config.hooks);
  const state = asRecord(hooks?.state);
  if (!hooks || !state) return;

  for (const key of keys) {
    delete state[key];
  }

  if (Object.keys(state).length === 0) {
    delete hooks.state;
  }
  if (Object.keys(hooks).length === 0) {
    delete config.hooks;
  }
}

function addHookTrustEntries(
  config: Record<string, unknown>,
  entries: Array<{ key: string; trustedHash: string }>,
): void {
  if (entries.length === 0) return;

  const hooks = asRecord(config.hooks) ?? {};
  const state = asRecord(hooks.state) ?? {};
  for (const { key, trustedHash } of entries) {
    state[key] = {
      ...(asRecord(state[key]) ?? {}),
      trusted_hash: trustedHash,
    };
  }
  hooks.state = state;
  config.hooks = hooks;
}

function stringifyValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function extractTextParts(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value] : [];
  if (!Array.isArray(value)) return [];

  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (item.trim()) parts.push(item);
      continue;
    }
    const record = asRecord(item);
    if (!record) continue;
    if (typeof record.text === "string" && record.text.length > 0) {
      parts.push(record.text);
    }
    parts.push(...extractTextParts(record.content));
  }
  return parts;
}

function joinTextParts(parts: string[]): string | undefined {
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function extractResponseItemText(
  payload: Record<string, unknown> | undefined,
): string | undefined {
  if (!payload) return undefined;

  const parts: string[] = [];
  if (typeof payload.text === "string" && payload.text.length > 0) {
    parts.push(payload.text);
  }
  if (
    typeof payload.output_text === "string" &&
    payload.output_text.length > 0
  ) {
    parts.push(payload.output_text);
  }
  parts.push(...extractTextParts(payload.content));
  return joinTextParts(parts);
}

function extractReasoningDetails(
  payload: Record<string, unknown> | undefined,
): {
  content: string | undefined;
  hasEncryptedContent: boolean;
  summaryCount: number;
  contentCount: number;
} {
  if (!payload) {
    return {
      content: undefined,
      hasEncryptedContent: false,
      summaryCount: 0,
      contentCount: 0,
    };
  }

  const summaryParts = extractTextParts(payload.summary);
  const contentParts = extractTextParts(payload.content);
  const visibleContent = joinTextParts(
    contentParts.length > 0 ? contentParts : summaryParts,
  );

  return {
    content: visibleContent,
    hasEncryptedContent:
      typeof payload.encrypted_content === "string" &&
      payload.encrypted_content.trim().length > 0,
    summaryCount: summaryParts.length,
    contentCount: contentParts.length,
  };
}

function appendThinkingBlock(content: string): string {
  return `[Thinking]\n${content}\n[/Thinking]`;
}

function appendDelimitedContent(existing: string, content: string): string {
  return existing ? `${existing}\n${content}` : content;
}

function extractToolOutput(
  payload: Record<string, unknown> | undefined,
): string | undefined {
  if (!payload) return undefined;
  if (typeof payload.output === "string") return payload.output;
  if (typeof payload.result === "string") return payload.result;
  if (payload.output !== undefined) return stringifyValue(payload.output);
  if (payload.result !== undefined) return stringifyValue(payload.result);
  return undefined;
}

function extractMcpResultText(result: unknown): string | undefined {
  const ok = asRecord(asRecord(result)?.Ok);
  const text = joinTextParts(extractTextParts(ok?.content));
  return text ?? stringifyValue(result);
}

function durationToMs(value: unknown): number | undefined {
  const record = asRecord(value);
  const secs = typeof record?.secs === "number" ? record.secs : undefined;
  const nanos = typeof record?.nanos === "number" ? record.nanos : undefined;
  if (secs === undefined && nanos === undefined) return undefined;
  return (secs ?? 0) * 1000 + (nanos ?? 0) / 1_000_000;
}

function takePendingWebSearch(
  queue: Array<{
    callId?: string;
    query?: string;
    action?: Record<string, unknown>;
  }>,
  responseAction: Record<string, unknown> | undefined,
):
  | { callId?: string; query?: string; action?: Record<string, unknown> }
  | undefined {
  if (queue.length === 0) return undefined;

  const query =
    typeof responseAction?.query === "string"
      ? responseAction.query
      : undefined;
  const idx = queue.findIndex((entry) => {
    if (!query) return true;
    return entry.query === query;
  });
  const matchIdx = idx >= 0 ? idx : 0;
  const [match] = queue.splice(matchIdx, 1);
  return match;
}

const codex: TargetAdapter = {
  id: "codex",

  config: {
    dir: CODEX_DIR,
    configPath: path.join(CODEX_DIR, "config.toml"),
    configFormat: "toml",
  },

  hooks: {
    events: HOOK_EVENTS,
    applyInstallConfig(existing, opts) {
      const codexConfig = { ...existing };

      // Enable the current hooks feature flag and remove the deprecated alias.
      codexConfig.features = asRecord(codexConfig.features) ?? {};
      delete (codexConfig.features as Record<string, unknown>).codex_hooks;
      (codexConfig.features as Record<string, unknown>).hooks = true;

      const staleStateKeys: string[] = [];
      const configSourcePath = codexSourcePath(codex.config.configPath);
      const tomlHooks = asRecord(codexConfig.hooks);
      if (tomlHooks) {
        staleStateKeys.push(
          ...removePanopticonHookGroups(tomlHooks, configSourcePath),
        );
      }

      // Write hooks.json (the format the new hooks engine expects)
      fs.mkdirSync(CODEX_DIR, { recursive: true });
      const hooksSourcePath = codexSourcePath(CODEX_HOOKS_JSON);
      const hooksFile = readHooksJson();
      const hooks = asRecord(hooksFile.hooks) ?? {};
      staleStateKeys.push(
        ...removePanopticonHookGroups(hooks, hooksSourcePath),
      );
      const command = codexHookCommand(opts.pluginRoot, opts.port, opts.proxy);
      const trustEntries: Array<{ key: string; trustedHash: string }> = [];
      for (const event of HOOK_EVENTS) {
        const groups = Array.isArray(hooks[event])
          ? (hooks[event] as Array<Record<string, unknown>>)
          : [];
        hooks[event] = groups;
        const groupIndex = groups.length;
        // Add panopticon hook group
        (hooks[event] as unknown[]).push({
          hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SEC }],
        });
        trustEntries.push({
          key: codexHookStateKey(hooksSourcePath, event, groupIndex, 0),
          trustedHash: codexCommandHookHash(event, command),
        });
      }
      hooksFile.hooks = hooks;
      writeHooksJson(hooksFile);
      removeHookStateEntries(codexConfig, staleStateKeys);
      addHookTrustEntries(codexConfig, trustEntries);

      // Configure API proxy (opt-in via --proxy)
      if (opts.proxy) {
        codexConfig.openai_base_url = `http://localhost:${opts.port}/proxy/codex`;
      } else {
        delete codexConfig.openai_base_url;
      }

      // Configure OTel telemetry
      delete codexConfig.telemetry; // Remove legacy format
      const endpoint = `http://localhost:${opts.port}`;
      const exporterConfig = { endpoint, protocol: "binary" };
      codexConfig.otel = {
        ...((codexConfig.otel as Record<string, unknown>) ?? {}),
        log_user_prompt: true,
        exporter: { "otlp-http": exporterConfig },
        trace_exporter: { "otlp-http": exporterConfig },
        metrics_exporter: { "otlp-http": exporterConfig },
      };

      // Register MCP server, unless another front-end such as FML owns MCP.
      const mcpServers =
        asRecord(codexConfig.mcp_servers) ?? ({} as Record<string, unknown>);
      if (opts.registerMcp === false) {
        delete mcpServers.panopticon;
        if (Object.keys(mcpServers).length === 0) {
          delete codexConfig.mcp_servers;
        } else {
          codexConfig.mcp_servers = mcpServers;
        }
      } else {
        const mcpBin = path.join(opts.pluginRoot, "bin", "mcp-server");
        const existingPanopticonServer = asRecord(mcpServers.panopticon) ?? {};
        mcpServers.panopticon = {
          ...existingPanopticonServer,
          command: "node",
          args: [mcpBin],
        };
        codexConfig.mcp_servers = mcpServers;
      }

      return codexConfig;
    },
    removeInstallConfig(existing) {
      const cfg = { ...existing };

      // Remove feature flags
      const features = asRecord(cfg.features);
      if (features) {
        delete features.codex_hooks;
        if (Object.keys(features).length === 0) delete cfg.features;
      }
      delete cfg.suppress_unstable_features_warning;

      const staleStateKeys: string[] = [];
      const configSourcePath = codexSourcePath(codex.config.configPath);
      const tomlHooks = asRecord(cfg.hooks);
      if (tomlHooks) {
        staleStateKeys.push(
          ...removePanopticonHookGroups(tomlHooks, configSourcePath),
        );
      }

      // Remove panopticon hooks from hooks.json
      const hooksSourcePath = codexSourcePath(CODEX_HOOKS_JSON);
      const hooksFile = readHooksJson();
      const hooks = asRecord(hooksFile.hooks);
      if (hooks) {
        staleStateKeys.push(
          ...removePanopticonHookGroups(hooks, hooksSourcePath),
        );
        if (Object.keys(hooks).length === 0) {
          // Remove hooks.json entirely if empty
          try {
            fs.unlinkSync(CODEX_HOOKS_JSON);
          } catch {}
        } else {
          hooksFile.hooks = hooks;
          writeHooksJson(hooksFile);
        }
      }
      removeHookStateEntries(cfg, staleStateKeys);

      // Remove proxy URL if it points to panopticon
      if (
        typeof cfg.openai_base_url === "string" &&
        cfg.openai_base_url.includes("panopticon")
      ) {
        delete cfg.openai_base_url;
      }

      // Remove OTel config
      delete cfg.telemetry; // Legacy format
      const otel = cfg.otel as Record<string, unknown> | undefined;
      if (otel) {
        delete otel.log_user_prompt;
        delete otel.exporter;
        delete otel.trace_exporter;
        delete otel.metrics_exporter;
        if (Object.keys(otel).length === 0) delete cfg.otel;
      }

      // Remove MCP server
      const servers = cfg.mcp_servers as Record<string, unknown> | undefined;
      if (servers) {
        delete servers.panopticon;
        if (Object.keys(servers).length === 0) delete cfg.mcp_servers;
      }

      return cfg;
    },
  },

  shellEnv: {
    // Codex CLI reads its config from TOML, no shell env vars needed
    envVars() {
      return [];
    },
  },

  skills: {
    installDirs() {
      return [CODEX_SKILLS_DIR];
    },
  },

  events: {
    // Codex uses snake_case but the hook handler already accepts both cases;
    // no mapping needed since ingest.ts normalizes at storage time
    eventMap: {},
    formatPermissionResponse(eventName, { allow, reason }) {
      if (eventName === "PermissionRequest") {
        return {
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: allow
              ? { behavior: "allow" }
              : { behavior: "deny", message: reason },
          },
        };
      }

      // Codex PreToolUse hooks can block, but approval must go through the
      // separate PermissionRequest hook.
      if (allow) {
        return {};
      }

      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      };
    },
  },

  detect: {
    displayName: "Codex CLI",
    isInstalled: () => fs.existsSync(CODEX_DIR),
    isConfigured() {
      try {
        const content = fs.readFileSync(CODEX_HOOKS_JSON, "utf-8");
        return content.includes("panopticon");
      } catch {
        return false;
      }
    },
  },

  otel: {
    serviceName: "codex_cli_rs",
    metrics: {
      metricNames: ["codex.turn.token_usage"],
      aggregation: "SUM",
      tokenTypeAttrs: ["$.token_type"],
      modelAttrs: ["$.model"],
      tokenTypeMap: {
        cached_input: "cacheRead",
        reasoning_output: "output",
      },
      excludeTokenTypes: ["total"],
    },
    logFields: {
      eventTypeExprs: ["body", `json_extract(attributes, '$."event.name"')`],
      timestampMsExprs: [
        "CAST(timestamp_ns / 1000000 AS INTEGER)",
        `CAST(strftime('%s', json_extract(attributes, '$."event.timestamp"')) AS INTEGER) * 1000`,
      ],
    },
  },

  ident: {
    modelPatterns: [/^(gpt-|o[1-9]|chatgpt-)/],
  },

  proxy: {
    upstreamHost(headers) {
      // Codex auto-detect: ChatGPT OAuth (JWT) vs API key route to different upstreams
      const auth = headers.authorization ?? "";
      return auth.startsWith("Bearer eyJ") ? "chatgpt.com" : "api.openai.com";
    },
    rewritePath(requestPath, headers) {
      const auth = headers.authorization ?? "";
      const isChatGptOAuth = auth.startsWith("Bearer eyJ");
      return isChatGptOAuth
        ? `/backend-api/codex${requestPath}`
        : `/v1${requestPath}`;
    },
    accumulatorType: "openai",
  },

  scanner: {
    normalizeToolCategory: codexToolCategory,
    validateParserState: isCodexIncrementalState,
    discover() {
      const sessionsDir = path.join(CODEX_DIR, "sessions");
      const files: { filePath: string }[] = [];
      const safeReaddir = (d: string) => {
        try {
          return fs.readdirSync(d);
        } catch {
          return [];
        }
      };
      for (const year of safeReaddir(sessionsDir)) {
        for (const month of safeReaddir(path.join(sessionsDir, year))) {
          for (const day of safeReaddir(path.join(sessionsDir, year, month))) {
            const dayDir = path.join(sessionsDir, year, month, day);
            for (const entry of safeReaddir(dayDir)) {
              if (entry.endsWith(".jsonl"))
                files.push({ filePath: path.join(dayDir, entry) });
            }
          }
        }
      }
      return files;
    },

    parseFile(
      filePath: string,
      fromByteOffset: number,
      parserState?: unknown,
    ): ParseResult | null {
      const { lines, newByteOffset } = readNewLines(filePath, fromByteOffset);
      if (lines.length === 0) return null;

      const checkpoint =
        fromByteOffset > 0 && isCodexIncrementalState(parserState)
          ? cloneCodexIncrementalState(parserState)
          : createCodexIncrementalState();

      let meta: ParseResult["meta"] = checkpoint.meta;
      const turns: ParseResult["turns"] = [];
      const events: ParseResult["events"] = [];
      const messages: ParseResult["messages"] = [];
      let turnIndex = checkpoint.nextTurnIndex;
      let ordinal = checkpoint.nextMessageOrdinal;
      let nextEventIndex = checkpoint.nextEventIndex;
      let currentModel = checkpoint.currentModel;
      let firstPrompt = checkpoint.firstPrompt;

      // Collect tool calls and results keyed by call_id to match them up
      let pendingToolCalls = checkpoint.pendingToolCalls;
      let pendingAssistantContent = checkpoint.pendingAssistantContent;
      let pendingAssistantHasThinking = checkpoint.pendingAssistantHasThinking;
      let pendingAssistantThinkingContent = new Set(
        checkpoint.pendingAssistantThinkingContent,
      );
      const toolResultsByCallId = new Map<string, CodexToolResult>(
        Object.entries(checkpoint.toolResultsByCallId),
      );
      const toolNamesByCallId = new Map(
        Object.entries(checkpoint.toolNamesByCallId),
      );
      const pendingWebSearchEnds = checkpoint.pendingWebSearches;
      let syntheticToolCallIndex = checkpoint.nextSyntheticToolCallIndex;
      let recentCompletedToolCallIds = checkpoint.recentCompletedToolCallIds;
      const storeToolResult = (
        callId: string,
        result: CodexToolResult,
        overwrite: boolean,
      ): void => {
        const pending = pendingToolCalls.some(
          (toolCall) => toolCall.toolUseId === callId,
        );
        const completed = recentCompletedToolCallIds.includes(callId);
        const known = toolNamesByCallId.has(callId);
        if (!pending && (completed || known)) return;
        if (!overwrite && toolResultsByCallId.has(callId)) return;
        toolResultsByCallId.set(callId, result);
      };

      for (const line of lines) {
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }

        const type = obj.type as string;
        const timestamp = obj.timestamp as string | undefined;
        const tsMs = timestamp ? new Date(timestamp).getTime() : Date.now();
        const payload = asRecord(obj.payload);

        if (type === "session_meta" && payload) {
          const parentThreadId =
            typeof payload.parent_thread_id === "string" &&
            payload.parent_thread_id.length > 0
              ? payload.parent_thread_id
              : undefined;
          const threadSource =
            typeof payload.thread_source === "string"
              ? payload.thread_source
              : undefined;
          const relationshipType =
            threadSource === "subagent" || hasCodexSubagentSource(payload)
              ? "subagent"
              : undefined;
          meta = {
            sessionId: payload.id as string,
            parentSessionId: parentThreadId,
            relationshipType,
            cwd: payload.cwd as string | undefined,
            cliVersion: payload.cli_version as string | undefined,
            startedAtMs: payload.timestamp
              ? new Date(payload.timestamp as string).getTime()
              : tsMs,
          };
        }

        if (type === "turn_context" && payload) {
          currentModel = payload.model as string | undefined;
          if (meta && currentModel && !meta.model) meta.model = currentModel;
        }

        const sid = meta?.sessionId ?? "";

        if (type === "compacted" && payload) {
          const message =
            typeof payload.message === "string" ? payload.message : undefined;
          const replacementHistory = Array.isArray(payload.replacement_history)
            ? payload.replacement_history
            : [];
          events.push({
            sessionId: sid,
            eventType: "compacted",
            timestampMs: tsMs,
            content: message,
            metadata: {
              replacement_history_length: replacementHistory.length,
            },
          });
        }

        if (type === "event_msg" && payload) {
          const eventType = payload.type as string;

          if (eventType === "user_message") {
            const message = payload.message as string | undefined;
            if (!firstPrompt && message) firstPrompt = message.slice(0, 200);
            turns.push({
              sessionId: sid,
              turnIndex: turnIndex++,
              timestampMs: tsMs,
              model: currentModel,
              role: "user",
              contentPreview: message?.slice(0, 200),
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
              reasoningTokens: 0,
            });

            if (message && !isCodexSystemMessage(message)) {
              messages.push({
                sessionId: sid,
                ordinal: ordinal++,
                role: "user",
                content: message,
                timestampMs: tsMs,
                hasThinking: false,
                hasToolUse: false,
                isSystem: false,
                contentLength: message.length,
                hasContextTokens: false,
                hasOutputTokens: false,
                toolCalls: [],
                toolResults: new Map(),
              });
            }
          }

          if (eventType === "token_count") {
            const info = payload.info as Record<string, unknown> | null;
            if (!info) continue;
            const lastUsage = info.last_token_usage as
              | Record<string, unknown>
              | undefined;
            if (!lastUsage) continue;

            const inputTokens = (lastUsage.input_tokens as number) ?? 0;
            const outTokens = (lastUsage.output_tokens as number) ?? 0;
            const cacheRead = (lastUsage.cached_input_tokens as number) ?? 0;
            const reasoning =
              (lastUsage.reasoning_output_tokens as number) ?? 0;
            const ctxTokens = inputTokens + cacheRead;
            const hasCtx = inputTokens > 0 || cacheRead > 0;

            turns.push({
              sessionId: sid,
              turnIndex: turnIndex++,
              timestampMs: tsMs,
              model: currentModel,
              role: "assistant",
              inputTokens,
              outputTokens: outTokens,
              cacheReadTokens: cacheRead,
              cacheCreationTokens: 0,
              reasoningTokens: reasoning,
            });

            // Flush accumulated tool calls into an assistant message
            const toolResults = new Map<
              string,
              {
                contentLength: number;
                contentRaw: string;
                timestampMs?: number;
              }
            >();
            for (const tc of pendingToolCalls) {
              const result = toolResultsByCallId.get(tc.toolUseId);
              if (result) toolResults.set(tc.toolUseId, result);
            }

            messages.push({
              sessionId: sid,
              ordinal: ordinal++,
              role: "assistant",
              content: pendingAssistantContent,
              timestampMs: tsMs,
              hasThinking: pendingAssistantHasThinking,
              hasToolUse: pendingToolCalls.length > 0,
              isSystem: false,
              contentLength: pendingAssistantContent.length,
              model: currentModel,
              tokenUsage: JSON.stringify(lastUsage),
              contextTokens: hasCtx ? ctxTokens : undefined,
              outputTokens: outTokens > 0 ? outTokens : undefined,
              hasContextTokens: hasCtx,
              hasOutputTokens: outTokens > 0,
              toolCalls: pendingToolCalls,
              toolResults,
            });
            const completedToolCallIds = new Set([
              ...recentCompletedToolCallIds,
              ...pendingToolCalls.map((toolCall) => toolCall.toolUseId),
            ]);
            recentCompletedToolCallIds = [...completedToolCallIds].slice(
              -MAX_RECENT_COMPLETED_TOOL_CALLS,
            );
            for (const toolCall of pendingToolCalls) {
              toolResultsByCallId.delete(toolCall.toolUseId);
            }
            pendingToolCalls = [];
            pendingAssistantContent = "";
            pendingAssistantHasThinking = false;
            pendingAssistantThinkingContent = new Set<string>();
          }

          if (eventType === "agent_message") {
            events.push({
              sessionId: sid,
              eventType: "agent_message",
              timestampMs: tsMs,
              content:
                typeof payload.message === "string"
                  ? payload.message
                  : undefined,
              metadata: { phase: payload.phase },
            });
          }

          if (
            eventType === "agent_reasoning" ||
            eventType === "agent_reasoning_raw_content"
          ) {
            const content =
              typeof payload.text === "string" && payload.text.trim()
                ? payload.text
                : undefined;
            if (content) {
              pendingAssistantHasThinking = true;
              const contentKey = content.trim();
              if (!pendingAssistantThinkingContent.has(contentKey)) {
                pendingAssistantThinkingContent.add(contentKey);
                pendingAssistantContent = appendDelimitedContent(
                  pendingAssistantContent,
                  appendThinkingBlock(content),
                );
              }
            }
            events.push({
              sessionId: sid,
              eventType:
                eventType === "agent_reasoning_raw_content"
                  ? "reasoning_raw_content"
                  : "reasoning",
              timestampMs: tsMs,
              content,
              metadata: { source: "event_msg" },
            });
          }

          if (eventType === "task_started") {
            events.push({
              sessionId: sid,
              eventType: "task_started",
              timestampMs: tsMs,
              metadata: {
                turn_id: payload.turn_id,
                started_at: payload.started_at,
                model_context_window: payload.model_context_window,
                collaboration_mode_kind: payload.collaboration_mode_kind,
              },
            });
          }

          if (eventType === "task_complete") {
            events.push({
              sessionId: sid,
              eventType: "task_complete",
              timestampMs: tsMs,
              content:
                typeof payload.last_agent_message === "string"
                  ? payload.last_agent_message
                  : undefined,
              metadata: {
                turn_id: payload.turn_id,
                completed_at: payload.completed_at,
                duration_ms: payload.duration_ms,
              },
            });
          }

          if (eventType === "turn_aborted") {
            events.push({
              sessionId: sid,
              eventType: "turn_aborted",
              timestampMs: tsMs,
              content:
                typeof payload.reason === "string" ? payload.reason : undefined,
              metadata: {
                turn_id: payload.turn_id,
                reason: payload.reason,
              },
            });
          }

          if (eventType === "context_compacted") {
            events.push({
              sessionId: sid,
              eventType: "context_compacted",
              timestampMs: tsMs,
            });
          }

          if (eventType === "web_search_end") {
            const action = asRecord(payload.action);
            const query =
              typeof payload.query === "string" ? payload.query : undefined;
            pendingWebSearchEnds.push({
              callId:
                typeof payload.call_id === "string"
                  ? payload.call_id
                  : undefined,
              query,
              action,
            });
            events.push({
              sessionId: sid,
              eventType: "web_search_end",
              timestampMs: tsMs,
              toolName: "web_search",
              toolInput: stringifyValue(action),
              content: query,
              metadata: {
                call_id: payload.call_id,
                action,
              },
            });
          }

          if (eventType === "patch_apply_end") {
            const callId =
              typeof payload.call_id === "string" ? payload.call_id : "";
            const toolName = toolNamesByCallId.get(callId) ?? "apply_patch";
            const structuredOutput = stringifyValue({
              stdout: payload.stdout,
              stderr: payload.stderr,
              success: payload.success,
              changes: payload.changes,
            });
            if (callId && structuredOutput) {
              storeToolResult(
                callId,
                {
                  contentLength: structuredOutput.length,
                  contentRaw: structuredOutput,
                  timestampMs: tsMs,
                },
                false,
              );
            }
            events.push({
              sessionId: sid,
              eventType: "patch_apply_end",
              timestampMs: tsMs,
              toolName,
              toolOutput:
                typeof payload.stdout === "string" ? payload.stdout : undefined,
              metadata: {
                call_id: payload.call_id,
                turn_id: payload.turn_id,
                success: payload.success,
                stderr: payload.stderr,
                changes: payload.changes,
              },
            });
          }

          if (eventType === "exec_command_end") {
            const callId =
              typeof payload.call_id === "string" ? payload.call_id : "";
            const toolName = toolNamesByCallId.get(callId) ?? "exec_command";
            const toolOutput =
              typeof payload.formatted_output === "string" &&
              payload.formatted_output.length > 0
                ? payload.formatted_output
                : typeof payload.aggregated_output === "string" &&
                    payload.aggregated_output.length > 0
                  ? payload.aggregated_output
                  : typeof payload.stdout === "string" &&
                      payload.stdout.length > 0
                    ? payload.stdout
                    : typeof payload.stderr === "string" &&
                        payload.stderr.length > 0
                      ? payload.stderr
                      : undefined;
            if (callId && toolOutput) {
              storeToolResult(
                callId,
                {
                  contentLength: toolOutput.length,
                  contentRaw: toolOutput,
                  timestampMs: tsMs,
                },
                false,
              );
            }
            events.push({
              sessionId: sid,
              eventType: "exec_command_end",
              timestampMs: tsMs,
              toolName,
              toolInput: stringifyValue(payload.command),
              toolOutput,
              metadata: {
                call_id: payload.call_id,
                process_id: payload.process_id,
                turn_id: payload.turn_id,
                cwd: payload.cwd,
                source: payload.source,
                parsed_cmd: payload.parsed_cmd,
                exit_code: payload.exit_code,
                status: payload.status,
                duration_ms: durationToMs(payload.duration),
              },
            });
          }

          if (eventType === "mcp_tool_call_end") {
            const callId =
              typeof payload.call_id === "string" ? payload.call_id : "";
            const invocation = asRecord(payload.invocation);
            const toolName =
              toolNamesByCallId.get(callId) ??
              (typeof invocation?.tool === "string"
                ? invocation.tool
                : undefined);
            const toolOutput = extractMcpResultText(payload.result);
            if (callId && toolOutput) {
              storeToolResult(
                callId,
                {
                  contentLength: toolOutput.length,
                  contentRaw: toolOutput,
                  timestampMs: tsMs,
                },
                false,
              );
            }
            events.push({
              sessionId: sid,
              eventType: "mcp_tool_call_end",
              timestampMs: tsMs,
              toolName,
              toolInput: stringifyValue(invocation?.arguments),
              toolOutput,
              metadata: {
                call_id: payload.call_id,
                server: invocation?.server,
                tool: invocation?.tool,
                duration: payload.duration,
                result: payload.result,
              },
            });
          }
        }

        // Tool calls and content from response_item
        if (type === "response_item") {
          const p = payload;
          const itemType = p?.type as string | undefined;

          // Capture assistant text content from message/text items
          if (itemType === "message" || itemType === "text") {
            const text =
              itemType === "message" && p?.role === "user"
                ? undefined
                : extractResponseItemText(p);
            if (text) {
              pendingAssistantContent = appendDelimitedContent(
                pendingAssistantContent,
                text,
              );
            }
          }

          if (itemType === "reasoning") {
            const reasoning = extractReasoningDetails(p);
            pendingAssistantHasThinking =
              pendingAssistantHasThinking || reasoning.hasEncryptedContent;
            if (reasoning.content) {
              pendingAssistantHasThinking = true;
              const contentKey = reasoning.content.trim();
              if (!pendingAssistantThinkingContent.has(contentKey)) {
                pendingAssistantThinkingContent.add(contentKey);
                pendingAssistantContent = appendDelimitedContent(
                  pendingAssistantContent,
                  appendThinkingBlock(reasoning.content),
                );
              }
            }
            if (reasoning.content || reasoning.hasEncryptedContent) {
              events.push({
                sessionId: sid,
                eventType: "reasoning",
                timestampMs: tsMs,
                content: reasoning.content,
                metadata: {
                  has_encrypted_content: reasoning.hasEncryptedContent,
                  summary_count: reasoning.summaryCount,
                  content_count: reasoning.contentCount,
                },
              });
            }
          }

          if (itemType === "function_call" || itemType === "custom_tool_call") {
            const toolName = (p?.name as string) ?? "";
            const callId =
              (p?.call_id as string) ??
              `${toolName || "tool"}-${++syntheticToolCallIndex}`;
            const inputJson =
              itemType === "custom_tool_call"
                ? JSON.stringify({ input: p?.input })
                : typeof p?.arguments === "string"
                  ? p.arguments
                  : JSON.stringify(p?.arguments);
            toolNamesByCallId.set(callId, toolName);

            pendingToolCalls.push({
              toolUseId: callId,
              toolName,
              category: codexToolCategory(toolName),
              inputJson,
              skillName: extractCodexSkillName(toolName, inputJson),
              timestampMs: tsMs,
            });

            events.push({
              sessionId: sid,
              eventType: "tool_call",
              timestampMs: tsMs,
              toolName,
              toolInput: inputJson,
              metadata: {
                call_id: callId,
                namespace: p?.namespace,
              },
            });
          }

          if (itemType === "web_search_call") {
            const responseAction = asRecord(p?.action);
            const pendingWebSearch = takePendingWebSearch(
              pendingWebSearchEnds,
              responseAction,
            );
            const action = responseAction ?? pendingWebSearch?.action;
            const query =
              typeof action?.query === "string"
                ? action.query
                : pendingWebSearch?.query;
            const toolUseId =
              pendingWebSearch?.callId ??
              `web_search-${++syntheticToolCallIndex}`;
            const inputJson =
              stringifyValue(action) ??
              (query ? JSON.stringify({ query }) : undefined);

            pendingToolCalls.push({
              toolUseId,
              toolName: "web_search",
              category: codexToolCategory("web_search"),
              inputJson,
              timestampMs: tsMs,
            });

            events.push({
              sessionId: sid,
              eventType: "tool_call",
              timestampMs: tsMs,
              toolName: "web_search",
              toolInput: inputJson,
              metadata: {
                call_id: pendingWebSearch?.callId,
                query,
                status: p?.status,
              },
            });
          }

          if (
            itemType === "function_call_output" ||
            itemType === "custom_tool_call_output"
          ) {
            const callId = (p?.call_id as string) ?? "";
            const output = extractToolOutput(p);

            if (output) {
              storeToolResult(
                callId,
                {
                  contentLength: output.length,
                  contentRaw: output,
                  timestampMs: tsMs,
                },
                true,
              );
            }

            events.push({
              sessionId: sid,
              eventType: "tool_result",
              timestampMs: tsMs,
              toolName: toolNamesByCallId.get(callId),
              toolOutput: output,
              metadata: {
                call_id: callId,
                name: p?.name,
              },
            });
            toolNamesByCallId.delete(callId);
          }
        }
      }

      if (meta && firstPrompt && !meta.firstPrompt)
        meta.firstPrompt = firstPrompt;
      for (const event of events) {
        event.eventIndex = nextEventIndex++;
      }

      const nextState: CodexIncrementalStateV1 = {
        schemaVersion: 1,
        meta: meta ? { ...meta } : undefined,
        currentModel,
        firstPrompt,
        nextTurnIndex: turnIndex,
        nextMessageOrdinal: ordinal,
        nextEventIndex,
        pendingToolCalls,
        pendingAssistantContent,
        pendingAssistantHasThinking,
        pendingAssistantThinkingContent: [...pendingAssistantThinkingContent],
        toolResultsByCallId: Object.fromEntries(toolResultsByCallId),
        toolNamesByCallId: Object.fromEntries(toolNamesByCallId),
        recentCompletedToolCallIds,
        pendingWebSearches: pendingWebSearchEnds,
        nextSyntheticToolCallIndex: syntheticToolCallIndex,
      };
      trimCodexIncrementalState(nextState);

      return {
        meta,
        turns,
        events,
        messages,
        newByteOffset,
        parserState: nextState,
        absoluteIndices: true,
      };
    },
  },
};

registerTarget(codex);
