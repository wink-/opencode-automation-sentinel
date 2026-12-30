// Pure logic for the automation sentinel: options, watch checks, issue detection, dedupe/cooldown,
// alert formatting and status/history formatting. No OpenCode imports, no network, no secrets.

export type Severity = "error" | "warn"

export type Watch = {
  id: string
  name?: string
  path: string
  maxAgeMs?: number
  jsonField?: string
  equals?: string
  minBytes?: number
}

export type Options = {
  intervalMs: number
  graceMs: number
  alertSessionID?: string
  notify: boolean
  dryRun: boolean
  cooldownMs: number
  tz: string
  watches: Watch[]
  expectedAutomations: string[]
  maxHistory: number
  alertDelivery: "queue" | "steer"
  allowedWatchRoots: string[]
  maxLogBytes: number
  logFile?: string
  log?: (line: string, fields?: Record<string, unknown>) => void
}

export type Validation = { ok: true; options: Options } | { ok: false; errors: string[] }

export type AutomationLike = {
  id?: string
  name?: string
  status?: string
  trigger?: { type?: string }
  tz?: string
  nextDueAt?: number
  lastRunAt?: number
  lastOutcome?: string
  lastOutput?: string
  runCount?: number
  running?: boolean
  expires?: number
  sessionID?: string
  action?: unknown
}

export type Issue = {
  key: string
  kind: "automation" | "watch" | "sentinel"
  severity: Severity
  id: string
  name: string
  message: string
}

export type WatchObservation = {
  exists: boolean
  isFile?: boolean
  size?: number
  mtimeMs?: number
  json?: unknown
  jsonError?: boolean
  readError?: boolean
}

export type WatchStatus = {
  id: string
  name: string
  path: string
  status: "ok" | "missing" | "not-file" | "too-small" | "stale" | "invalid-json" | "mismatch" | "unreadable"
  reason?: string
  size?: number
  mtimeMs?: number
}

export type AutomationStatus = {
  id: string
  name: string
  status: string
  triggerType: string
  nextDueAt?: number
  lastRunAt?: number
  lastOutcome?: string
  runCount: number
  running: boolean
}

export type AlertRecord = {
  key: string
  kind: Issue["kind"]
  severity: Severity
  id: string
  name: string
  message: string
  firstSeenAt: number
  lastSeenAt: number
  lastAlertAt: number | null
  deliveryFailures?: number
  retryAfterAt?: number
}

export type HistoryEntry = {
  at: number
  type: "issue" | "alert" | "alert-failed" | "recovered" | "suppressed"
  key: string
  severity?: Severity
  id?: string
  name?: string
  message?: string
}

/** A one-shot follow-up automation this plugin created, so only those can ever be cancelled or pruned. */
export type FollowupRecord = {
  id: string
  name: string
  sessionID: string
  createdAt: number
  dueAt: number
}

export type FollowupState = "pending" | "overdue" | "done" | "paused" | "missing" | "foreign"

export type FollowupStatus = {
  id: string
  name: string
  sessionID: string
  createdAt: number
  dueAt: number
  state: FollowupState
  status?: string
  lastOutcome?: string
}

export type SentinelState = {
  version: 1
  active: Record<string, AlertRecord>
  history: HistoryEntry[]
  lastSweepAt?: number
  lastAlertAt?: number
  recoveryFailures?: number
  recoveryRetryAt?: number
  followups?: FollowupRecord[]
}

export type ReconcileResult = {
  state: SentinelState
  toAlert: Issue[]
  recovered: Issue[]
  suppressed: number
  transitions: HistoryEntry[]
}

export type SweepSummary = {
  at: number
  automations: AutomationStatus[]
  watches: WatchStatus[]
  issues: Issue[]
  toAlert: Issue[]
  recovered: Issue[]
  suppressed: number
  delivered: boolean
  deliveryError?: string
  automationListError?: boolean
}

export const OPTION_KEYS = [
  "intervalMs",
  "graceMs",
  "alertSessionID",
  "notify",
  "dryRun",
  "cooldownMs",
  "tz",
  "watches",
  "expectedAutomations",
  "maxHistory",
  "alertDelivery",
  "allowedWatchRoots",
  "maxLogBytes",
  "logFile",
  "log",
] as const

