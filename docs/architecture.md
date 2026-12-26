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
| Automation evaluator | Status rows; failed, late/skipped, overdue (not running, past grace), expected missing/non-active issues | `logic.ts` |
| Watch checker | Exists/file, minBytes, maxAgeMs freshness, JSON dotted field vs expected (`${today}` in tz) | `logic.ts` |
| Reconciler | Stable issue keys across runs, active records, alert cooldown, retry backoff, suppression count (no repeated history entries), recovery list, history cap; `revertDeliveryFailure` rolls back failed deliveries; `trackOnly` leaves alerts unsent for read-only/dry-run | `logic.ts` |
| Formatting | Alert prompt text, status text, history listing; no raw file/action content | `logic.ts` |
| Tools | status/check/watch/history/followup via `ctx.tool.transform` | `index.ts` |

## Sweep flow

1. Timer (`intervalMs`) or tools call `runSweep({notify, persist, source})`; sweeps are serialized in a queue so a delivering `check` queued behind a read-only `status` sweep still runs and persists.
2. `ctx.experimental.automation.list()` (project/location-scoped; failure becomes a `sentinel:automation-list` issue) feeds `evaluateAutomations`.
3. Each watch reads `stat` (+ JSON when configured) and `checkWatch` returns a status and optional issue.
4. `reconcile` computes new/repeat/recovered transitions using `cooldownMs`; persistence writes `automation-sentinel.state` in `ctx.storage` and appends transitions to optional `logFile` JSONL.
5. If delivery is enabled (`notify` + not `dryRun` + `alertSessionID`) and there are due alerts or recoveries, one concise prompt goes to `ctx.session.prompt` with `delivery` from `alertDelivery` (default `queue`). On prompt failure, `revertDeliveryFailure` restores previous alert timestamps and recovered records, logs `alert-failed` transitions, and schedules a backoff retry (base `intervalMs`, capped at `cooldownMs`).
6. Tools: `status` (read-only), `check` (persist; optional notify), `watch` (confirm-gated add/remove, tool-added paths confined to the project directory or `allowedWatchRoots`, configured watches always merged), `history`, `followup` (creates one-shot at-trigger automation via `ctx.experimental.automation.create`, requires `confirm:true` + `alertSessionID`).

## Boundaries

- Automation API is create/list/delete only in 2.6.7: the plugin cannot pause/resume/update existing automations; follow-ups create new one-shot prompt automations only.
- `list()` returns what OpenCode gives for the location/project; cross-project automations may not be visible.
- Messages and logs use IDs/names/timestamps/reason codes only; never raw file contents, prompts, commands, secrets or session IDs in logs.
- State is JSON in plugin storage; stored active records and history entries are sanitized on load so corrupt entries cannot crash tools.
- `logFile` rotates to `<logFile>.1` when an append would exceed `maxLogBytes`; entries larger than the cap are skipped.
- Watch reads happen in the server process; the watch tool confines tool-added paths under allowed roots and hides expected values in mismatch messages.
