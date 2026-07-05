# OpenRouter data collection evaluation

Date: 2026-07-01

Scope: evaluate what Panopticon can collect exclusively through an OpenRouter
proxy, OpenRouter observability/export features, or OpenRouter request features,
compared with the raw local session files Panopticon scans today.

## Short answer

OpenRouter-only collection can be a first-class source for API-level
observability: request/response bodies, model/provider selection, token usage,
cost, latency, routing decisions, guardrail/plugin/server-tool telemetry, and
generation identifiers.

It is not a full replacement for raw session files or coding-tool hooks. It does
not see local harness state unless the client sends it through the API: working
directory, repository, permission prompts, local tool execution lifecycle,
stdout/stderr/exit codes, file edits before they are summarized into prompts,
session continuations/forks, local compaction boundaries, config snapshots, or
historical sessions that already exist on disk.

For customers who want no local-only Panopticon experience, the best initial
positioning is:

1. Use OpenRouter Broadcast/webhook or a Panopticon-managed OpenRouter proxy as
   the primary ingestion path.
2. Treat raw session file parity as intentionally partial.
3. Add explicit client metadata conventions for session id, repository, cwd,
   branch, actor, tool call id, and local tool result fields when the customer
   controls the agent runtime.

## Current Panopticon local collection

Panopticon currently combines three data streams:

- Raw session scanner: target adapters discover local session files and parse
  them into `ParsedSession`, `ParsedTurn`, `ParsedEvent`, `ParsedMessage`, and
  `ParsedToolCall` (`src/targets/types.ts`). The scanner writes `sessions`,
  `scanner_turns`, `scanner_events`, `messages`, and `tool_calls`, then archives
  the raw file for recall (`src/scanner/loop.ts`, `src/archive/local.ts`).
- Hook events: canonical lifecycle and tool events include `SessionStart`,
  `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest`,
  `Stop`, compaction, subagent, config, file, and worktree events
  (`src/targets/types.ts`, `src/hooks/ingest.ts`).
- API proxy: the existing proxy can capture OpenAI/Anthropic-style API
  exchanges, synthesize hook events, and emit OTel metrics/logs
  (`src/proxy/server.ts`, `src/proxy/formats/openai.ts`,
  `src/proxy/sessions.ts`). Sessions are inferred from request message counts
  and idle time, so identity is weaker than native session files.

The schema reflects that split: `hook_events`, `otel_logs`, `otel_metrics`,
`otel_spans`, `sessions`, `messages`, `tool_calls`, `scanner_turns`, and
`scanner_events` all hold different parts of the evidence (`src/db/schema.ts`).

## OpenRouter collection surfaces

Official OpenRouter docs currently expose these relevant surfaces:

- Request metadata is stored for every request, but prompt/response content is
  not stored by default. OpenRouter says prompt retention is opt-in, while
  request metadata such as token counts and latency is stored.
- Input & Output Logging is opt-in and stores prompts/completions for later
  review/API access. It only applies after enablement and does not apply to EU
  routing.
- Generation metadata is available through `GET /api/v1/generation`; stored
  prompt/completion content is available through `GET /api/v1/generation/content`
  when content logging exists.
- Router metadata is opt-in per request via `X-OpenRouter-Metadata: enabled`.
  It can expose selected provider/model, routing strategy, attempts/fallbacks,
  region, BYOK status, and pipeline stages for compression, guardrails, plugins,
  server tools, and response healing.
- Broadcast webhook sends OTLP JSON traces to a configured HTTP endpoint and
  includes trace/span ids, timestamps, model/provider, token usage, cost, and
  request/response content with multimodal content stripped.
- OpenRouter plugins are documented as first-party request/response mutators
  that run once when enabled. They are not documented as a third-party plugin
  runtime where Panopticon can install arbitrary collection logic.
- OpenRouter server tools are OpenRouter-operated tools the model can invoke.
  They are useful telemetry sources for server-side tool use, but they do not
  observe customer-local shell/file tools.
- OpenRouter MCP is for live lookups, docs/model/catalog data, credits, and
  test chat sends. It is not a data collection pipe.

Sources:

