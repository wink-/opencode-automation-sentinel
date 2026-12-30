import { describe, expect, test } from "bun:test"
import {
  checkWatch,
  classifyFollowups,
  dottedField,
  emptyState,
  evaluateAutomations,
  formatAlert,
  formatHistory,
  formatStatus,
  parseAutomations,
  prunableFollowups,
  reconcile,
  resolveEquals,
  revertDeliveryFailure,
  sanitizeFollowups,
  todayInTz,
  validateOptions,
  validateWatch,
  type Options,
  type Watch,
} from "./logic.ts"

const ENV = { home: "/home/tester" }
const NOW = Date.UTC(2026, 11, 26, 15, 0, 0)
const opts = (extra: Record<string, unknown> = {}): Options => {
  const res = validateOptions({ alertSessionID: "ses_alert", watches: [], ...extra }, ENV)
  if (!res.ok) throw new Error(res.errors.join("; "))
  return res.options
}

describe("options and watch validation", () => {
  test("defaults", () => {
    const res = validateOptions(undefined, ENV)
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.options).toMatchObject({ intervalMs: 60000, graceMs: 300000, notify: true, dryRun: false, cooldownMs: 21600000, tz: "America/New_York", watches: [], expectedAutomations: [], maxHistory: 100, alertDelivery: "queue", allowedWatchRoots: [], maxLogBytes: 5000000 })
  })
  test("strict validation errors", () => {
    const res = validateOptions({
      bogus: 1,
      intervalMs: -1,
      graceMs: "x",
      cooldownMs: NaN,
      notify: "yes",
      dryRun: 1,
      alertSessionID: "",
      tz: "Mars/Olympus",
      maxHistory: 0,
      expectedAutomations: ["a", ""],
      log: "x",
      logFile: "relative",
      alertDelivery: "shout",
    }, ENV)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errors).toContain("bogus: unknown option")
      expect(res.errors).toContain("intervalMs: must be a non-negative number")
      expect(res.errors).toContain("graceMs: must be a non-negative number")
      expect(res.errors).toContain("notify: must be a boolean")
      expect(res.errors).toContain("dryRun: must be a boolean")
      expect(res.errors).toContain("alertSessionID: must be a non-empty string")
      expect(res.errors).toContain("tz: must be a valid IANA time zone")
      expect(res.errors).toContain("maxHistory: must be a positive whole number")
      expect(res.errors).toContain("expectedAutomations: must be an array of non-empty strings")
      expect(res.errors).toContain("logFile: must be absolute or start with ~")
      expect(res.errors).toContain("log: must be a function")
      expect(res.errors).toContain("alertDelivery: must be \"queue\" or \"steer\"")
    }
    expect(validateOptions([], ENV)).toEqual({ ok: false, errors: ["options: must be an object"] })
    const roots = validateOptions({ allowedWatchRoots: ["~/lab", "rel", ""], maxLogBytes: 0 }, ENV)
    expect(roots.ok).toBe(false)
    if (!roots.ok) {
      expect(roots.errors).toContain("allowedWatchRoots[1]: must be absolute or start with ~")
      expect(roots.errors).toContain("allowedWatchRoots[2]: must be a non-empty string")
      expect(roots.errors).toContain("maxLogBytes: must be a positive number")
    }
  })
  test("valid custom options, watch paths, duplicates and strict watch fields", () => {
    const res = validateOptions({ intervalMs: 0, graceMs: 1, cooldownMs: 2, notify: false, dryRun: true, tz: "UTC", maxHistory: 5, logFile: "~/logs/s.jsonl", expectedAutomations: ["a", "a", "b"], watches: [{ id: "w", path: "~/x.json", maxAgeMs: 1000, jsonField: "a.b", equals: "${today}", minBytes: 2 }] }, ENV)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.options).toMatchObject({ intervalMs: 0, notify: false, dryRun: true, tz: "UTC", maxHistory: 5, logFile: "/home/tester/logs/s.jsonl", expectedAutomations: ["a", "b"] })
      expect(res.options.watches[0]).toMatchObject({ id: "w", path: "/home/tester/x.json", maxAgeMs: 1000, jsonField: "a.b", equals: "${today}", minBytes: 2 })
    }
    const dup = validateOptions({ watches: [{ id: "w", path: "/a" }, { id: "w", path: "/b" }] }, ENV)
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.errors[0]).toContain("duplicate id")
    expect(validateWatch({ id: "w", path: "rel" }, "/h", "w")).toMatchObject({ ok: false })
    expect(validateWatch({ id: "w", path: "/x", jsonField: "a" }, "/h", "w")).toMatchObject({ ok: false })
    expect(validateWatch({ id: "w", path: "/x", equals: "a" }, "/h", "w")).toMatchObject({ ok: false })
    expect(validateWatch({ id: "w", path: "/x", maxAgeMs: -1 }, "/h", "w")).toMatchObject({ ok: false })
    expect(validateWatch({ id: "w", path: "/x", extra: 1 }, "/h", "w")).toMatchObject({ ok: false })
    expect(validateWatch({ id: "w", path: "/x", jsonField: "a..b", equals: "x" }, "/h", "w")).toMatchObject({ ok: false })
    expect(validateWatch({ id: "w", path: "/x", jsonField: "a", equals: "x" }, "/h", "w").ok).toBe(true)
    const custom = validateOptions({ alertDelivery: "steer", allowedWatchRoots: ["~/lab/", "/tmp/watch"], maxLogBytes: 1000 }, ENV)
    expect(custom.ok).toBe(true)
    if (custom.ok) expect(custom.options).toMatchObject({ alertDelivery: "steer", allowedWatchRoots: ["/home/tester/lab", "/tmp/watch"], maxLogBytes: 1000 })
  })
})

