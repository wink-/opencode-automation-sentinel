# opencode-automation-sentinel

OpenCode V2 server plugin that acts as a small **automation control room**: checks scheduled automation health, verifies expected artifacts/heartbeats, dedupes and cooldowns alerts, keeps an incident history, and can schedule a one-shot follow-up check.

Tested against OpenCode 2.6.7 V2 plugin contracts.

## What it does

- **Automation health sweep** via `ctx.experimental.automation.list()`: flags `failed` runs (error), `late`/`skipped` runs (warn), `disabled` runs (error: the automation was due but automations are turned off for its directory) and `expired` runs (warn: a due run was dropped for good after the automation's expiry), and `active` automations that are overdue past `graceMs` while not running. Finished (`done`) one-shots are never reported as overdue. Optional `expectedAutomations` (IDs or exact names) flags missing or non-active expected automations.
- **Expected-artifact watches**: each watch checks a file for existence, regular file, optional `minBytes`, optional `maxAgeMs` freshness (mtime), and optional JSON dotted field equality. `equals` supports `${today}` resolved in the configured IANA timezone (default `America/New_York`).
- **Dedupe + cooldown + history**: issues have stable keys (`automation:<id>:failed`, `watch:<id>:stale`, ...) across runs; new issues alert once, repeats are suppressed until `cooldownMs` (default 6h) without writing a `suppressed` entry on every sweep, recovery is reported once, and real transitions are persisted in plugin storage (`automation-sentinel.state`) and optionally appended to a JSONL `logFile`. The log rotates to `<logFile>.1` at `maxLogBytes` (default 5,000,000). State/history contain reason/message fields only — no commands, prompts, credentials or raw file contents.
- **Delivery**: when `alertSessionID` is set, `notify` is true and `dryRun` is false, a periodic sweep (every `intervalMs`, default 60s) or `automation_sentinel_check` with `notify: true` sends one concise prompt to that session via `ctx.session.prompt` with `delivery: "queue"` (set `alertDelivery: "steer"` to interrupt instead). If the prompt fails, the sweep rolls back `lastAlertAt` and recovered records, records `alert-failed` transitions instead of `alert`, and retries with exponential backoff (base `intervalMs`, capped at `cooldownMs`).
- **Tools**:
  - `automation_sentinel_status` — read-only text/JSON status of automations, watches, active issues and history summary, plus control-room context: when the last persisted sweep ran, when the timer next fires, and delivery state (issues never yet delivered, alerts waiting on a delivery retry and when, recovery retry).
  - `automation_sentinel_check` — run one sweep, persist state/history; `notify: true` delivers an alert if due.
  - `automation_sentinel_watch` — list/add/remove persisted watches (validated, paths absolute or `~/...`). `add`/`remove` require `confirm:true`; tool-added watch paths must resolve under the project directory or `allowedWatchRoots` (configured watches are trusted and always merged back in).
  - `automation_sentinel_history` — recent transitions (text/JSON, capped).
  - `automation_sentinel_followup` — requires `alertSessionID`. `action: "schedule"` (default; requires `confirm:true`) creates a one-shot at-trigger prompt automation via `ctx.experimental.automation.create` to check the sentinel's current issues after `delayMinutes` (default 10, greater than 0 and at most 1440). Every created follow-up is tracked in plugin storage (id, name, target, due time; never the prompt or note). `action: "list"` shows each tracked follow-up's live state (`pending`, `overdue`, `done`, `paused`, `missing`, `foreign`); `action: "cancel"` with `id` and `action: "prune"` require `confirm:true`. `prune` removes only finished (`done`) follow-ups; `cancel` removes one tracked follow-up. Both delete through `ctx.experimental.automation.delete` and only ever touch tracked follow-ups whose live record still matches (same name, at-trigger, prompt action): untracked ids, foreign records and a failed list are refused with nothing deleted; ids whose automation is already gone are just forgotten. A persisting sweep also forgets tracked follow-ups whose automation no longer exists (never when the list call fails). Follow-ups created before tracking, or by hand, are not managed and must be removed manually.

Known API limits (2.6.7): `ctx.experimental.automation` exposes only `create`/`list`/`delete` (no update/pause/resume); `list()` is project/location-scoped as OpenCode returns it; follow-up creation fails cleanly if the target session is in another project or automations are disabled. A fired one-shot stays in OpenCode as a `done` automation, which is why follow-ups need `prune`/`cancel`.

## Configuration

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/automation-sentinel",
      "options": {
        "intervalMs": 60000,
        "graceMs": 300000,
        "alertSessionID": "ses_example",
        "notify": true,
        "dryRun": false,
        "cooldownMs": 21600000,
        "alertDelivery": "queue",
        "tz": "America/New_York",
        "allowedWatchRoots": ["/home/example/artifacts"],
        "maxLogBytes": 5000000,
        "expectedAutomations": ["Daily Paper"],
        "watches": [
          {
            "id": "daily-paper",
            "name": "Daily Paper latest",
            "path": "/path/to/daily-paper/latest.json",
            "maxAgeMs": 129600000,
            "jsonField": "date",
            "equals": "${today}"
          }
        ],
        "logFile": "/path/to/automation-sentinel.jsonl"
      }
    }
  ]
}
```

| Option | Meaning |
| --- | --- |
| `intervalMs` | Background sweep interval (default 60000; 0 disables the timer). |
| `graceMs` | Tolerance after `nextDueAt` before an active automation is overdue (default 300000). |
| `alertSessionID` | Session that receives alerts/follow-ups; no prompts are sent when unset. |
| `notify`, `dryRun` | Global delivery switch and dry-run (state still tracks issues; no prompts sent in dry-run). |
| `cooldownMs` | Suppress repeat alerts for the same issue key (default 21600000 = 6h). Also caps delivery retry backoff. |
| `alertDelivery` | `"queue"` (default, does not interrupt an active turn) or `"steer"` for alert prompts. |
| `tz` | IANA timezone for `${today}` (default `America/New_York`). |
| `watches` | Configured watches `{id, name?, path, maxAgeMs?, minBytes?, jsonField?, equals?}`; always merged into the active list even after tool add/remove. |
| `allowedWatchRoots` | Extra directories tool-added watches may live under (the project directory is always allowed). |
| `expectedAutomations` | Automation IDs or exact names that must exist and be active. |
| `maxHistory` | Cap on persisted transitions (default 100). |
| `maxLogBytes` | Size cap before `logFile` rotates to `<logFile>.1` (default 5000000). Transitions are appended one line at a time, so a burst of issues rotates between lines instead of being dropped; only a single line larger than the cap is skipped. |
| `logFile` | Optional JSONL incident journal path. |
| `log` | Optional logger function for tests/embedding. |

Options are validated strictly; unknown/malformed options fail plugin setup.

## Install and verify

1. Copy `index.ts` and `logic.ts` into a plugin directory outside auto-discovery, e.g. `~/.config/opencode/local-plugins/automation-sentinel/` (do not put it under auto-discovered `plugins/` while also adding a config entry: that loads the same id twice).
2. Add the plugin entry `{"package": "./local-plugins/automation-sentinel", "options": {...}}` to `opencode.json(c)` and reload. Confirm `GET /api/plugin?location[directory]=<dir>` lists `opencode.automation-sentinel` active.
3. Call `automation_sentinel_status` (read-only); run `automation_sentinel_check` with `notify: false`; then use `notify: true` or the background timer when `alertSessionID` is configured.

No system packages, network calls or secrets are used by the plugin. Watch reads run in the server process (stat/readFile for configured JSON field checks) and tool-added watches are root-confined, so a session cannot use the watch tool as a file-metadata or JSON-equality oracle outside the project; alert/log messages carry IDs, names, timestamps and reason codes, not file contents or action bodies.

## Development

```bash
bun test          # 45 unit/wiring tests (mock context + temp files)
bash eval/evaluate.sh
bash scripts/lab.sh   # tests + isolated OpenCode 2.6.7 load check when opencode is installed
```

Source: `index.ts` (context wiring, sweep, storage, tools, timer), `logic.ts` (options, watch/automation checks, reconcile/cooldown, formatting), `logic.test.ts`, `index.test.ts`.