export const WATCH_KEYS = ["id", "name", "path", "maxAgeMs", "jsonField", "equals", "minBytes"] as const

export const DEFAULTS = {
  intervalMs: 60000,
  graceMs: 300000,
  notify: true,
  dryRun: false,
  cooldownMs: 21600000,
  tz: "America/New_York",
  maxHistory: 100,
  alertDelivery: "queue",
  maxLogBytes: 5_000_000,
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const nonNeg = (v: unknown): v is number => finite(v) && v >= 0
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== ""

function expandPath(input: string, home: string): string {
  const trimmed = input.trim()
  if (trimmed === "~" || trimmed.startsWith("~/")) return home.replace(/\/+$/, "") + trimmed.slice(1)
  return trimmed
}

function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date())
    return true
  } catch {
    return false
  }
}

export function todayInTz(tz: string, now: number): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now))
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ""
  return `${get("year")}-${get("month")}-${get("day")}`
}

export function validateWatch(raw: unknown, home: string, where: string): { ok: true; watch: Watch } | { ok: false; error: string } {
  if (!isObject(raw)) return { ok: false, error: `${where}: must be an object` }
  for (const key of Object.keys(raw)) if (!(WATCH_KEYS as readonly string[]).includes(key)) return { ok: false, error: `${where}: unknown key ${JSON.stringify(key)}` }
  if (!nonEmpty(raw.id)) return { ok: false, error: `${where}.id: must be a non-empty string` }
  if (raw.name !== undefined && typeof raw.name !== "string") return { ok: false, error: `${where}.name: must be a string` }
  if (!nonEmpty(raw.path)) return { ok: false, error: `${where}.path: must be a non-empty path` }
  const path = expandPath(raw.path as string, home)
  if (!path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path)) return { ok: false, error: `${where}.path: must be absolute or start with ~` }
  const watch: Watch = { id: raw.id.trim(), path }
  if (raw.name !== undefined) watch.name = (raw.name as string).trim()
  for (const key of ["maxAgeMs", "minBytes"] as const) {
    if (raw[key] !== undefined) {
      if (!nonNeg(raw[key])) return { ok: false, error: `${where}.${key}: must be a non-negative number` }
      watch[key] = raw[key] as number
    }
  }
  if (raw.jsonField !== undefined) {
    if (!nonEmpty(raw.jsonField) || !/^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/.test(raw.jsonField as string)) return { ok: false, error: `${where}.jsonField: must be a dotted field path` }
    watch.jsonField = raw.jsonField
  }
  if (raw.equals !== undefined) {
    if (typeof raw.equals !== "string") return { ok: false, error: `${where}.equals: must be a string` }
    watch.equals = raw.equals
  }
  if (watch.jsonField !== undefined && watch.equals === undefined) return { ok: false, error: `${where}: jsonField requires equals` }
  if (watch.equals !== undefined && watch.jsonField === undefined) return { ok: false, error: `${where}: equals requires jsonField` }
  return { ok: true, watch }
}