describe("time and field helpers", () => {
  test("todayInTz respects timezone boundaries and resolveEquals replaces placeholder", () => {
    const t = Date.UTC(2026, 11, 27, 2, 0, 0) // Dec 26 21:00 in New York
    expect(todayInTz("UTC", t)).toBe("2026-12-27")
    expect(todayInTz("America/New_York", t)).toBe("2026-12-26")
    expect(resolveEquals("${today}", "America/New_York", t)).toBe("2026-12-26")
    expect(resolveEquals("v-${today}-${today}", "UTC", t)).toBe("v-2026-12-27-2026-12-27")
  })
  test("dottedField and parseAutomations", () => {
    expect(dottedField({ a: { b: { c: 3 } } }, "a.b.c")).toBe(3)
    expect(dottedField({ a: 1 }, "a.b")).toBeUndefined()
    expect(dottedField(null, "a")).toBeUndefined()
    expect(parseAutomations([{ id: "a" }, "x", null])).toEqual([{ id: "a" }])
    expect(parseAutomations({ data: [{ id: "b" }] })).toEqual([{ id: "b" }])
    expect(parseAutomations({ nope: 1 })).toEqual([])
  })
})

describe("watch checks", () => {
  const w: Watch = { id: "paper", name: "Daily Paper", path: "/data/latest.json", maxAgeMs: 3600000, minBytes: 10, jsonField: "date", equals: "${today}" }
  const ok = { exists: true, isFile: true, size: 100, mtimeMs: NOW - 1000, json: { date: "2026-12-26" } }
  test("healthy JSON date watch passes", () => {
    const r = checkWatch(w, ok, NOW, "UTC")
    expect(r.status.status).toBe("ok")
    expect(r.issue).toBeUndefined()
  })
  test("missing, not-file, read error, too-small, stale, invalid-json, mismatch", () => {
    expect(checkWatch(w, { exists: false }, NOW, "UTC").issue).toMatchObject({ key: "watch:paper:missing", severity: "error" })
    expect(checkWatch({ id: "x" }, { exists: true, isFile: false }, NOW, "UTC").status.status).toBe("not-file")
    expect(checkWatch({ id: "x" }, { exists: true, readError: true }, NOW, "UTC").status.status).toBe("unreadable")
    expect(checkWatch(w, { ...ok, size: 5 }, NOW, "UTC").issue).toMatchObject({ key: "watch:paper:too-small", severity: "warn" })
    expect(checkWatch(w, { ...ok, mtimeMs: NOW - 7200000 }, NOW, "UTC").issue).toMatchObject({ key: "watch:paper:stale" })
    expect(checkWatch(w, { ...ok, jsonError: true }, NOW, "UTC").issue).toMatchObject({ key: "watch:paper:invalid-json" })
    const mismatch = checkWatch(w, { ...ok, json: { date: "2026-12-25" } }, NOW, "UTC")
    expect(mismatch.issue).toMatchObject({ key: "watch:paper:mismatch", severity: "warn" })
    expect(mismatch.issue?.message).toContain("does not match the expected value")
    expect(checkWatch(w, { ...ok, json: {} }, NOW, "UTC").status.status).toBe("mismatch")
  })
})

