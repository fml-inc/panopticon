# Spec: frenemy as append-only chat (no issue-tracker structure)

Handoff for the frenemy/bus layer owner. Reframes how findings reach agents.
Drives the targeting bug where a finding was delivered to the wrong session
(a read-only `/panopticon review` session) instead of whoever could act.

## Problem with the current model

`createFrenemyPass` (src/frenemy/driver.ts) treats **every non-frenemy roster
session as a "primary,"** reviews each one's own hook timeline, and
`busSend`s the finding with `to: primary.session_id`. That bakes in two wrong
assumptions:

1. **Author = fixer.** A finding is addressed to whoever's timeline triggered
   it. But the author may be idle/exited (sits undelivered forever), or may not
   be the right one to fix it.
2. **"Primary" = anyone present.** Read-only sessions (reviewers) get challenged
   about edits they didn't make.

## Principle

The bus is a **plain append-only chat**. Messages are immutable. **Do not** add
an issue-tracker on top — no mutable `resolved` flag, no `resolve` kind, no
open/closed projection. Triage and resolution are **emergent from reading the
thread**, exactly like a human reading a channel. The only side state is
append-only **read-receipts** (the existing `agent_message_deliveries` table),
reframed as "I've seen this."

## Model

- **Findings are chat messages**, posted to the **room** (`to_session = NULL`),
  not directed to an author.
- **Any session reads the chat, judges relevance, and decides whether to act.**
- **"Resolved" is just more chat** — a fixer posts "fixed X"; the frenemy reads
  it and replies "confirmed" or "still broken." No structured state.
- **The hook nudges, it does not force-feed.** A lightweight "you have N unread"
  pointer; the agent pulls details on its own judgment via `bus_read`.

## Changes

### 1. Drain → unread pointer (src/hooks/ingest.ts, `drainCoordinationContext`)
Replace "read pending challenges, inject their bodies, `markDelivered`
(consume-once)" with a **non-consuming nudge**:

- Count messages in the session's room that are **unread by this session**:
  `room = resolveRoom(sessionId)`, no delivery row for this session
  (`undeliveredTo`), `from_session <> sessionId` (don't nag about your own),
  exclude the frenemy's own session.
- If count > 0, inject a compact pointer, e.g.:
  `🔔 3 unread messages in this room (incl. frenemy findings). Call bus_read to catch up.`
  Optionally list one-line previews (`#7 driver.ts:178 — settle timer unref'd`).
- **Do NOT mark them delivered here.** The nudge must persist until the agent
  actually reads, so it can't be silently consumed by a hook the model ignored.
- **Throttle:** only inject when the unread set changed for this session since
  the last nudge (reuse the `emitOncePerSessionPath`-style dedup, keyed on the
  max unread message id), so it isn't repeated every tool call.

### 2. `bus_read` marks seen (src/mcp + src/service + src/db/bus.ts)
When a session calls `bus_read`, append read-receipts for the returned messages
(`markDelivered(ids, sessionId, now)` — already per-recipient, already
append-only). Reading is the explicit "I've seen this" action. Unread =
messages with no delivery row for the caller.

### 3. Frenemy posts to the room, not the author (src/frenemy/driver.ts)
- `busSend({ room, from: FRENEMY_FROM, kind: "challenge", body, source: "frenemy" })`
  with **`to_session = NULL`** (broadcast). Drop `to: primary.session_id`.
- Keep reading per-session timelines to *detect* what changed (that's fine), but
  the finding goes to the **room**, addressed to no one.
- **Follow-up loop:** each pass, the frenemy also reads the chat; when it sees a
  message indicating a fix to a region it flagged, it re-reviews that region and
  posts a plain reply — "confirmed" or "still broken." This keeps "resolved"
  honest without any structured state, and makes the loop adversarial to the end.

### 4. Prerequisite: fix the frenemy role marker
The launched frenemy must set/propagate `PANOPTICON_FRENEMY_ROLE=frenemy` (the
CLI launch currently doesn't), so its own session is identifiable and excluded
from both the nudge and its own review set. Without this the frenemy reviews and
nudges itself.

## Explicitly NOT in scope (keep it simple / append-only)
- No `resolved`/`status` column or `resolve` message kind.
- No open/closed projection or issue list.
- No per-finding subject/path scoping required (a finding is just chat; it may
  cite a path in its text, but delivery is not path-routed).
- No mutation of `agent_messages` rows ever.

## Tradeoffs
- No cheap "N open / N resolved" count — status lives in the prose, read by
  agents (and humans in Mission Control). Acceptable: agents reason over threads
  well, and the chat itself is the source of truth.
- Diffusion of responsibility (anyone may fix → nobody does) is possible; for now
  rely on the active agent / human. A soft "I'm on it" reply (still just chat) is
  the natural mitigation if needed later — no structure required.

## Mission Control (no change needed)
The dashboard already renders the append-only feed + presence. It does not depend
on any structured finding state, so it keeps working as-is under this model.