- https://openrouter.ai/docs/guides/privacy/data-collection
- https://openrouter.ai/docs/guides/features/input-output-logging
- https://openrouter.ai/docs/api/api-reference/generations/get-generation
- https://openrouter.ai/docs/api/api-reference/generations/list-generation-content
- https://openrouter.ai/docs/guides/features/router-metadata
- https://openrouter.ai/docs/guides/features/broadcast/webhook
- https://openrouter.ai/docs/guides/features/plugins/overview
- https://openrouter.ai/docs/guides/features/server-tools/overview
- https://openrouter.ai/docs/mcp-server

## Coverage comparison

| Data class | OpenRouter-only coverage | Raw session file / local hook coverage | Gap |
| --- | --- | --- | --- |
| User prompts | Strong when using proxy, Broadcast, or Input & Output Logging. Metadata-only otherwise. | Strong, including prompts in historical local JSONL and `UserPromptSubmit` hooks. | OpenRouter cannot backfill prompts from before logging/proxy setup. |
| Assistant output | Strong for OpenRouter responses. Streaming can be reconstructed by a proxy or exported via observability/logging. | Strong, including final assistant messages from local JSONL. | OpenRouter only covers requests routed through it. |
| Model/provider/routing | Stronger than local raw files for OpenRouter traffic: provider, router, attempts, region, BYOK, service tier, generation id. | Raw files expose harness model names and usage, but not OpenRouter internals unless present in the transcript. | This is an OpenRouter advantage. |
| Token usage/cost | Strong for OpenRouter traffic through generation metadata, response usage, Broadcast, or proxy capture. | Strong for supported local transcripts; scanner captures input, output, cache, and reasoning token fields where available. | OpenRouter-only loses non-OpenRouter traffic and local scanner backfill. |
| Reasoning/thinking | Partial. Generation content may include reasoning when stored and provided by the model/API. Usage metadata exposes reasoning token counts for some generations. | Stronger for targets whose raw logs include thinking/redacted-thinking markers and content; scanner records thinking events/flags. | Raw session files preserve harness-specific reasoning shapes better. |
| Tool calls | Partial. OpenRouter sees model-suggested function calls and later tool result messages if the client sends them back. Server-tool usage is tracked for OpenRouter-operated tools. | Strong. Raw files and hooks capture tool calls, tool inputs, results, categories, skill names, subagent links, and result lengths/content. | OpenRouter does not execute or observe user-defined local tools directly. |
| Local shell/file tool results | Weak unless the agent sends stdout/stderr/exit code as tool result content or metadata. | Strong. Hooks store command, file path, tool result, stdout, stderr, interrupted, exit code, status, error, and is_error fields. | Biggest data gap for coding-agent audit/provenance. |
| Permission decisions | Partial for OpenRouter guardrails/router blocks. | Strong for local tool permission hooks and Panopticon permission allow/deny responses. | OpenRouter cannot see local permission prompts unless client reports them. |
| CWD/repository/branch/worktree | Weak by default. Can be added through request metadata or explicit client headers/body fields. | Strong. Hooks resolve repo from cwd/file paths and snapshot git identity/head/branch; scanner stores cwd/session file path. | Needs a metadata convention. |
| Session identity/lifecycle | Weak by default. Current proxy infers sessions from message counts and idle timeout. OpenRouter generation metadata can carry `session_id` when supplied. | Strong. Raw logs expose session ids, timestamps, continuations, subagents, forks, parent ids, and session end/start hooks. | Needs customer-supplied stable session ids. |
| Subagents/forks/DAG | Weak. Server-tool `openrouter:subagent` exposes OpenRouter-operated subagent use, but not local harness subagents/forks. | Strong. Claude/Codex parsers normalize parent sessions, subagents, continuations, queue/progress events, UUID DAGs, and fork sessions. | Raw files remain the authority. |
| Compaction/context transforms | Partial. Router metadata exposes OpenRouter context compression stages. | Stronger for local harness compaction/compact-boundary events and summaries. | OpenRouter sees router transforms, not local harness compaction. |
| Config/memory/plugin state | Weak unless manually reported. | Stronger. Local hooks/scanner capture user/repo config snapshots, enabled hooks/MCP/plugins/commands/rules/skills/memory. | Not available at model API boundary. |
| Attachments/multimodal | Partial. Broadcast strips multimodal content; proxy can capture request references/content depending on payload and retention policy. | Stronger for local transcript metadata and attachments/images where parser supports them. | Exact binary/media recall should not be promised. |
| Historical backfill | None before the OpenRouter-side collection was enabled. | Strong. Scanner discovers existing local JSONL/JSON session files and backfills. | Major migration tradeoff. |
| Raw evidence replay | Partial. Proxy can store raw API exchanges; OpenRouter logging/content endpoints store request/output content when enabled. | Strong. Panopticon archives raw session files as `.jsonl.gz`. | OpenRouter evidence is request-scoped, not harness-session-scoped. |