describe("automation health", () => {
  test("failed, late/skipped, overdue; running and grace suppress overdue; expected checks", () => {
    const o = opts({ graceMs: 60000, expectedAutomations: ["Daily Paper", "Paused one", "missing-one"] })
    const automations = [
      { id: "a1", name: "Daily Paper", status: "active", trigger: { type: "cron" }, nextDueAt: NOW - 120000, lastRunAt: NOW - 3600000, lastOutcome: "failed", runCount: 2 },
      { id: "a2", name: "Running", status: "active", trigger: { type: "cron" }, nextDueAt: NOW - 120000, running: true, runCount: 1 },
      { id: "a3", name: "Skipped", status: "active", trigger: { type: "cron" }, nextDueAt: NOW + 100000, lastOutcome: "skipped", lastRunAt: NOW - 1000, runCount: 3 },
      { id: "a4", name: "Paused one", status: "paused", trigger: { type: "common" } },
    ]
    const { statuses, issues } = evaluateAutomations(automations, o, NOW)
    expect(statuses.map((s) => s.id)).toEqual(["a1", "a2", "a3", "a4"])
    const keys = issues.map((i) => i.key)
    expect(keys).toContain("automation:a1:failed")
    expect(keys).toContain("automation:a1:overdue")
    expect(keys).toContain("automation:a3:skipped")
    expect(keys).not.toContain("automation:a2:overdue:" + String(NOW - 120000))
    expect(keys).toContain("automation:expected:missing-one:missing")
    expect(keys).toContain("automation:a4:not-active")
    expect(issues.every((i) => !JSON.stringify(i).includes("lastOutput"))).toBe(true)
  })
  test("disabled and expired outcomes are flagged with exact reasons; fired and done rows are not overdue", () => {
    const o = opts({ graceMs: 60000 })
    const automations = [
      // OpenCode keeps the past due time on a disabled row so it also reads as overdue; the outcome names the cause.
      { id: "d1", name: "Disabled", status: "active", trigger: { type: "cron" }, nextDueAt: NOW - 120000, lastOutcome: "disabled", lastOutput: "secret output" },
      { id: "e1", name: "Expired", status: "done", trigger: { type: "at" }, lastOutcome: "expired" },
      { id: "f1", name: "Fired", status: "done", trigger: { type: "at" }, lastOutcome: "fired" },
      { id: "p1", name: "Paused failed", status: "paused", trigger: { type: "cron" }, nextDueAt: NOW - 99999999, lastOutcome: "failed" },
    ]
    const { statuses, issues } = evaluateAutomations(automations, o, NOW)
    const byKey = Object.fromEntries(issues.map((i) => [i.key, i]))
    expect(byKey["automation:d1:disabled"]).toMatchObject({ severity: "error" })
    expect(byKey["automation:d1:disabled"].message).toBe('automation "Disabled" (d1) did not run: automations are disabled for its directory')
    expect(byKey["automation:d1:overdue"]).toBeDefined()
    expect(byKey["automation:e1:expired"]).toMatchObject({ severity: "warn" })
    expect(byKey["automation:p1:failed"]).toMatchObject({ severity: "error" })
    expect(Object.keys(byKey).filter((k) => k.startsWith("automation:f1"))).toEqual([])
    expect(Object.keys(byKey).filter((k) => k.startsWith("automation:e1"))).toEqual(["automation:e1:expired"])
    expect(issues.some((i) => i.message.includes("secret output"))).toBe(false)
    expect(statuses.find((s) => s.id === "e1").nextDueAt).toBeUndefined()
  })
})

