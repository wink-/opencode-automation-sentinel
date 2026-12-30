// OpenCode V2 server plugin: automation health + expected-artifact watches + deduped alerts + history/follow-up tools.
import { Plugin } from "@opencode/plugin"
import { appendFile, mkdir, readFile, realpath, rename, stat } from "node:fs/promises"
import { homedir } from "node:os"
import * as nodePath from "node:path"
import {
  checkWatch,
  classifyFollowups,
  emptyState,
  evaluateAutomations,
  formatAlert,
  formatHistory,
  formatStatus,
  MAX_TRACKED_FOLLOWUPS,
  parseAutomations,
  prunableFollowups,
  reconcile,
  revertDeliveryFailure,
  sanitizeFollowups,
  validateOptions,
  validateWatch,
  type AlertRecord,
  type AutomationLike,
  type FollowupRecord,
  type FollowupStatus,
  type HistoryEntry,
  type Issue,
  type Options,
  type SentinelState,
  type SweepSummary,
  type Watch,
  type WatchObservation,
  type WatchStatus,
} from "./logic.ts"

const STATE_KEY = "automation-sentinel.state"
const WATCHES_KEY = "automation-sentinel.watches"
const HISTORY_TYPES = new Set(["issue", "alert", "alert-failed", "recovered", "suppressed"])
const ISSUE_KINDS = new Set(["automation", "watch", "sentinel"])

type Ctx = {
  options?: unknown
  location?: { directory?: string }
  experimental?: {
    automation?: {
      list(input?: unknown): Promise<unknown>
      create(input: unknown): Promise<any>
      delete?(input: { automationID: string }): Promise<unknown>
    }
  }
  session?: { prompt(input: { sessionID: string; text: string; delivery?: "queue" | "steer" }): Promise<unknown> }
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  tool?: { transform(callback: (editor: { add(tool: any): void }) => void): Promise<{ dispose?: () => void | Promise<void> }> }
}

type ToolContext = { sessionID?: string; agent?: string }

function sanitizeRecord(key: string, raw: unknown): AlertRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.kind !== "string" || !ISSUE_KINDS.has(r.kind)) return undefined
  if (r.severity !== "error" && r.severity !== "warn") return undefined
  if (typeof r.id !== "string" || typeof r.name !== "string" || typeof r.message !== "string") return undefined
  if (typeof r.firstSeenAt !== "number" || typeof r.lastSeenAt !== "number") return undefined
  if (r.lastAlertAt !== null && typeof r.lastAlertAt !== "number") return undefined
  const record: AlertRecord = {
    key,
    kind: r.kind as AlertRecord["kind"],
    severity: r.severity,
    id: r.id,
    name: r.name,
    message: r.message,
    firstSeenAt: r.firstSeenAt,
    lastSeenAt: r.lastSeenAt,
    lastAlertAt: r.lastAlertAt,
  }
  if (typeof r.deliveryFailures === "number" && Number.isFinite(r.deliveryFailures)) record.deliveryFailures = r.deliveryFailures
  if (typeof r.retryAfterAt === "number" && Number.isFinite(r.retryAfterAt)) record.retryAfterAt = r.retryAfterAt
  return record
}

function sanitizeHistory(raw: unknown): HistoryEntry[] {
  if (!Array.isArray(raw)) return []
  const entries: HistoryEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const e = item as Record<string, unknown>
    if (typeof e.at !== "number" || !Number.isFinite(e.at)) continue
    if (typeof e.type !== "string" || !HISTORY_TYPES.has(e.type)) continue
    if (typeof e.key !== "string") continue
    const entry: HistoryEntry = { at: e.at, type: e.type as HistoryEntry["type"], key: e.key }
    if (e.severity === "error" || e.severity === "warn") entry.severity = e.severity
    if (typeof e.id === "string") entry.id = e.id
    if (typeof e.name === "string") entry.name = e.name
    if (typeof e.message === "string") entry.message = e.message
    entries.push(entry)
  }
  return entries
}

