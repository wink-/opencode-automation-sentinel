---
type: Project
title: "opencode-automation-sentinel"
description: "OpenCode V2 automation control-room plugin: health/overdue detection, expected-artifact watches, deduped cooldown alerts, incident history and one-shot follow-up checks"
tags: [project, opencode, plugin, automation, observability]
x-lab-owner: "Oracle"
x-lab-stage: evaluated
x-lab-target: "opencode-plugin"
x-lab-victory: "An OpenCode V2 plugin that watches automations and expected artifacts, reports issues with deduped cooldown alerts and durable history, and exposes status/check/watch/history/followup tools, verified by tests and isolated-server load"
x-lab-created: "2026-12-26T14:53:56Z"
x-lab-updated: "2026-12-30T05:03:41Z"
---

# opencode-automation-sentinel

Automation health, heartbeat/artifact watch and incident control-room plugin for OpenCode.

## Purpose

Catch silent scheduled-work failures before they compound: overdue or failed automations, missing/stale/mismatched artifacts, missing expected schedules; dedupe alerts; record what happened; and let an operator schedule a one-shot follow-up check.

## Scope

- Automation sweep from `ctx.experimental.automation.list()`, expected automation presence/status checks.
- Watch checks: exists/file/size/freshness/JSON dotted field with `${today}` in timezone.
- Reconcile with cooldown, recovery, persisted state/history, optional JSONL log, alert prompt delivery, timer sweep.
- Tools: status (with sweep freshness, timer and delivery state), check, watch add/list/remove, history, followup (one-shot automation create with confirm; tracked, with list/cancel/prune).
- Tests and docs; no edits to other automations, no secrets/network/system installs.

## Victory criteria

- `bun test` (45 tests) and `eval/evaluate.sh` pass; plugin loads in OpenCode 2.6.7 isolated server and registers its tools.
- Issues are detected, deduped/cooldown'd, recovered and persisted; dry-run/no-alert-session never prompt; followup validates and creates one-shot automation when permitted, and only ever deletes follow-ups it created and tracks.
- Docs state the 2.6.7 automation API limits and scoping.

## Non-goals

- Running or editing existing automations, pause/resume/update (not exposed in 2.6.7), external monitoring daemons, or storing raw command/prompt content.

## Evaluation plan

- Objective: `bash scripts/test.sh` (`bun test`, 45 tests), `bash eval/evaluate.sh` (tests + OKF validation when lab CLI present), isolated 2.6.7 server load.
- Judgment: `eval/criteria.md`.
- Promotion target: `opencode-plugin`; manual install in a host's OpenCode config, requires approval.

## Stage history

- 2026-12-26: Chartered and built expanded control-room version (health + watches + dedupe/history + follow-up); stage `lab`.
- 2026-12-26: Independent review hardening, isolated 2.6.7 load evidence, and `lab eval` pass; stage `evaluated`.
- 2026-12-26: Recheck follow-up: watch root check follows symlinks for not-yet-existing artifacts and admits a file given as an allowed root; 33 tests; package.json and public-release docs polish.
- 2026-12-30: Control-room UX: tracked follow-ups with list/cancel/prune, `disabled`/`expired` outcomes, richer status, line-by-line journal rotation; 45 tests.