describe("follow-up tracking helpers", () => {
  const tracked = (id: string, dueAt = NOW + 60000) => ({ id, name: `Sentinel follow-up ${id}`, sessionID: "ses_alert", createdAt: NOW - 1000, dueAt })
  const live = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `Sentinel follow-up ${id}`, status: "active", trigger: { type: "at", at: "x" }, action: { type: "prompt", prompt: "p", to: { session: "ses_alert" } }, ...extra })
  test("classifyFollowups reports pending, overdue, done, paused, missing and foreign; prune selects done/missing only", () => {
    const statuses = classifyFollowups(
      [tracked("a"), tracked("b", NOW - 999999), tracked("c"), tracked("d"), tracked("e"), tracked("f")],
      [live("a"), live("b"), live("c", { status: "done", lastOutcome: "fired" }), live("d", { status: "paused" }), live("f", { name: "Renamed" }), { id: "other", name: "Sentinel follow-up a", status: "done", trigger: { type: "at" }, action: { type: "prompt" } }],
      NOW,
      60000,
    )
    expect(Object.fromEntries(statuses.map((s) => [s.id, s.state]))).toEqual({ a: "pending", b: "overdue", c: "done", d: "paused", e: "missing", f: "foreign" })
    expect(statuses.find((s) => s.id === "c")).toMatchObject({ status: "done", lastOutcome: "fired" })
    expect(prunableFollowups(statuses).map((s) => s.id)).toEqual(["c", "e"])
  })
  test("sanitizeFollowups drops malformed and duplicate records and keeps well-formed ones", () => {
    expect(sanitizeFollowups("x")).toBeUndefined()
    expect(sanitizeFollowups([])).toBeUndefined()
    expect(sanitizeFollowups([null, { id: "a" }, { id: "a", name: "n", sessionID: "s", createdAt: 1, dueAt: 2, extra: 1 }, { id: "a", name: "dup", sessionID: "s", createdAt: 1, dueAt: 2 }])).toEqual([{ id: "a", name: "n", sessionID: "s", createdAt: 1, dueAt: 2 }])
  })
})