export function validateOptions(raw: unknown, env: { home: string }): Validation {
  if (raw === undefined) raw = {}
  if (!isObject(raw)) return { ok: false, errors: ["options: must be an object"] }
  const errors: string[] = []
  for (const key of Object.keys(raw)) if (!(OPTION_KEYS as readonly string[]).includes(key)) errors.push(`${key}: unknown option`)
  const options: Options = {
    ...DEFAULTS,
    watches: [],
    expectedAutomations: [],
    allowedWatchRoots: [],
  }
  for (const key of ["intervalMs", "graceMs", "cooldownMs"] as const) {
    if (raw[key] !== undefined) {
      if (!nonNeg(raw[key])) errors.push(`${key}: must be a non-negative number`)
      else options[key] = raw[key] as number
    }
  }
  if (raw.notify !== undefined) {
    if (typeof raw.notify !== "boolean") errors.push("notify: must be a boolean")
    else options.notify = raw.notify
  }
  if (raw.dryRun !== undefined) {
    if (typeof raw.dryRun !== "boolean") errors.push("dryRun: must be a boolean")
    else options.dryRun = raw.dryRun
  }
  if (raw.alertSessionID !== undefined) {
    if (!nonEmpty(raw.alertSessionID)) errors.push("alertSessionID: must be a non-empty string")
    else options.alertSessionID = (raw.alertSessionID as string).trim()
  }
  if (raw.tz !== undefined) {
    if (!nonEmpty(raw.tz) || !validTz(raw.tz)) errors.push("tz: must be a valid IANA time zone")
    else options.tz = (raw.tz as string).trim()
  }
  if (raw.maxHistory !== undefined) {
    if (!finite(raw.maxHistory) || !Number.isInteger(raw.maxHistory) || raw.maxHistory <= 0) errors.push("maxHistory: must be a positive whole number")
    else options.maxHistory = raw.maxHistory as number
  }
  if (raw.alertDelivery !== undefined) {
    if (raw.alertDelivery !== "queue" && raw.alertDelivery !== "steer") errors.push("alertDelivery: must be \"queue\" or \"steer\"")
    else options.alertDelivery = raw.alertDelivery
  }
  if (raw.allowedWatchRoots !== undefined) {
    if (!Array.isArray(raw.allowedWatchRoots)) errors.push("allowedWatchRoots: must be an array of paths")
    else {
      const roots: string[] = []
      raw.allowedWatchRoots.forEach((item, i) => {
        if (!nonEmpty(item)) { errors.push(`allowedWatchRoots[${i}]: must be a non-empty string`); return }
        const p = expandPath(item as string, env.home)
        if (!p.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(p)) errors.push(`allowedWatchRoots[${i}]: must be absolute or start with ~`)
        else roots.push(p.replace(/\/+$/, "") || "/")
      })
      if (roots.length > 0) options.allowedWatchRoots = [...new Set(roots)]
    }
  }
  if (raw.maxLogBytes !== undefined) {
    if (!finite(raw.maxLogBytes) || raw.maxLogBytes <= 0) errors.push("maxLogBytes: must be a positive number")
    else options.maxLogBytes = Math.floor(raw.maxLogBytes)
  }
  if (raw.logFile !== undefined) {
    if (!nonEmpty(raw.logFile)) errors.push("logFile: must be a non-empty path")
    else {
      const p = expandPath(raw.logFile as string, env.home)
      if (!p.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(p)) errors.push("logFile: must be absolute or start with ~")
      else options.logFile = p
    }
  }
  if (raw.log !== undefined) {
    if (typeof raw.log !== "function") errors.push("log: must be a function")
    else options.log = raw.log as Options["log"]
  }
  if (raw.watches !== undefined) {
    if (!Array.isArray(raw.watches)) errors.push("watches: must be an array")
    else {
      const ids = new Set<string>()
      raw.watches.forEach((item, i) => {
        const res = validateWatch(item, env.home, `watches[${i}]`)
        if (!res.ok) errors.push(res.error)
        else if (ids.has(res.watch.id)) errors.push(`watches[${i}].id: duplicate id ${JSON.stringify(res.watch.id)}`)
        else {
          ids.add(res.watch.id)
          options.watches.push(res.watch)
        }
      })
    }
  }
  if (raw.expectedAutomations !== undefined) {
    if (!Array.isArray(raw.expectedAutomations) || !raw.expectedAutomations.every(nonEmpty)) errors.push("expectedAutomations: must be an array of non-empty strings")
    else options.expectedAutomations = [...new Set((raw.expectedAutomations as string[]).map((s) => s.trim()))]
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, options }
}

export function parseAutomations(raw: unknown): AutomationLike[] {
  if (Array.isArray(raw)) return raw.filter(isObject) as AutomationLike[]
  if (isObject(raw) && Array.isArray(raw.data)) return raw.data.filter(isObject) as AutomationLike[]
  return []
}

export function dottedField(value: unknown, field: string): unknown {
  let current: any = value
  for (const part of field.split(".")) {
    if (current === null || typeof current !== "object" || !(part in current)) return undefined
    current = current[part]
  }
  return current
}

export function resolveEquals(template: string, tz: string, now: number): string {
  return template.replaceAll("${today}", todayInTz(tz, now))
}

