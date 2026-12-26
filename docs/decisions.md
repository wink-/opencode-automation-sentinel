---
type: Decision
title: "Control-room sentinel with stable keys, cooldown and follow-up tools"
description: "Why the sentinel watches both automations and artifacts, dedupes by stable issue keys, persists transitions and offers explicit follow-up creation instead of editing automations."
tags: [decision, automation, opencode]
status: draft
---

# Decision: expanded automation control-room sentinel

## Context

Scheduled work (Daily Paper, Blood watch, nightly free-agent runs, starter checks) can fail or silently not fire; OpenCode 2.6.7 exposes `ctx.experimental.automation.list/create/delete` but no update or trigger-now API. Artifact expectations (edition date, report freshness) need file checks, and repeated alerts would be noise.

## Decision

- Sweep automations (failed/late/skipped/overdue ignoring running; expected missing/non-active) and expected artifact watches (exists/file/size/freshness/JSON field with `${today}` in tz).
- Use stable per-issue keys and reconcile with cooldown, recovery reporting, persisted state/history and optional JSONL log; read-only status uses `trackOnly` so it never suppresses real alerts.
- Deliver at most one concise prompt per sweep to configured `alertSessionID`; dry-run/no-session never prompts; failures are logged without retries.
- Provide explicit tools including a confirmed `automation_sentinel_followup` that creates a new one-shot at-trigger prompt automation; never modify or delete existing automations.

## Consequences

- Operators get a status/check/history workflow and one-shot scheduling despite the missing automation-update API.
- Watch state and history are local plugin storage; logs/reasons avoid raw file content and action bodies.
- Delivery failure after state update can delay retries until cooldown; documented as best-effort alerting.
