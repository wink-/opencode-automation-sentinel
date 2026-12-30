---
type: System
title: "opencode-automation-sentinel architecture"
description: "Components, sweep flow, watch checks, reconciliation/cooldown, storage, tools and boundaries."
tags: [architecture, opencode, plugin, automation]
status: draft
---

# Overview

`opencode-automation-sentinel` is an OpenCode V2 server plugin (`Plugin.define({ id: "opencode.automation-sentinel" })`). It combines an automation health sweep, expected-artifact watches, a dedupe/cooldown reconciler with persisted history, alert delivery to a configured session, and operational tools.

## Components

| Component | Responsibility | Location |
| --- | --- | --- |
| Entry | Option validation, sanitized storage load/save, timer, serialized sweeps, alert delivery/rollback, tools, log rotation | `index.ts` |
| Options/watch validation | Strict schemas, `~`/absolute path rules, valid IANA tz, watch consistency (`jsonField` requires `equals`) | `logic.ts` |
| Automation evaluator | Status rows; failed, late/skipped, disabled, expired outcomes, overdue (not running, past grace), expected missing/non-active issues | `logic.ts` |
| Watch checker | Exists/file, minBytes, maxAgeMs freshness, JSON dotted field vs expected (`${today}` in tz) | `logic.ts` |
| Follow-up tracking | Tracked follow-up records in state; `classifyFollowups` (pending/overdue/done/paused/missing/foreign) against the live list; `prunableFollowups` selects done/missing only | `logic.ts` |
| Reconciler | Stable issue keys across runs, active records, alert cooldown, retry backoff, suppression count (no repeated history entries), recovery list, history cap; `revertDeliveryFailure` rolls back failed deliveries; `trackOnly` leaves alerts unsent for read-only/dry-run | `logic.ts` |
| Formatting | Alert prompt text, status text, history listing; no raw file/action content | `logic.ts` |
| Tools | status/check/watch/history/followup via `ctx.tool.transform` | `index.ts` |

## Sweep flow

1. Timer (`intervalMs`) or tools call `runSweep({notify, persist, source})`; sweeps are serialized in a queue so a delivering `check` queued behind a read-only `status` sweep still runs and persists.
2. `ctx.experimental.automation.list()` (project/location-scoped; failure becomes a `sentinel:automation-list` issue) feeds `evaluateAutomations`.
3. Each watch reads `stat` (+ JSON when configured) and `checkWatch` returns a status and optional issue.
4. `reconcile` computes new/repeat/recovered transitions using `cooldownMs`; persistence writes `automation-sentinel.state` in `ctx.storage` and appends transitions to optional `logFile` JSONL.
5. If delivery is enabled (`notify` + not `dryRun` + `alertSessionID`) and there are due alerts or recoveries, one concise prompt goes to `ctx.session.prompt` with `delivery` from `alertDelivery` (default `queue`). On prompt failure, `revertDeliveryFailure` restores previous alert timestamps and recovered records, logs `alert-failed` transitions, and schedules a backoff retry (base `intervalMs`, capped at `cooldownMs`).
6. Tools: `status` (read-only; adds sweep freshness, next timer run, delivery state and the follow-up overview in text and JSON), `check` (persist; optional notify), `watch` (confirm-gated add/remove, tool-added paths confined to the project directory or `allowedWatchRoots`, configured watches always merged), `history`, `followup` (default action `schedule` creates a one-shot at-trigger automation via `ctx.experimental.automation.create` and tracks its id/name/target/due in state; `list` is read-only; `cancel {id}` and `prune` require `confirm:true` and delete only tracked follow-ups through `ctx.experimental.automation.delete({ automationID })`).
7. A persisting sweep forgets tracked follow-ups whose automation is no longer in the list (stale-state cleanup), but never when the list call failed.

## Follow-up deletion safety

A follow-up is deleted only when all of these hold: its id is in the plugin's own tracking list; the live automation record still has the tracked name, an `at` trigger and a `prompt` action; and the list call succeeded. Untracked ids (including older follow-ups created before tracking and similarly named hand-made automations) are refused, records that no longer match are reported as `foreign` and skipped, ids missing from the list are only forgotten, and a failed delete keeps the tracking so it can be retried. `prune` additionally restricts itself to `done` (finished) follow-ups.

## Boundaries

- Automation API is create/list/delete only in 2.6.7: the plugin cannot pause/resume/update existing automations; follow-ups create new one-shot prompt automations only.
- `list()` returns what OpenCode gives for the location/project; cross-project automations may not be visible.
- Messages and logs use IDs/names/timestamps/reason codes only; never raw file contents, prompts, commands, secrets or session IDs in logs.
- State is JSON in plugin storage; stored active records and history entries are sanitized on load so corrupt entries cannot crash tools.
- `logFile` rotates to `<logFile>.1` when an append would exceed `maxLogBytes`; lines are appended one at a time so a burst rotates between lines, and only a single line larger than the cap is skipped.
- Automation outcomes in 2.6.7 are `fired`, `late`, `skipped`, `disabled`, `failed`, `expired`; `disabled` means the run was due but automations are off for the automation's directory (OpenCode keeps the due time and retries hourly), `expired` means a due run was dropped for good after the automation's expiry. Statuses are `active`, `paused`, `done`; a fired one-shot stays as `done` with no `nextDueAt`, so it is never reported overdue.
- Follow-up tracking stores id, name, target session and due time only; prompts and notes are never persisted in state or logs.
- Watch reads happen in the server process; the watch tool confines tool-added paths under allowed roots and hides expected values in mismatch messages.