export function checkWatch(watch: Watch, obs: WatchObservation, now: number, tz: string): { status: WatchStatus; issue?: Issue } {
  const name = watch.name ?? watch.id
  const base = { id: watch.id, name, path: watch.path }
  if (obs.readError) {
    const status: WatchStatus = { ...base, status: "unreadable", reason: "read error" }
    return { status, issue: { key: `watch:${watch.id}:unreadable`, kind: "watch", severity: "warn", id: watch.id, name, message: `watch "${name}" could not be read` } }
  }
  if (!obs.exists) {
    const status: WatchStatus = { ...base, status: "missing", reason: "file does not exist" }
    return { status, issue: { key: `watch:${watch.id}:missing`, kind: "watch", severity: "error", id: watch.id, name, message: `watch "${name}" is missing` } }
  }
  if (obs.isFile === false) {
    const status: WatchStatus = { ...base, status: "not-file", reason: "not a regular file" }
    return { status, issue: { key: `watch:${watch.id}:not-file`, kind: "watch", severity: "error", id: watch.id, name, message: `watch "${name}" is not a regular file` } }
  }
  if (watch.minBytes !== undefined && obs.size !== undefined && obs.size < watch.minBytes) {
    const status: WatchStatus = { ...base, status: "too-small", reason: `size ${obs.size} below minimum ${watch.minBytes}`, size: obs.size, mtimeMs: obs.mtimeMs }
    return { status, issue: { key: `watch:${watch.id}:too-small`, kind: "watch", severity: "warn", id: watch.id, name, message: `watch "${name}" is too small (${obs.size} bytes; minimum ${watch.minBytes})` } }
  }
  if (watch.maxAgeMs !== undefined && obs.mtimeMs !== undefined) {
    const age = now - obs.mtimeMs
    if (age > watch.maxAgeMs) {
      const minutes = Math.round(age / 60000)
      const limit = Math.round(watch.maxAgeMs / 60000)
      const status: WatchStatus = { ...base, status: "stale", reason: `last modified ${minutes} min ago; maximum ${limit} min`, size: obs.size, mtimeMs: obs.mtimeMs }
      return { status, issue: { key: `watch:${watch.id}:stale`, kind: "watch", severity: "warn", id: watch.id, name, message: `watch "${name}" is stale (modified ${minutes} min ago; maximum ${limit} min)` } }
    }
  }
  if (watch.jsonField !== undefined && watch.equals !== undefined) {
    if (obs.jsonError) {
      const status: WatchStatus = { ...base, status: "invalid-json", reason: "JSON parse failed", size: obs.size, mtimeMs: obs.mtimeMs }
      return { status, issue: { key: `watch:${watch.id}:invalid-json`, kind: "watch", severity: "warn", id: watch.id, name, message: `watch "${name}" is not valid JSON` } }
    }
    const actual = dottedField(obs.json, watch.jsonField)
    const expected = resolveEquals(watch.equals, tz, now)
    if (typeof actual !== "string" || actual !== expected) {
      const status: WatchStatus = { ...base, status: "mismatch", reason: `field ${watch.jsonField} does not match the expected value`, size: obs.size, mtimeMs: obs.mtimeMs }
      return { status, issue: { key: `watch:${watch.id}:mismatch`, kind: "watch", severity: "warn", id: watch.id, name, message: `watch "${name}" field ${watch.jsonField} does not match the expected value` } }
    }
  }
  return { status: { ...base, status: "ok", size: obs.size, mtimeMs: obs.mtimeMs } }
}