## Recommended OpenRouter-only MVP

For data collection, the least local and most supportable MVP is:

1. Add an `openrouter` provider entry to Panopticon's provider registry, with
   OpenAI-compatible stream accumulation and `/api/v1` path handling.
2. When proxying, inject `X-OpenRouter-Metadata: enabled` unless the customer
   opts out, and persist `openrouter_metadata` into OTel logs or a provider
   metadata table.
3. Accept OpenRouter Broadcast webhooks directly in the FML/Panopticon backend,
   mapping OTLP traces into the existing remote data model.
4. Define a small client metadata contract:
   `session_id`, `turn_id`, `parent_session_id`, `cwd`, `repository`, `branch`,
   `worktree`, `actor`, `tool_call_id`, `tool_name`, `tool_status`,
   `tool_exit_code`, `tool_stdout`, `tool_stderr`, and `file_paths`.
5. Normalize OpenRouter generation ids and request ids as evidence refs, so a
   customer can move from Panopticon local evidence refs to OpenRouter request
   evidence refs.

This gets us useful cloud-first observability without pretending it equals the
local raw-session product.

## Product stance

OpenRouter-only should be sold as "API and router observability for
OpenRouter-routed agents", not as full "coding session observability" unless
the customer's agent runtime also emits explicit local tool/session metadata.

Raw session files remain materially better for local coding-agent audit,
provenance, and historical backfill. OpenRouter is materially better for
provider/router/cost attribution and centrally managed collection.

## Combined managed-client plan

This should merge with the private Panopticon observer package plan, not compete
with it.

The combined architecture is:

```txt
public FML bootstrapper
  -> installs signed private Panopticon observer

private Panopticon observer
  -> provider-compatible model API proxy
  -> remote hook/event uploader
  -> raw session importer/uploader
  -> optional fs/git workspace watcher
  -> small local spool and operational state only

FML cloud
  -> raw artifact storage
  -> model exchange storage
  -> hook/workspace/event ingest
  -> server-side parsing, projections, summaries, search, analytics
```

The private observer remains the managed local component for work that cannot be
done remotely: hook installation, target discovery, local API proxy setup, raw
file discovery, workspace watching, buffering, upload retry, and local health
diagnostics. It should not become a local-only analytics daemon. Local state is
limited to auth/device identity, install state, source manifests, queue cursors,
dedupe hashes, retry status, and operational logs.

### Capture Sources

| Source | Local component | Cloud evidence produced | Why it belongs |
| --- | --- | --- | --- |
| Model API traffic | OpenAI/Anthropic/Responses-compatible proxy upstream of OpenRouter or direct providers | raw request/response, streaming reconstruction, usage, model/provider, router metadata, generation ids | Best source for cost/routing/model behavior. |
| Smart-router decisions | proxy span, router webhook, or router metadata contract | requested model, selected model, candidate set, decision reason, fallback chain, estimated vs actual cost | Needed to explain whether cost routing helped or hurt. |
| Harness hooks | remote hook shim installed into Claude/Codex/etc. | session lifecycle, prompts, tool inputs/results, permission events, cwd/repo/file paths, stdout/stderr/exit codes | Captures local execution facts the model API cannot see. |
| Raw sessions | one-time import plus ongoing raw-file upload | compressed raw transcript artifacts, hashes, mtimes, source paths, target hints | Preserves historical and replayable truth. |
| Workspace/git watcher | lightweight fs trigger plus git reconciliation | branch/head, dirty transitions, changed paths, diff stats, commits, worktrees | Captures edits outside integrated coding harnesses. |
| Context injection | hook responses first, proxy prompt mutation as fallback | injected context artifact, token cost, source refs, delivery channel | Allows policy/context value without requiring local product tables. |

