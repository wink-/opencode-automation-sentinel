# Documentation Update Log

## 2026-12-30
* **Update**: Control-room UX and follow-up lifecycle: scheduled follow-ups are tracked in state and can be listed, cancelled or pruned through `automation_sentinel_followup` (confirm-gated, tracked ids only, foreign/missing ids handled without deleting anything); a persisting sweep forgets tracking for automations that no longer exist.
* **Update**: Automation health now flags `disabled` (error) and `expired` (warn) run outcomes from OpenCode 2.6.7.
* **Update**: Status text/JSON add last persisted sweep age, next timer run, delivery state (never-delivered issues, retry backoff, recovery retry) and the follow-up overview; the JSONL journal is written line by line so a burst of transitions rotates instead of being dropped. 45 tests.

## 2026-12-26
* **Creation**: Built expanded opencode-automation-sentinel: automation/artifact health, dedupe/cooldown/recovery, history, tools and follow-up scheduling, 25 tests and docs.
* **Update**: Review hardening: failed-delivery rollback + backoff, stable issue keys, no suppressed history flood, sanitized state, serialized sweeps, queue delivery, confirm/root-confined watch tool, configured-watch merge, log rotation, 32 tests.
* **Update**: Recheck follow-up: symlinked project roots and file/every-root equality in the watch tool root check; recovery-only alert backoff and timer sweep catch; 34 tests; package.json and public-release docs polish.