describe("reconcile state", () => {
  const issue = (key: string, severity: "warn" | "error" = "error") => ({ key, kind: "watch" as const, severity, id: key.split(":")[1], name: key.split(":")[1], message: `msg ${key}` })
  test("new issue alerts once, then suppresses within cooldown, then re-alerts after cooldown; recovery recorded", () => {
    const o = opts({ cooldownMs: 1000 })
    const first = reconcile(undefined, [issue("watch:a:stale")], 1000, o, false)
    expect(first.toAlert.map((i) => i.key)).toEqual(["watch:a:stale"])
    expect(first.state.active["watch:a:stale"].lastAlertAt).toBe(1000)
    const second = reconcile(first.state, [issue("watch:a:stale")], 1500, o, false)
    expect(second.toAlert).toEqual([])
    expect(second.suppressed).toBe(1)
    const third = reconcile(second.state, [issue("watch:a:stale")], 2100, o, false)
    expect(third.toAlert.map((i) => i.key)).toEqual(["watch:a:stale"])
    const fixed = reconcile(third.state, [], 3000, o, false)
    expect(fixed.recovered.map((i) => i.key)).toEqual(["watch:a:stale"])
    expect(Object.keys(fixed.state.active)).toEqual([])
    expect(fixed.transitions.some((t) => t.type === "recovered")).toBe(true)
  })
  test("trackOnly keeps lastAlertAt null so a later delivering sweep alerts; prev state is not mutated", () => {
    const o = opts({ cooldownMs: 1000 })
    const prev = emptyState()
    const tracked = reconcile(prev, [issue("watch:a:stale")], 1000, o, true)
    expect(tracked.toAlert).toEqual([])
    expect(tracked.state.active["watch:a:stale"].lastAlertAt).toBeNull()
    expect(Object.keys(prev.active)).toEqual([])
    const delivered = reconcile(tracked.state, [issue("watch:a:stale")], 1100, o, false)
    expect(delivered.toAlert.map((i) => i.key)).toEqual(["watch:a:stale"])
    expect(delivered.state.active["watch:a:stale"].lastAlertAt).toBe(1100)
  })
  test("suppressed sweeps add no history entries and history stays bounded to real transitions", () => {
    const o = opts({ cooldownMs: 60000, maxHistory: 10 })
    const first = reconcile(undefined, [issue("watch:a:stale")], 1000, o, false)
    let state = first.state
    for (let i = 0; i < 20; i++) state = reconcile(state, [issue("watch:a:stale")], 2000 + i * 1000, o, false).state
    expect(state.history.map((e) => e.type)).toEqual(["issue", "alert"])
  })
  test("revertDeliveryFailure restores alert timestamps, keeps recovered records, logs alert-failed and backs off", () => {
    const o = opts({ cooldownMs: 60000, intervalMs: 1000 })
    const tracked = reconcile(undefined, [issue("watch:a:stale")], 1000, o, true).state
    const attempted = reconcile(tracked, [issue("watch:a:stale")], 2000, o, false)
    expect(attempted.toAlert.map((i) => i.key)).toEqual(["watch:a:stale"])
    const failed = revertDeliveryFailure(tracked, attempted, 2000, o, "alert_prompt_failed")
    expect(failed.state.active["watch:a:stale"].lastAlertAt).toBeNull()
    expect(failed.state.active["watch:a:stale"].deliveryFailures).toBe(1)
    expect(failed.state.active["watch:a:stale"].retryAfterAt).toBe(3000)
    expect(failed.state.lastAlertAt).toBeUndefined()
    expect(failed.transitions.some((e) => e.type === "alert")).toBe(false)
    expect(failed.transitions.some((e) => e.type === "alert-failed")).toBe(true)
    const early = reconcile(failed.state, [issue("watch:a:stale")], 2500, o, false)
    expect(early.toAlert).toEqual([])
    expect(early.suppressed).toBe(1)
    const retry = reconcile(failed.state, [issue("watch:a:stale")], 3000, o, false)
    expect(retry.toAlert.map((i) => i.key)).toEqual(["watch:a:stale"])
    // A recovery whose alert fails is restored for the next sweep instead of being lost.
    const recoverAttempt = reconcile(retry.state, [], 4000, o, false)
    expect(recoverAttempt.recovered.map((i) => i.key)).toEqual(["watch:a:stale"])
    const recoverFailed = revertDeliveryFailure(retry.state, recoverAttempt, 4000, o, "alert_prompt_failed")
    expect(Object.keys(recoverFailed.state.active)).toEqual(["watch:a:stale"])
    expect(recoverFailed.transitions.some((e) => e.type === "recovered")).toBe(false)
    const recoverRetry = reconcile(recoverFailed.state, [], 5000, o, false)
    expect(recoverRetry.recovered.map((i) => i.key)).toEqual(["watch:a:stale"])
  })
  test("a failed recovery-only alert backs off and records alert-failed instead of retrying every sweep", () => {
    const o = opts({ cooldownMs: 60000, intervalMs: 1000 })
    const alerting = reconcile(undefined, [issue("watch:a:stale")], 1000, o, false)
    const recovered = reconcile(alerting.state, [], 2000, o, false)
    expect(recovered.recovered.map((i) => i.key)).toEqual(["watch:a:stale"])
    const failed = revertDeliveryFailure(alerting.state, recovered, 2000, o, "alert_prompt_failed")
    expect(failed.state.recoveryFailures).toBe(1)
    expect(failed.state.recoveryRetryAt).toBe(3000)
    expect(Object.keys(failed.state.active)).toEqual(["watch:a:stale"])
    expect(failed.transitions.some((e) => e.type === "alert-failed" && e.key === "watch:a:stale")).toBe(true)
    const early = reconcile(failed.state, [], 2500, o, false)
    expect(early.recovered).toEqual([])
    expect(Object.keys(early.state.active)).toEqual(["watch:a:stale"])
    const retry = reconcile(failed.state, [], 3000, o, false)
    expect(retry.recovered.map((i) => i.key)).toEqual(["watch:a:stale"])
  })
  test("history is capped at maxHistory", () => {
    const o = opts({ maxHistory: 3, cooldownMs: 1 })
    let state = undefined
    for (let i = 0; i < 5; i++) state = reconcile(state, [issue(`watch:a:${i % 2 ? "stale" : "missing"}`)], 100 + i * 10, o, false).state
    expect((state?.history.length ?? 0) <= 3).toBe(true)
  })
})