export function evaluateAutomations(automations: AutomationLike[], options: Options, now: number): { statuses: AutomationStatus[]; issues: Issue[] } {
  const statuses: AutomationStatus[] = []
  const issues: Issue[] = []
  const byId = new Map<string, AutomationLike>()
  for (const item of automations) {
    if (typeof item.id !== "string" || !item.id) continue
    byId.set(item.id, item)
    const id = item.id
    const name = typeof item.name === "string" && item.name ? item.name : id
    const status = typeof item.status === "string" ? item.status : "unknown"
    const running = item.running === true
    statuses.push({
      id,
      name,
      status,
      triggerType: item.trigger?.type ?? "unknown",
      nextDueAt: typeof item.nextDueAt === "number" ? item.nextDueAt : undefined,
      lastRunAt: typeof item.lastRunAt === "number" ? item.lastRunAt : undefined,
      lastOutcome: typeof item.lastOutcome === "string" ? item.lastOutcome : undefined,
      runCount: typeof item.runCount === "number" ? item.runCount : 0,
      running,
    })
    if (item.lastOutcome === "failed") {
      issues.push({ key: `automation:${id}:failed`, kind: "automation", severity: "error", id, name, message: `automation "${name}" (${id}) last run failed${typeof item.lastRunAt === "number" ? ` at ${new Date(item.lastRunAt).toISOString()}` : ""}` })
    } else if (item.lastOutcome === "late" || item.lastOutcome === "skipped") {
      issues.push({ key: `automation:${id}:${item.lastOutcome}`, kind: "automation", severity: "warn", id, name, message: `automation "${name}" (${id}) last run was ${item.lastOutcome}` })
    } else if (item.lastOutcome === "disabled") {
      // OpenCode keeps the due time and retries hourly, so the run is not happening at all until automations are re-enabled.
      issues.push({ key: `automation:${id}:disabled`, kind: "automation", severity: "error", id, name, message: `automation "${name}" (${id}) did not run: automations are disabled for its directory` })
    } else if (item.lastOutcome === "expired") {
      // A due slot dropped for good because the automation expired before it could run.
      issues.push({ key: `automation:${id}:expired`, kind: "automation", severity: "warn", id, name, message: `automation "${name}" (${id}) last run was expired (a due run was dropped after its expiry)` })
    }
    if (status === "active" && !running && typeof item.nextDueAt === "number" && item.nextDueAt + options.graceMs < now) {
      const overdueMin = Math.round((now - item.nextDueAt) / 60000)
      issues.push({ key: `automation:${id}:overdue`, kind: "automation", severity: "error", id, name, message: `automation "${name}" (${id}) is overdue by ${overdueMin} min (due ${new Date(item.nextDueAt).toISOString()})` })
    }
  }
  for (const ref of options.expectedAutomations) {
    const match = byId.get(ref) ?? [...byId.values()].find((a) => a.name === ref)
    if (!match || !match.id) {
      issues.push({ key: `automation:expected:${ref}:missing`, kind: "automation", severity: "error", id: ref, name: ref, message: `expected automation "${ref}" was not found` })
    } else if (match.status !== "active") {
      issues.push({ key: `automation:${match.id}:not-active`, kind: "automation", severity: "warn", id: match.id, name: typeof match.name === "string" ? match.name : match.id, message: `expected automation "${ref}" is ${match.status ?? "inactive"}, not active` })
    }
  }
  return { statuses, issues }
}

export function emptyState(): SentinelState {
  return { version: 1, active: {}, history: [] }
}

/** Bounded follow-up tracking: the oldest records are dropped first. */
export const MAX_TRACKED_FOLLOWUPS = 200

/**
 * Compare tracked follow-ups with the live automation list. `foreign` marks an id whose live record no longer
 * looks like the follow-up we created (name, at-trigger, prompt action); those are never deleted by this plugin.
 */
export function classifyFollowups(tracked: FollowupRecord[], automations: AutomationLike[], now: number, graceMs: number): FollowupStatus[] {
  const byId = new Map<string, AutomationLike>()
  for (const item of automations) if (typeof item.id === "string" && item.id) byId.set(item.id, item)
  return tracked.map((record) => {
    const base = { id: record.id, name: record.name, sessionID: record.sessionID, createdAt: record.createdAt, dueAt: record.dueAt }
    const live = byId.get(record.id)
    if (!live) return { ...base, state: "missing" }
    const action = live.action as { type?: unknown } | undefined
    const ours = live.name === record.name && live.trigger?.type === "at" && action?.type === "prompt"
    if (!ours) return { ...base, state: "foreign", status: typeof live.status === "string" ? live.status : undefined }
    const status = typeof live.status === "string" ? live.status : "unknown"
    const lastOutcome = typeof live.lastOutcome === "string" ? live.lastOutcome : undefined
    let state: FollowupState = "pending"
    if (status === "done") state = "done"
    else if (status !== "active") state = "paused"
    else if (record.dueAt + graceMs < now) state = "overdue"
    return { ...base, state, status, lastOutcome }
  })
}

