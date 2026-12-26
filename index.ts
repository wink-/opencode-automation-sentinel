// OpenCode V2 server plugin: automation health + expected-artifact watches + deduped alerts + history/follow-up tools.
import { Plugin } from "@opencode/plugin"
import { appendFile, mkdir, readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import * as nodePath from "node:path"
import {
  checkWatch,
  evaluateAutomations,
  formatAlert,
  formatHistory,
  formatStatus,
  parseAutomations,
  reconcile,
  validateOptions,
  validateWatch,
  type AutomationLike,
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

type Ctx = {
  options?: unknown
  location?: { directory?: string }
  experimental?: {
    automation?: {
      list(): Promise<unknown>
      create(input: unknown): Promise<any>
    }
  }
  session?: { prompt(input: { sessionID: string; text: string }): Promise<unknown> }
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  tool?: { transform(callback: (editor: { add(tool: any): void }) => void): Promise<{ dispose?: () => void | Promise<void> }> }
}

type ToolContext = { sessionID?: string; agent?: string }

function asState(raw: unknown): SentinelState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (obj.version !== 1 || !obj.active || typeof obj.active !== "object" || Array.isArray(obj.active)) return undefined
  return {
    version: 1,
    active: obj.active as SentinelState["active"],
    history: Array.isArray(obj.history) ? (obj.history as SentinelState["history"]) : [],
    lastSweepAt: typeof obj.lastSweepAt === "number" ? obj.lastSweepAt : undefined,
    lastAlertAt: typeof obj.lastAlertAt === "number" ? obj.lastAlertAt : undefined,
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

    let state: SentinelState | undefined
    try {
      state = asState(await context.storage.get(STATE_KEY))
    } catch {
      log("state_load_failed")
    }
    let watches: Watch[] | undefined
    try {
      const raw = await context.storage.get(WATCHES_KEY)
      if (Array.isArray(raw)) {
        const parsed: Watch[] = []
        raw.forEach((item, i) => {
          const res = validateWatch(item, env.home, `watches[${i}]`)
          if (res.ok && !parsed.some((w) => w.id === res.watch.id)) parsed.push(res.watch)
        })
        watches = parsed
      }
    } catch {
      log("watches_load_failed")
    }
    watches ??= options.watches.map((w) => ({ ...w }))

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

    async function appendLog(transitions: Array<Record<string, unknown>>, now: number): Promise<void> {
      if (!options.logFile || transitions.length === 0) return
      try {
        await mkdir(nodePath.dirname(options.logFile), { recursive: true })
        const lines = transitions.map((entry) => JSON.stringify({ at: new Date(now).toISOString(), ...entry })).join("\n") + "\n"
        await appendFile(options.logFile, lines, "utf-8")
      } catch {
        log("log_file_write_failed")
      }
    }

    let sweepPromise: Promise<SweepSummary> | undefined

    async function doSweep(opts: { notify: boolean; persist: boolean; source: string }): Promise<SweepSummary> {
      const now = Date.now()
      let automations: AutomationLike[] = []
      let automationListError = false
      try {
        if (!context.experimental?.automation?.list) throw new Error("unavailable")
        automations = parseAutomations(await context.experimental.automation.list())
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
      for (const watch of watches ?? []) {
        const obs = await observeWatch(watch)
        const result = checkWatch(watch, obs, now, options.tz)
        watchStatuses.push(result.status)
        if (result.issue) issues.push(result.issue)
      }
      const deliver = opts.notify && options.notify && !options.dryRun && !!options.alertSessionID
      const trackOnly = !deliver
      const rec = reconcile(state, issues, now, options, trackOnly)
      let delivered = false
      let deliveryError: string | undefined
      if (deliver && (rec.toAlert.length > 0 || rec.recovered.length > 0)) {
        try {
          await context.session!.prompt({ sessionID: options.alertSessionID!, text: formatAlert(issues, rec.recovered, now, options.tz) })
          delivered = true
          log(`alerted issues=${issues.length} new=${rec.toAlert.length} recovered=${rec.recovered.length}`)
        } catch {
          deliveryError = "alert_prompt_failed"
          log("alert_failed reason=prompt_failed")
        }
      }
      if (opts.persist) {
        await saveState(rec.state)
        await appendLog(rec.transitions as any, now)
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

    async function runSweep(opts: { notify: boolean; persist: boolean; source: string }): Promise<SweepSummary> {
      if (sweepPromise) return sweepPromise
      sweepPromise = doSweep(opts).finally(() => {
        sweepPromise = undefined
      })
      return sweepPromise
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
                  }),
                }
              }
              return { content: formatStatus(summary, options, state) }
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
            description: "List, add or remove expected-artifact watches persisted in plugin storage. Watch: {id, name?, path, maxAgeMs?, minBytes?, jsonField?, equals?}; equals supports ${today} in the configured timezone.",
            options: { codemode: true },
            input: {
              type: "object",
              properties: {
                action: { type: "string", enum: ["list", "add", "remove"] },
                id: { type: "string" },
                watch: { type: "object" },
              },
              required: ["action"],
              additionalProperties: false,
            },
            execute: async (input: any) => {
              const action = input?.action
              if (action === "add") {
                const res = validateWatch(input?.watch, env.home, "watch")
                if (!res.ok) return { content: `watch add refused: ${res.error}` }
                const list = watches ?? []
                if (list.some((w) => w.id === res.watch.id)) return { content: `watch add refused: id ${res.watch.id} already exists; remove it first` }
                list.push(res.watch)
                watches = list
                await saveWatches()
                log(`watch_added id=${res.watch.id}`)
                return { content: `watch added: ${res.watch.id}\n` + (watches ?? []).map((w) => `watch ${w.id} path=${w.path}`).join("\n") }
              }
              if (action === "remove") {
                const id = typeof input?.id === "string" ? input.id.trim() : ""
                if (!id) return { content: "watch remove refused: id is required" }
                const list = watches ?? []
                if (!list.some((w) => w.id === id)) return { content: `watch remove refused: id ${id} not found` }
                watches = list.filter((w) => w.id !== id)
                await saveWatches()
                log(`watch_removed id=${id}`)
                return { content: (watches ?? []).length === 0 ? "watch removed; no watches remain" : `watch removed: ${id}\n` + (watches ?? []).map((w) => `watch ${w.id} path=${w.path}`).join("\n") }
              }
              const list = watches ?? []
              return { content: list.length === 0 ? "no watches configured" : list.map((w) => `watch ${w.id} name=${JSON.stringify(w.name ?? w.id)} path=${w.path}${w.maxAgeMs !== undefined ? ` maxAgeMs=${w.maxAgeMs}` : ""}${w.minBytes !== undefined ? ` minBytes=${w.minBytes}` : ""}${w.jsonField ? ` jsonField=${w.jsonField} equals=${JSON.stringify(w.equals)}` : ""}`).join("\n") }
            },
          })
          editor.add({
            name: "automation_sentinel_history",
            description: "List recent sentinel transitions from plugin storage (issue, alert, suppressed, recovered); reason/message fields only, no secrets.",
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
            description: "Schedule a one-shot check automation to the configured alert session after delayMinutes (requires confirm:true and alertSessionID). Creates only an at-trigger prompt automation; never edits other automations.",
            options: { codemode: true },
            input: {
              type: "object",
              properties: {
                confirm: { type: "boolean" },
                delayMinutes: { type: "number" },
                note: { type: "string" },
              },
              required: ["confirm"],
              additionalProperties: false,
            },
            execute: async (input: any) => {
              if (input?.confirm !== true) return { content: "follow-up refused: confirm:true is required" }
              if (!options.alertSessionID) return { content: "follow-up refused: alertSessionID is not configured" }
              if (!context.experimental?.automation?.create) return { content: "follow-up refused: automation create API is unavailable" }
              const delay = input?.delayMinutes === undefined ? 10 : input.delayMinutes
              if (typeof delay !== "number" || !Number.isFinite(delay) || delay <= 0 || delay > 1440) return { content: "follow-up refused: delayMinutes must be between 0 and 1440" }
              const note = typeof input?.note === "string" ? input.note.trim().slice(0, 500) : ""
              const now = Date.now()
              const at = new Date(now + delay * 60000).toISOString()
              const text = `Automation sentinel follow-up: check the current sentinel issues (overdue or failed automations, stale or mismatched artifacts), report what you find, and take only approved action.${note ? ` Note: ${note}` : ""}`
              const name = `Sentinel follow-up ${at.slice(0, 16).replace("T", " ")}Z`
              try {
                const info = await context.experimental.automation.create({
                  name,
                  trigger: { type: "at", at },
                  action: { type: "prompt", prompt: text, to: { session: options.alertSessionID } },
                })
                log("followup_created")
                return { content: `Scheduled follow-up ${info?.id ?? "(id unavailable)"} at ${at}; target=alertSession nextDueAt=${typeof info?.nextDueAt === "number" ? new Date(info.nextDueAt).toISOString() : at}` }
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
      timer = setInterval(() => {
        void runSweep({ notify: true, persist: true, source: "timer" })
      }, options.intervalMs)
      if (timer && typeof timer.unref === "function") timer.unref()
    }
    log(`active intervalMs=${options.intervalMs} graceMs=${options.graceMs} cooldownMs=${options.cooldownMs} watches=${(watches ?? []).length} expected=${options.expectedAutomations.length} notify=${options.notify} dryRun=${options.dryRun} alertSession=${options.alertSessionID ? "configured" : "none"}`)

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