describe("formatting", () => {
  test("formatAlert lists issues/recovered and says no action was taken", () => {
    const text = formatAlert([{ key: "k", kind: "automation", severity: "error", id: "a1", name: "Paper", message: 'automation "Paper" is overdue' }], [{ key: "w", kind: "watch", severity: "warn", id: "w1", name: "Watch", message: "recovered: was stale" }], NOW, "UTC")
    expect(text).toContain("1 active issue(s), 1 recovered")
    expect(text).toContain("[error] automation \"Paper\" is overdue")
    expect(text).toContain("Recovered:\n- Watch (w1)")
    expect(text).toContain("no action was taken")
  })
  test("formatStatus and formatHistory", () => {
    const o = opts({})
    const summary = {
      at: NOW,
      automations: [{ id: "a1", name: "Paper", status: "active", triggerType: "cron", nextDueAt: NOW + 1000, lastRunAt: NOW - 1000, lastOutcome: "failed", runCount: 1, running: false }],
      watches: [{ id: "w", name: "W", path: "/x", status: "stale" as const, reason: "old" }],
      issues: [{ key: "k", kind: "automation" as const, severity: "error" as const, id: "a1", name: "Paper", message: "failed" }],
      toAlert: [],
      recovered: [],
      suppressed: 0,
      delivered: false,
    }
    const text = formatStatus(summary, o, { version: 1, active: {}, history: [{ at: NOW, type: "issue", key: "k" }], lastAlertAt: NOW })
    expect(text).toContain("issues=1 errors=1 warnings=0")
    expect(text).toContain("issue [error] automation a1: failed")
    expect(text).toContain("automation a1 name=\"Paper\" status=active")
    expect(text).toContain("watch w name=\"W\" status=stale")
    expect(text).toContain("historyEntries=1")
    expect(formatHistory([], 5)).toBe("history empty")
    expect(formatHistory([{ at: NOW, type: "alert", key: "k", message: "m" }], 5)).toContain("alert k m")
    expect(formatHistory([{ at: NOW, type: "alert", key: "a" }, { at: NOW, type: "alert", key: "b" }], 1)).not.toContain("alert a")
    expect(formatHistory([null as any, { at: NOW, type: "alert", key: "ok" }], 5)).toContain("alert ok")
  })
  test("formatStatus adds sweep, timer, delivery and follow-up context", () => {
    const o = opts({})
    const base = { at: NOW, automations: [], watches: [], issues: [], toAlert: [], recovered: [], suppressed: 0, delivered: false }
    const plain = formatStatus(base, o, { version: 1, active: {}, history: [], lastSweepAt: NOW - 5000, lastAlertAt: NOW - 60000 })
    expect(plain).toContain(`sweep lastPersisted=${new Date(NOW - 5000).toISOString()} (5s ago) timer=intervalMs=60000 next=-`)
    expect(plain).toContain(`delivery mode=on lastAlertAt=${new Date(NOW - 60000).toISOString()} pendingAlerts=0 backoff=0 nextRetry=- recoveryRetry=-`)
    expect(plain).not.toContain("followups tracked=")
    const off = formatStatus(base, { ...o, intervalMs: 0 }, undefined, { nextSweepAt: NOW + 1, followups: [] })
    expect(off).toContain("sweep lastPersisted=- timer=off")
    expect(off).toContain("followups tracked=0 pending=0 overdue=0 done=0 paused=0 missing=0 foreign=0")
  })
})