/** Follow-ups safe to delete or forget: finished ones and records whose automation is already gone. */
export function prunableFollowups(statuses: FollowupStatus[]): FollowupStatus[] {
  return statuses.filter((s) => s.state === "done" || s.state === "missing")
}

export function sanitizeFollowups(raw: unknown): FollowupRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: FollowupRecord[] = []
  for (const item of raw) {
    if (!isObject(item) || typeof item.id !== "string" || !item.id || typeof item.name !== "string" || typeof item.sessionID !== "string") continue
    if (!finite(item.createdAt) || !finite(item.dueAt)) continue
    if (out.some((f) => f.id === item.id)) continue
    out.push({ id: item.id, name: item.name, sessionID: item.sessionID, createdAt: item.createdAt, dueAt: item.dueAt })
  }
  return out.length > 0 ? out : undefined
}

export function reconcile(prev: SentinelState | undefined, issues: Issue[], now: number, options: Options, trackOnly: boolean): ReconcileResult {
  const state: SentinelState = prev
    ? {
        ...prev,
        active: Object.fromEntries(Object.entries(prev.active).map(([key, record]) => [key, { ...record }])),
        history: [...prev.history],
      }
    : emptyState()
  const current = new Map(issues.map((issue) => [issue.key, issue]))
  const transitions: HistoryEntry[] = []
  const toAlert: Issue[] = []
  let suppressed = 0
  for (const issue of issues) {
    const existing = state.active[issue.key]
    if (!existing) {
      state.active[issue.key] = {
        key: issue.key,
        kind: issue.kind,
        severity: issue.severity,
        id: issue.id,
        name: issue.name,
        message: issue.message,
        firstSeenAt: now,
        lastSeenAt: now,
        lastAlertAt: null,
      }
      transitions.push({ at: now, type: "issue", key: issue.key, severity: issue.severity, id: issue.id, name: issue.name, message: issue.message })
    } else {
      existing.severity = issue.severity
      existing.message = issue.message
      existing.name = issue.name
      existing.lastSeenAt = now
    }
    const record = state.active[issue.key]
    const retryReady = record.retryAfterAt === undefined || now >= record.retryAfterAt
    const due = (record.lastAlertAt === null || now - record.lastAlertAt >= options.cooldownMs) && retryReady
    if (due && !trackOnly) {
      record.lastAlertAt = now
      record.deliveryFailures = 0
      delete record.retryAfterAt
      state.lastAlertAt = now
      toAlert.push(issue)
      transitions.push({ at: now, type: "alert", key: issue.key, severity: issue.severity, id: issue.id, name: issue.name, message: issue.message })
    } else if (due && trackOnly) {
      // Keep lastAlertAt null so the next delivering sweep alerts; no history alert entry for track-only.
    } else {
      suppressed += 1
    }
  }
  const recovered: Issue[] = []
  // If delivering a recovery alert failed, hold the recovery until its backoff expires so every sweep
  // does not retry the same prompt.
  const recoveryBlocked = typeof state.recoveryRetryAt === "number" && now < state.recoveryRetryAt
  if (!recoveryBlocked) {
    for (const [key, record] of Object.entries(state.active)) {
      if (current.has(key)) continue
      delete state.active[key]
      const issue: Issue = { key, kind: record.kind, severity: record.severity, id: record.id, name: record.name, message: `recovered: ${record.message}` }
      recovered.push(issue)
      transitions.push({ at: now, type: "recovered", key, severity: record.severity, id: record.id, name: record.name, message: issue.message })
    }
  }
  state.lastSweepAt = now
  if (transitions.length > 0) {
    state.history.push(...transitions)
    if (state.history.length > options.maxHistory) state.history = state.history.slice(-options.maxHistory)
  }
  return { state, toAlert, recovered, suppressed, transitions }
}

/**
 * Roll back a delivering sweep whose alert prompt failed: restore the previous alert timestamps and
 * active records, replace `alert` transitions with `alert-failed`, and schedule a retry with exponential
 * backoff (base = intervalMs, capped at cooldownMs). Returns the state to persist and the log transitions.
 */