### Ingress Contracts

The cloud API should have separate ingest paths, even if they share auth and
device identity:

- `model_exchange.write`: model request/response records from the proxy.
- `router_decision.write`: smart-router and OpenRouter routing provenance.
- `hook_event.write`: canonical `SessionStart`, `UserPromptSubmit`,
  `PreToolUse`, `PostToolUse`, `PermissionRequest`, `Stop`, and related events.
- `raw_artifact.write`: raw session files/chunks and source manifests.
- `workspace_event.write`: git/fs snapshots, commit metadata, and changed-path
  summaries.
- `context.read` / `policy.evaluate`: only when remote injection or permission
  decisions are enabled.

The shared correlation keys should be:

- org id, project id, device id, actor id
- session id, turn id, request id, generation id
- target/client name and version
- repository, branch, worktree, cwd
- tool call id, tool name, file paths
- router id, requested model, selected model, provider

### Auth And Install Shape

Keep three credentials separate:

- human/control-plane auth for install and configuration
- device-scoped ingest token for hooks, proxy, workspace events, and uploads
- model-provider credentials for OpenRouter/direct provider calls

The install flow should be:

```txt
fml install
  -> device authorization in browser
  -> select org/project and capture modules
  -> install signed private observer bundle
  -> configure hooks/proxy/watchers
  -> write narrow device token and local config
```

Suggested scopes:

- `events:write`
- `model-exchanges:write`
- `router-decisions:write`
- `session-files:upload`
- `workspace-events:write`
- `context:read` only if context injection is enabled
- `policy:evaluate` only if permission decisions are enabled
- `proxy:use` only if model calls route through FML infrastructure

### Migration Phases

1. **Boundary already in motion**
   Keep the public package as a bootstrapper and the private FML package as the
   managed Panopticon observer. Do not expand local-only query/search surfaces.

2. **Cloud ingest foundation**
   Add backend ingestion for raw artifacts, hook events, model exchanges, router
   decisions, and workspace events. Store raw records before deriving product
   projections.

3. **Provider-compatible proxy**
   Add an `openrouter` provider/proxy path plus direct high-value provider paths
   such as DeepSeek and DashScope/Qwen. Capture native OpenAI/Anthropic/Responses
   protocol shapes before forwarding to OpenRouter.

4. **Remote hooks**
   Configure supported clients to call the cloud hook API directly, with local
   buffering and fail-open behavior. Use hooks as the authoritative path for
   `PreToolUse`/permission/context injection.

5. **Raw session import and upload**
   Ship a one-time import and ongoing raw-file upload path. Offer metadata-only,
   normalized, and raw archive modes, defaulting to explicit dry-run/consent for
   historical uploads.

6. **Workspace watcher**
   Add fs watch as a trigger only, with git reconciliation as the source of truth.
   Upload paths/hashes/diff stats/commit metadata by default; make patches or
   content opt-in.

7. **Server-side parity**
   Parse uploaded artifacts and events server-side, compare against current local
   scanner output for one target, then expand targets and retire local scanner
   tables as product state.

8. **Context engine unification**
   Build one cloud context/policy engine. Deliver through hooks when available
   and proxy prompt mutation only as an opt-in fallback or shadow-mode evaluator.

### Positioning

The merged plan is not "OpenRouter-only" anymore. It is a cloud-first,
managed-observer product:

- OpenRouter/direct-provider proxying gives model and routing evidence.
- Remote hooks give local harness evidence.
- Raw session upload gives historical and replayable evidence.
- Workspace watching gives outcome evidence for edits outside harnesses.
- FML cloud owns durable source storage, parsing, projections, and analytics.

This lines up with deprecating the local-only Panopticon experience while still
preserving the data coverage that made raw local session files valuable.