function asState(raw: unknown): SentinelState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (obj.version !== 1 || !obj.active || typeof obj.active !== "object" || Array.isArray(obj.active)) return undefined
  const active: Record<string, AlertRecord> = {}
  for (const [key, value] of Object.entries(obj.active as Record<string, unknown>)) {
    const record = sanitizeRecord(key, value)
    if (record) active[key] = record
  }
  return {
    version: 1,
    active,
    history: sanitizeHistory(obj.history),
    lastSweepAt: typeof obj.lastSweepAt === "number" && Number.isFinite(obj.lastSweepAt) ? obj.lastSweepAt : undefined,
    lastAlertAt: typeof obj.lastAlertAt === "number" && Number.isFinite(obj.lastAlertAt) ? obj.lastAlertAt : undefined,
    recoveryFailures: typeof obj.recoveryFailures === "number" && Number.isFinite(obj.recoveryFailures) ? obj.recoveryFailures : undefined,
    recoveryRetryAt: typeof obj.recoveryRetryAt === "number" && Number.isFinite(obj.recoveryRetryAt) ? obj.recoveryRetryAt : undefined,
    followups: sanitizeFollowups(obj.followups),
  }
}

export default Plugin.define({
  id: "opencode.automation-sentinel",
  async setup(ctx) {
    const context = ctx as unknown as Ctx
    const env = { home: process.env.HOME || homedir() }
    const validation = validateOptions(context.options ?? {}, env)
    if (!validation.ok) throw new Error(`automation-sentinel options: ${validation.errors.join("; ")}`)
    const options: Options = validation.options
    const log = options.log ?? ((line: string) => console.error(`[automation-sentinel] ${line}`))
    const projectDir = context.location?.directory

    let state: SentinelState | undefined
    try {
      state = asState(await context.storage.get(STATE_KEY))
    } catch {
      log("state_load_failed")
    }
    let watches: Watch[] = []
    try {
      const raw = await context.storage.get(WATCHES_KEY)
      if (Array.isArray(raw)) {
        raw.forEach((item, i) => {
          const res = validateWatch(item, env.home, `watches[${i}]`)
          if (res.ok && !watches.some((w) => w.id === res.watch.id)) watches.push(res.watch)
        })
      }
    } catch {
      log("watches_load_failed")
    }
    // Configured watches always apply, even after the stored list was created or emptied by the tool.
    for (const configured of options.watches) {
      if (!watches.some((w) => w.id === configured.id)) watches.push({ ...configured })
    }

    async function saveWatches(): Promise<void> {
      try {
        await context.storage.set(WATCHES_KEY, watches)
      } catch {
        log("watches_save_failed")
      }
    }

    async function saveState(next: SentinelState): Promise<void> {
      state = next
      try {
        await context.storage.set(STATE_KEY, next)
      } catch {
        log("state_save_failed")
      }
    }

    // Resolve symlinks for the existing prefix of a path and append the not-yet-existing remainder, so a
    // project directory reached through a symlink still admits a not-yet-created artifact inside it.
    async function resolveWithSymlinks(target: string): Promise<string> {
      const absolute = nodePath.resolve(target)
      let current = absolute
      const suffix: string[] = []
      while (true) {
        try {
          const real = await realpath(current)
          return suffix.length > 0 ? nodePath.join(real, ...suffix.reverse()) : real
        } catch {
          const parent = nodePath.dirname(current)
          if (parent === current) return absolute
          suffix.push(nodePath.basename(current))
          current = parent
        }
      }
    }

    async function withinAllowedRoots(candidate: string): Promise<boolean> {
      const roots = [...options.allowedWatchRoots]
      if (projectDir) roots.push(projectDir)
      if (roots.length === 0) return false
      const resolvedCandidate = await resolveWithSymlinks(candidate)
      for (const root of roots) {
        const resolvedRoot = await resolveWithSymlinks(root)
        const rel = nodePath.relative(resolvedRoot, resolvedCandidate)
        if (!rel.startsWith("..") && !nodePath.isAbsolute(rel)) return true
      }
      return false
    }

    async function observeWatch(watch: Watch): Promise<WatchObservation> {
      try {
        const info = await stat(watch.path)
        if (!info.isFile()) return { exists: true, isFile: false }
        const obs: WatchObservation = { exists: true, isFile: true, size: info.size, mtimeMs: info.mtimeMs }
        if (watch.jsonField !== undefined) {
          try {
            obs.json = JSON.parse(await readFile(watch.path, "utf-8"))
          } catch {
            obs.jsonError = true
          }
        }
        return obs
      } catch (error: any) {
        if (error && error.code === "ENOENT") return { exists: false }
        return { exists: true, readError: true }
      }
    }

    // One line per transition, rotating between lines, so a burst of issues is never dropped as a whole:
    // only a single line larger than the cap is skipped.
    async function appendLog(transitions: HistoryEntry[], now: number): Promise<void> {
      if (!options.logFile || transitions.length === 0) return
      let rotated = false
      for (const entry of transitions) {
        try {
          const line = JSON.stringify({ at: new Date(now).toISOString(), ...entry }) + "\n"
          const bytes = Buffer.byteLength(line, "utf-8")
          if (bytes > options.maxLogBytes) {
            log("log_file_entry_too_large")
            continue
          }
          await mkdir(nodePath.dirname(options.logFile), { recursive: true })
          try {
            const info = await stat(options.logFile)
            if (info.size + bytes > options.maxLogBytes) {
              await rename(options.logFile, `${options.logFile}.1`)
              rotated = true
            }
          } catch (error: any) {
            if (error?.code !== "ENOENT") throw error
          }
          await appendFile(options.logFile, line, "utf-8")
        } catch {
          log("log_file_write_failed")
          return
        }
      }
      if (rotated) log("log_file_rotated")
    }

    let sweepQueue: Promise<unknown> = Promise.resolve()
    let nextSweepAt: number | undefined

    async function listAutomations(): Promise<AutomationLike[]> {
      if (!context.experimental?.automation?.list) throw new Error("unavailable")
      return parseAutomations(await context.experimental.automation.list())
    }

    async function followupStatuses(): Promise<FollowupStatus[]> {
      const tracked = state?.followups ?? []
      if (tracked.length === 0) return []
      return classifyFollowups(tracked, await listAutomations(), Date.now(), options.graceMs)
    }

    async function saveFollowups(next: FollowupRecord[]): Promise<void> {
      await saveState({ ...(state ?? emptyState()), followups: next.length > 0 ? next : undefined })
    }

    async function doSweep(opts: { notify: boolean; persist: boolean; source: string }): Promise<SweepSummary> {
      const now = Date.now()
      let automations: AutomationLike[] = []
      let automationListError = false
      try {
        automations = await listAutomations()
      } catch {
        automationListError = true
      }
      const issues: Issue[] = []
      const { statuses, issues: automationIssues } = evaluateAutomations(automations, options, now)
      issues.push(...automationIssues)
      if (automationListError) {
        issues.push({ key: "sentinel:automation-list", kind: "sentinel", severity: "warn", id: "automation-list", name: "automation list", message: "automation list is unavailable or failed" })
      }
      const watchStatuses: WatchStatus[] = []
      for (const watch of watches) {
        const obs = await observeWatch(watch)
        const result = checkWatch(watch, obs, now, options.tz)
        watchStatuses.push(result.status)
        if (result.issue) issues.push(result.issue)
      }
      // Stale-state cleanup: a tracked follow-up whose automation no longer exists (run elsewhere, deleted by hand)
      // is forgotten. Only when the list succeeded, so an outage never wipes the tracking.
      if (opts.persist && !automationListError && state?.followups?.length) {
        const liveIds = new Set(automations.map((a) => a.id))
        const kept = state.followups.filter((f) => liveIds.has(f.id))
        if (kept.length !== state.followups.length) {
          log(`followups_forgotten count=${state.followups.length - kept.length}`)
          state = { ...state, followups: kept.length > 0 ? kept : undefined }
        }
      }
      const deliver = opts.notify && options.notify && !options.dryRun && !!options.alertSessionID
      const trackOnly = !deliver
      const previous = state
      const rec = reconcile(previous, issues, now, options, trackOnly)
      let delivered = false
      let deliveryError: string | undefined
      let persistState = rec.state
      let logTransitions = rec.transitions
      if (deliver && (rec.toAlert.length > 0 || rec.recovered.length > 0)) {
        try {
          await context.session!.prompt({ sessionID: options.alertSessionID!, text: formatAlert(issues, rec.recovered, now, options.tz), delivery: options.alertDelivery })
          delivered = true
          if (persistState.recoveryFailures !== undefined) delete persistState.recoveryFailures
          if (persistState.recoveryRetryAt !== undefined) delete persistState.recoveryRetryAt
          log(`alerted issues=${issues.length} new=${rec.toAlert.length} recovered=${rec.recovered.length}`)
        } catch {
          deliveryError = "alert_prompt_failed"
          const reverted = revertDeliveryFailure(previous, rec, now, options, deliveryError)
          persistState = reverted.state
          logTransitions = reverted.transitions
          log("alert_failed reason=prompt_failed")
        }
      }
      if (opts.persist) {
        await saveState(persistState)
        await appendLog(logTransitions, now)
      }
      if (opts.source === "timer") log(`sweep source=timer issues=${issues.length} alerts=${rec.toAlert.length} suppressed=${rec.suppressed} recovered=${rec.recovered.length}`)
      else if (opts.source === "tool") log(`sweep source=tool issues=${issues.length} alerts=${rec.toAlert.length} suppressed=${rec.suppressed} recovered=${rec.recovered.length} delivered=${delivered}`)
      return {
        at: now,
        automations: statuses,
        watches: watchStatuses,
        issues,
        toAlert: rec.toAlert,
        recovered: rec.recovered,
        suppressed: rec.suppressed,
        delivered,
        deliveryError,
        automationListError,
      }
    }

    // Swipes are serialized rather than coalesced: a check {notify:true} that arrives during a read-only
    // status sweep still gets its own delivering/persisting sweep afterwards.
    function runSweep(opts: { notify: boolean; persist: boolean; source: string }): Promise<SweepSummary> {
      const next = sweepQueue.then(
        () => doSweep(opts),
        () => doSweep(opts),
      )
      sweepQueue = next.catch(() => {})
      return next
    }

    const registrations: Array<{ dispose?: () => void | Promise<void> }> = []
    if (context.tool?.transform) {
      registrations.push(
        await context.tool.transform((editor) => {
          editor.add({
            name: "automation_sentinel_status",
            description: "Read-only control-room status: automations, expected artifacts/watches, active issues, cooldowns and history summary.",
            options: { codemode: true },
            input: { type: "object", properties: { format: { type: "string", enum: ["text", "json"] } }, additionalProperties: false },
            execute: async (input: any) => {
              const summary = await runSweep({ notify: false, persist: false, source: "status" })
              const followups = await followupStatuses()
              if (input?.format === "json") {
                return {
                  content: JSON.stringify({
                    at: summary.at,
                    tz: options.tz,
                    issues: summary.issues,
                    toAlert: summary.toAlert,
                    recovered: summary.recovered,
                    suppressed: summary.suppressed,
                    delivered: summary.delivered,
                    automationListError: summary.automationListError ?? false,
                    automations: summary.automations,
                    watches: summary.watches,
                    active: state?.active ?? {},
                    state: {
                      lastSweepAt: state?.lastSweepAt,
                      lastAlertAt: state?.lastAlertAt,
                      recoveryFailures: state?.recoveryFailures,
                      recoveryRetryAt: state?.recoveryRetryAt,
                    },
                    timer: { intervalMs: options.intervalMs, nextSweepAt },
                    followups,
                  }),
                }
              }
              return { content: formatStatus(summary, options, state, { nextSweepAt, followups }) }
            },
          })
          editor.add({
            name: "automation_sentinel_check",
            description: "Run one sweep now. Persists state/history; notify:true sends a deduped alert to the configured alert session when issues are new or cooldown elapsed.",
            options: { codemode: true },
            input: {
              type: "object",
              properties: { notify: { type: "boolean" }, format: { type: "string", enum: ["text", "json"] } },
              additionalProperties: false,
            },
            execute: async (input: any) => {
              const summary = await runSweep({ notify: input?.notify === true, persist: true, source: "tool" })
              if (input?.format === "json") return { content: JSON.stringify(summary) }
              const lines = [formatStatus(summary, options, state)]
              if (input?.notify === true) lines.push(`delivery attempted=${summary.delivered} newAlerts=${summary.toAlert.length} recovered=${summary.recovered.length}${summary.deliveryError ? ` error=${summary.deliveryError}` : ""}`)
              else lines.push("notify not requested; no alert was sent (pass notify:true to deliver)")
              return { content: lines.join("\n") }
            },
          })
          editor.add({
            name: "automation_sentinel_watch",
            description: "List, add or remove expected-artifact watches persisted in plugin storage. add/remove require confirm:true; tool-added watches must be under the project directory or allowedWatchRoots. Watch reads run in the server process (size/mtime and JSON field equality), never printing file contents. Watch: {id, name?, path, maxAgeMs?, minBytes?, jsonField?, equals?}; equals supports ${today} in the configured timezone.",
            options: { codemode: true },
            input: {
              type: "object",
              properties: {
                action: { type: "string", enum: ["list", "add", "remove"] },
                confirm: { type: "boolean" },
                id: { type: "string" },
                watch: { type: "object" },
              },
              required: ["action"],
              additionalProperties: false,
            },
            execute: async (input: any) => {
              const action = input?.action
              if (action === "add") {
                if (input?.confirm !== true) return { content: "watch add refused: confirm:true is required" }
                const res = validateWatch(input?.watch, env.home, "watch")
                if (!res.ok) return { content: `watch add refused: ${res.error}` }
                if (!(await withinAllowedRoots(res.watch.path))) {
                  return { content: "watch add refused: path is outside the project directory and allowedWatchRoots" }
                }
                if (watches.some((w) => w.id === res.watch.id)) return { content: `watch add refused: id ${res.watch.id} already exists; remove it first` }
                watches.push(res.watch)
                await saveWatches()
                log(`watch_added id=${res.watch.id}`)
                return { content: `watch added: ${res.watch.id}\n` + watches.map((w) => `watch ${w.id} path=${w.path}`).join("\n") }
              }
              if (action === "remove") {
                if (input?.confirm !== true) return { content: "watch remove refused: confirm:true is required" }
                const id = typeof input?.id === "string" ? input.id.trim() : ""
                if (!id) return { content: "watch remove refused: id is required" }
                if (!watches.some((w) => w.id === id)) return { content: `watch remove refused: id ${id} not found` }
                watches = watches.filter((w) => w.id !== id)
                await saveWatches()
                log(`watch_removed id=${id}`)
                return { content: watches.length === 0 ? "watch removed; no watches remain" : `watch removed: ${id}\n` + watches.map((w) => `watch ${w.id} path=${w.path}`).join("\n") }
              }
              return { content: watches.length === 0 ? "no watches configured" : watches.map((w) => `watch ${w.id} name=${JSON.stringify(w.name ?? w.id)} path=${w.path}${w.maxAgeMs !== undefined ? ` maxAgeMs=${w.maxAgeMs}` : ""}${w.minBytes !== undefined ? ` minBytes=${w.minBytes}` : ""}${w.jsonField ? ` jsonField=${w.jsonField} equals=${JSON.stringify(w.equals)}` : ""}`).join("\n") }
            },
          })
          editor.add({
            name: "automation_sentinel_history",
            description: "List recent sentinel transitions from plugin storage (issue, alert, alert-failed, suppressed, recovered); reason/message fields only, no secrets.",
            options: { codemode: true },
            input: {
              type: "object",
              properties: { limit: { type: "number" }, format: { type: "string", enum: ["text", "json"] } },
              additionalProperties: false,
            },
            execute: async (input: any) => {
              const entries = state?.history ?? []
              const rawLimit = input?.limit
              const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), options.maxHistory) : Math.min(20, options.maxHistory)
              const slice = entries.slice(-limit)
              if (input?.format === "json") return { content: JSON.stringify(slice) }
              return { content: formatHistory(slice, limit) }
            },
          })
          editor.add({
            name: "automation_sentinel_followup",
            description:
              "Schedule a one-shot check automation to the configured alert session after delayMinutes (action schedule; requires confirm:true and alertSessionID), or manage the follow-ups this plugin created: action list shows their live state; action cancel {id} and action prune (finished follow-ups only) require confirm:true and only ever delete tracked sentinel follow-ups. Never edits other automations.",
            options: { codemode: true },
            input: {
              type: "object",
              properties: {
                action: { type: "string", enum: ["schedule", "list", "cancel", "prune"] },
                confirm: { type: "boolean" },
                delayMinutes: { type: "number" },
                note: { type: "string" },
                id: { type: "string" },
              },
              additionalProperties: false,
            },
            execute: async (input: any) => {
              const action = input?.action ?? "schedule"
              if (action === "list") {
                let statuses: FollowupStatus[]
                try {
                  statuses = await followupStatuses()
                } catch {
                  return { content: "followup list failed: automation list is unavailable" }
                }
                if (statuses.length === 0) return { content: "no tracked follow-ups (follow-ups created before tracking, or by hand, are not managed)" }
                return {
                  content: statuses
                    .map((f) => `followup ${f.id} state=${f.state} due=${new Date(f.dueAt).toISOString()} status=${f.status ?? "-"}${f.lastOutcome ? ` lastOutcome=${f.lastOutcome}` : ""}`)
                    .join("\n") + "\nuse action cancel {id} or action prune (both confirm:true) to remove finished follow-ups",
                }
              }
              if (action === "cancel" || action === "prune") {
                if (input?.confirm !== true) return { content: `followup ${action} refused: confirm:true is required` }
                let targets: FollowupStatus[]
                try {
                  const statuses = await followupStatuses()
                  if (action === "cancel") {
                    const id = typeof input?.id === "string" ? input.id.trim() : ""
                    if (!id) return { content: "followup cancel refused: id is required" }
                    const tracked = state?.followups?.some((f) => f.id === id)
                    if (!tracked) return { content: `followup cancel refused: ${id} is not a tracked sentinel follow-up; this plugin never deletes other automations` }
                    targets = statuses.filter((f) => f.id === id)
                  } else {
                    targets = prunableFollowups(statuses)
                  }
                } catch {
                  return { content: `followup ${action} refused: automation list is unavailable; nothing was deleted` }
                }
                const results: string[] = []
                for (const target of targets) {
                  if (target.state === "foreign") {
                    results.push(`skipped ${target.id}: the automation no longer matches the tracked follow-up`)
                    continue
                  }
                  if (target.state === "missing") {
                    await saveFollowups((state?.followups ?? []).filter((f) => f.id !== target.id))
                    results.push(`forgotten ${target.id}: its automation no longer exists`)
                    continue
                  }
                  if (!context.experimental?.automation?.delete) {
                    results.push(`failed ${target.id}: automation delete API is unavailable`)
                    continue
                  }
                  try {
                    await context.experimental.automation.delete({ automationID: target.id })
                    await saveFollowups((state?.followups ?? []).filter((f) => f.id !== target.id))
                    log(`followup_deleted id=${target.id}`)
                    results.push(`cancelled ${target.id} (was ${target.state})`)
                  } catch {
                    log(`followup_delete_failed id=${target.id}`)
                    results.push(`failed ${target.id}: automation.delete rejected the request`)
                  }
                }
                if (results.length === 0) return { content: action === "prune" ? "prune: no finished follow-ups to remove" : "followup cancel: nothing to remove" }
                return { content: `${action === "prune" ? "prune" : "followup cancel"}: ${results.join("; ")}` }
              }
              if (action !== "schedule") return { content: "followup refused: action must be schedule, list, cancel or prune" }
              if (input?.confirm !== true) return { content: "follow-up refused: confirm:true is required" }
              if (!options.alertSessionID) return { content: "follow-up refused: alertSessionID is not configured" }
              if (!context.experimental?.automation?.create) return { content: "follow-up refused: automation create API is unavailable" }
              const delay = input?.delayMinutes === undefined ? 10 : input.delayMinutes
              if (typeof delay !== "number" || !Number.isFinite(delay) || delay <= 0 || delay > 1440) return { content: "follow-up refused: delayMinutes must be greater than 0 and at most 1440" }
              const note = typeof input?.note === "string" ? input.note.trim().slice(0, 500) : ""
              const now = Date.now()
              const dueAt = now + delay * 60000
              const at = new Date(dueAt).toISOString()
              const text = `Automation sentinel follow-up: check the current sentinel issues (overdue or failed automations, stale or mismatched artifacts), report what you find, and take only approved action.${note ? ` Note: ${note}` : ""}`
              const name = `Sentinel follow-up ${at.slice(0, 16).replace("T", " ")}Z`
              try {
                const info = await context.experimental.automation.create({
                  name,
                  trigger: { type: "at", at },
                  action: { type: "prompt", prompt: text, to: { session: options.alertSessionID } },
                })
                const id = typeof info?.id === "string" && info.id ? info.id : undefined
                if (id) {
                  const tracked = [...(state?.followups ?? []), { id, name, sessionID: options.alertSessionID, createdAt: now, dueAt }]
                  await saveFollowups(tracked.slice(-MAX_TRACKED_FOLLOWUPS))
                }
                log(`followup_created${id ? "" : " untracked"}`)
                return { content: `Scheduled follow-up ${id ?? "(id unavailable; not tracked for cancel/prune)"} at ${at}; target=alertSession nextDueAt=${typeof info?.nextDueAt === "number" ? new Date(info.nextDueAt).toISOString() : at}\nManage it with automation_sentinel_followup action list|cancel|prune (cancel/prune need confirm:true).` }
              } catch {
                log("followup_failed reason=automation_create")
                return { content: "follow-up failed: automation.create rejected the request (session may be in another project or automations disabled)" }
              }
            },
          })
        }),
      )
    }

    let timer: any
    if (options.intervalMs > 0) {
      const tick = () => {
        nextSweepAt = Date.now() + options.intervalMs
        void runSweep({ notify: true, persist: true, source: "timer" }).catch(() => log("sweep_failed source=timer"))
      }
      nextSweepAt = Date.now() + options.intervalMs
      timer = setInterval(tick, options.intervalMs)
      if (timer && typeof timer.unref === "function") timer.unref()
    }
    log(`active intervalMs=${options.intervalMs} graceMs=${options.graceMs} cooldownMs=${options.cooldownMs} watches=${watches.length} expected=${options.expectedAutomations.length} notify=${options.notify} dryRun=${options.dryRun} alertSession=${options.alertSessionID ? "configured" : "none"}`)

    return async () => {
      if (timer !== undefined) {
        try { clearInterval(timer) } catch {}
        timer = undefined
      }
      for (const registration of registrations) {
        try { await registration.dispose?.() } catch {}
      }
    }
  },
})