export function revertDeliveryFailure(
  prev: SentinelState | undefined,
  rec: ReconcileResult,
  now: number,
  options: Options,
  reason: string,
): { state: SentinelState; transitions: HistoryEntry[] } {
  const next: SentinelState = {
    ...rec.state,
    active: Object.fromEntries(Object.entries(rec.state.active).map(([key, record]) => [key, { ...record }])),
  }
  const prevActive = prev?.active ?? {}
  const failedKeys = new Set(rec.toAlert.map((issue) => issue.key))
  const recoveredKeys = new Set(rec.recovered.map((issue) => issue.key))
  const base = Math.max(1000, options.intervalMs)
  const cap = options.cooldownMs > 0 ? options.cooldownMs : 60000
  for (const issue of rec.toAlert) {
    const record = next.active[issue.key]
    if (!record) continue
    const before = prevActive[issue.key]
    record.lastAlertAt = before ? before.lastAlertAt : null
    const failures = (before?.deliveryFailures ?? 0) + 1
    record.deliveryFailures = failures
    record.retryAfterAt = now + Math.min(cap, base * 2 ** Math.min(failures - 1, 20))
  }
  for (const issue of rec.recovered) {
    const before = prevActive[issue.key]
    if (before) next.active[issue.key] = { ...before }
  }
  next.lastAlertAt = prev?.lastAlertAt
  const transitions: HistoryEntry[] = rec.transitions.filter((entry) => {
    if (entry.type === "alert" && failedKeys.has(entry.key)) return false
    if (entry.type === "recovered" && recoveredKeys.has(entry.key)) return false
    return true
  })
  for (const issue of rec.toAlert) {
    transitions.push({ at: now, type: "alert-failed", key: issue.key, severity: issue.severity, id: issue.id, name: issue.name, message: `alert delivery failed (${reason})` })
  }
  if (rec.recovered.length > 0) {
    const failures = (prev?.recoveryFailures ?? 0) + 1
    next.recoveryFailures = failures
    next.recoveryRetryAt = now + Math.min(cap, base * 2 ** Math.min(failures - 1, 20))
    for (const issue of rec.recovered) {
      transitions.push({ at: now, type: "alert-failed", key: issue.key, severity: issue.severity, id: issue.id, name: issue.name, message: `recovery alert delivery failed (${reason})` })
    }
  }
  const baseHistory = Array.isArray(prev?.history) ? prev!.history : []
  next.history = [...baseHistory, ...transitions]
  if (next.history.length > options.maxHistory) next.history = next.history.slice(-options.maxHistory)
  return { state: next, transitions }
}

export function formatAlert(issues: Issue[], recovered: Issue[], now: number, tz: string): string {
  const stamp = new Date(now).toISOString()
  const lines = [`Automation sentinel ${stamp} (${tz}): ${issues.length} active issue(s), ${recovered.length} recovered.`]
  for (const issue of issues) lines.push(`- [${issue.severity}] ${issue.message}`)
  if (recovered.length > 0) {
    lines.push("Recovered:")
    for (const item of recovered) lines.push(`- ${item.name} (${item.id})`)
  }
  lines.push("Read-only check; no action was taken. Run automation_sentinel_status for details or automation_sentinel_followup to schedule a check.")
  return lines.join("\n")
}

/** Live (non-persisted) context for the status view: when the timer next fires and the follow-up overview. */
export type StatusRuntime = { nextSweepAt?: number; followups?: FollowupStatus[] }

const isoOr = (at: number | undefined) => (typeof at === "number" && Number.isFinite(at) ? new Date(at).toISOString() : "-")
const ago = (now: number, at: number) => `${Math.max(0, Math.round((now - at) / 1000))}s ago`

export function formatStatus(summary: SweepSummary, options: Options, state: SentinelState | undefined, runtime: StatusRuntime = {}): string {
  const bySeverity = (sev: Severity) => summary.issues.filter((i) => i.severity === sev).length
  const lines = [
    `automation-sentinel at=${new Date(summary.at).toISOString()} tz=${options.tz} issues=${summary.issues.length} errors=${bySeverity("error")} warnings=${bySeverity("warn")} recovered=${summary.recovered.length} suppressed=${summary.suppressed} delivered=${summary.delivered}${summary.deliveryError ? ` deliveryError=${summary.deliveryError}` : ""}`,
    `automations=${summary.automations.length} watches=${summary.watches.length} expected=${options.expectedAutomations.length} intervalMs=${options.intervalMs} graceMs=${options.graceMs} cooldownMs=${options.cooldownMs} dryRun=${options.dryRun} notify=${options.notify}`,
  ]
  if (summary.automationListError) lines.push("automationList=unavailable")
  for (const issue of summary.issues) lines.push(`issue [${issue.severity}] ${issue.kind} ${issue.id}: ${issue.message}`)
  if (summary.recovered.length > 0) for (const r of summary.recovered) lines.push(`recovered ${r.kind} ${r.id}: ${r.message}`)
  for (const a of summary.automations) {
    lines.push(`automation ${a.id} name=${JSON.stringify(a.name)} status=${a.status} trigger=${a.triggerType} running=${a.running} runCount=${a.runCount} nextDue=${a.nextDueAt ? new Date(a.nextDueAt).toISOString() : "-"} lastOutcome=${a.lastOutcome ?? "-"} lastRun=${a.lastRunAt ? new Date(a.lastRunAt).toISOString() : "-"}`)
  }
  for (const w of summary.watches) {
    lines.push(`watch ${w.id} name=${JSON.stringify(w.name)} status=${w.status}${w.reason ? ` reason=${JSON.stringify(w.reason)}` : ""}${w.size !== undefined ? ` size=${w.size}` : ""}${w.mtimeMs !== undefined ? ` mtime=${new Date(w.mtimeMs).toISOString()}` : ""}`)
  }
  if (state?.history?.length) lines.push(`historyEntries=${state.history.length} lastAlertAt=${isoOr(state.lastAlertAt)}`)
  // Control-room context: how fresh the persisted view is, when the timer next fires, and whether alerts are
  // waiting on a delivery retry rather than a cooldown.
  const active = Object.values(state?.active ?? {})
  const pending = active.filter((r) => r.lastAlertAt === null).length
  const backoff = active.filter((r) => typeof r.retryAfterAt === "number").length
  const nextRetry = active.map((r) => r.retryAfterAt).filter((v): v is number => typeof v === "number").sort((a, b) => a - b)[0]
  const timer = options.intervalMs > 0 ? `intervalMs=${options.intervalMs} next=${isoOr(runtime.nextSweepAt)}` : "off"
  lines.push(`sweep lastPersisted=${typeof state?.lastSweepAt === "number" ? `${new Date(state.lastSweepAt).toISOString()} (${ago(summary.at, state.lastSweepAt)})` : "-"} timer=${timer}`)
  lines.push(`delivery mode=${options.dryRun ? "dryRun" : options.notify && options.alertSessionID ? "on" : "off"} lastAlertAt=${isoOr(state?.lastAlertAt)} pendingAlerts=${pending} backoff=${backoff} nextRetry=${isoOr(nextRetry)} recoveryRetry=${isoOr(state?.recoveryRetryAt)}`)
  if (runtime.followups) {
    const count = (s: FollowupState) => runtime.followups!.filter((f) => f.state === s).length
    lines.push(`followups tracked=${runtime.followups.length} pending=${count("pending")} overdue=${count("overdue")} done=${count("done")} paused=${count("paused")} missing=${count("missing")} foreign=${count("foreign")}`)
    for (const f of runtime.followups) lines.push(`followup ${f.id} state=${f.state} due=${new Date(f.dueAt).toISOString()} status=${f.status ?? "-"}${f.lastOutcome ? ` lastOutcome=${f.lastOutcome}` : ""}`)
  }
  return lines.join("\n")
}

export function formatHistory(entries: HistoryEntry[], limit: number): string {
  const valid = (Array.isArray(entries) ? entries : []).filter((e) => e && typeof e === "object" && typeof e.at === "number" && typeof e.type === "string" && typeof e.key === "string")
  const slice = valid.slice(-Math.max(0, limit))
  if (slice.length === 0) return "history empty"
  return slice.map((e) => `${new Date(e.at).toISOString()} ${e.type} ${e.key}${e.message ? ` ${e.message}` : ""}`).join("\n")
}
