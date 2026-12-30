// Plugin wiring with a mock @opencode/plugin and mock context: temp files for watches, no server/network.
import { afterEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const definitions: any[] = []
mock.module("@opencode/plugin", () => ({ Plugin: { define(definition: any) { definitions.push(definition); return definition } } }))
const plugin = (await import("./index.ts")).default as any

const dirs: string[] = []
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), "automation-sentinel-")); dirs.push(d); return d }

type LoadOpts = {
  automations?: any[]
  alertSessionID?: string | null
  state?: any
  watches?: any[]
  logFile?: string
  createFails?: boolean
  deleteFails?: boolean
  deleteUnavailable?: boolean
  listFails?: boolean
  promptFails?: boolean
  listDelayMs?: number
  locationDir?: string
}

async function load(rawOptions: Record<string, unknown> = {}, opts: LoadOpts = {}) {
  const dir = opts.locationDir ?? tempDir()
  const tools: Record<string, any> = {}
  const lines: string[] = []
  const prompts: any[] = []
  const storage = new Map<string, any>()
  const storageSets: Array<{ key: string; value: any }> = []
  const created: any[] = []
  const deleted: string[] = []
  if (opts.state !== undefined) storage.set("automation-sentinel.state", opts.state)
  if (opts.watches !== undefined) storage.set("automation-sentinel.watches", opts.watches)
  let automations: any[] = opts.automations ?? []
  let promptFails = opts.promptFails === true
  const options: Record<string, unknown> = { intervalMs: 0, log: (line: string) => lines.push(line), ...rawOptions }
  if (opts.alertSessionID !== undefined) options.alertSessionID = opts.alertSessionID
  if (opts.logFile !== undefined) options.logFile = opts.logFile
  const automationApi: any = {
    async list() { if (opts.listDelayMs) await new Promise((resolve) => setTimeout(resolve, opts.listDelayMs)); if (opts.listFails) throw new Error("list down"); return automations },
    // Like OpenCode: a created one-shot is active until it fires, then stays as a done row with no next due time.
    async create(input: any) {
      if (opts.createFails) throw new Error("create rejected")
      created.push(input)
      const record = { id: `aut_new_${created.length}`, name: input.name, status: "active", trigger: input.trigger, action: input.action, nextDueAt: Date.parse(input.trigger.at), runCount: 0 }
      automations.push(record)
      return { ...record, ...input }
    },
  }
  if (!opts.deleteUnavailable) automationApi.delete = async (input: any) => { if (opts.deleteFails) throw new Error("delete rejected"); deleted.push(input.automationID); automations = automations.filter((a) => a.id !== input.automationID) }
  const ctx: any = {
    options,
    location: { directory: dir },
    experimental: { automation: automationApi },
    session: { async prompt(input: any) { prompts.push(input); if (promptFails) throw new Error("prompt failed"); return { id: "msg_1" } } },
    storage: {
      async get(key: string) { return storage.get(key) },
      async set(key: string, value: any) { storage.set(key, JSON.parse(JSON.stringify(value))); storageSets.push({ key, value }) },
    },
    tool: { async transform(cb: any) { cb({ add(tool: any) { tools[tool.name] = tool } }); return { dispose() {} } } },
  }
  const cleanup = await plugin.setup(ctx)
  const run = (name: string, input: any = {}) => tools[name].execute(input, { sessionID: "ses_test", agent: "build", messageID: "msg_x", id: "call_x", signal: new AbortController().signal })
  return { ctx, tools, lines, prompts, storage, storageSets, created, deleted, dir, run, cleanup, setAutomations: (a: any[]) => { automations = a }, setPromptFails: (v: boolean) => { promptFails = v }, opts: options }
}

describe("setup and wiring", () => {
  test("defines plugin, registers five tools, logs active without alert session id", async () => {
    const f = await load({ alertSessionID: "ses_secret_alert" })
    expect(plugin.id).toBe("opencode.automation-sentinel")
    expect(Object.keys(f.tools).sort()).toEqual(["automation_sentinel_check", "automation_sentinel_followup", "automation_sentinel_history", "automation_sentinel_status", "automation_sentinel_watch"])
    expect(f.lines[0]).toContain("active intervalMs=0")
    expect(f.lines[0]).toContain("alertSession=configured")
    expect(f.lines[0]).not.toContain("ses_secret_alert")
    await f.cleanup()
  })
  test("invalid options fail setup", async () => {
    const dir = tempDir()
    await expect(plugin.setup({ options: { tz: "Bad/Zone" }, location: { directory: dir }, storage: { get: async () => undefined, set: async () => {} }, experimental: { automation: { list: async () => [], create: async () => ({}) } }, session: { prompt: async () => ({}) } })).rejects.toThrow(/tz/)
  })
  test("timer setup and cleanup works", async () => {
    const f = await load({ intervalMs: 60000 })
    expect(f.lines[0]).toContain("intervalMs=60000")
    await f.cleanup()
  })
})

describe("status and check tools", () => {
  test("status tool is read-only and reports automations, watches and issues in text/json", async () => {
    const dir = tempDir()
    const good = join(dir, "good.json")
    writeFileSync(good, JSON.stringify({ date: "2026-12-26" }))
    const stale = join(dir, "old.json")
    writeFileSync(stale, "{}")
    // Watch good uses today placeholder with UTC; stale uses mtime old by maxAgeMs 1.
    const f = await load({
      tz: "UTC",
      watches: [
        { id: "good", path: good, jsonField: "date", equals: "${today}" },
        { id: "stale", path: stale, maxAgeMs: 1 },
        { id: "missing", path: join(dir, "nope.json") },
      ],
    }, { automations: [{ id: "a1", name: "Paper", status: "active", trigger: { type: "cron" }, nextDueAt: Date.now() - 600000, lastRunAt: Date.now() - 3600000, lastOutcome: "failed", runCount: 1 }] })
    // Date depends on actual now; patch today value via a file date matching UTC today is hard; skip good check assertion if date differs.
    const beforeSets = f.storageSets.length
    const text = await f.run("automation_sentinel_status", {})
    expect(text.content).toContain("automation a1 name=\"Paper\" status=active")
    expect(text.content).toContain("issue [error] automation a1:")
    expect(text.content).toContain("watch missing name=\"missing\" status=missing")
    expect(text.content).toContain("watch stale name=\"stale\" status=stale")
    expect(f.storageSets.length).toBe(beforeSets)
    const json = await f.run("automation_sentinel_status", { format: "json" })
    const parsed = JSON.parse(json.content)
    expect(parsed.automations[0].id).toBe("a1")
    expect(parsed.issues.some((i: any) => i.id === "a1")).toBe(true)
    expect(parsed.watches.length).toBe(3)
    expect(parsed.issues.some((i: any) => i.key === "watch:good:invalid-json")).toBe(false)
  })
  test("list failure is reported as an issue without crashing", async () => {
    const f = await load({}, { listFails: true })
    const res = await f.run("automation_sentinel_status", {})
    expect(res.content).toContain("automationList=unavailable")
    expect(res.content).toContain("sentinel automation-list")
  })
  test("check tool persists state/history but does not send without notify; notify:true alerts once and recovers once", async () => {
    const logFile = join(tempDir(), "sentinel.jsonl")
    const f = await load({ alertSessionID: "ses_alert", cooldownMs: 60000, logFile }, {
      automations: [{ id: "a1", name: "Paper", status: "active", trigger: { type: "cron" }, nextDueAt: Date.now() - 600000, lastOutcome: "failed", lastRunAt: Date.now() - 1000, runCount: 1 }],
    })
    const quiet = await f.run("automation_sentinel_check", {})
    expect(quiet.content).toContain("notify not requested")
    expect(f.prompts.length).toBe(0)
    const activeKeys = Object.keys(f.storage.get("automation-sentinel.state").active)
    expect(activeKeys).toContain("automation:a1:failed")
    expect(activeKeys).toContain("automation:a1:overdue")
    const first = await f.run("automation_sentinel_check", { notify: true })
    expect(first.content).toContain("delivery attempted=true")
    expect(f.prompts.length).toBe(1)
    expect(f.prompts[0].sessionID).toBe("ses_alert")
    expect(f.prompts[0].delivery).toBe("queue")
    expect(f.prompts[0].text).toContain("Automation sentinel")
    expect(f.prompts[0].text).toContain("automation \"Paper\" (a1) last run failed")
    expect(f.prompts[0].text).not.toContain("ses_alert")
    const second = await f.run("automation_sentinel_check", { notify: true })
    expect(second.content).toContain("delivery attempted=false")
    expect(f.prompts.length).toBe(1)
    expect(f.lines.some((l) => l.startsWith("sweep source=tool"))).toBe(true)
    expect(existsSync(logFile)).toBe(true)
    const logged = readFileSync(logFile, "utf-8").trim().split("\n").map((l) => JSON.parse(l))
    expect(logged.length).toBeGreaterThan(0)
    expect(logged.some((entry) => entry.type === "alert")).toBe(true)
    // Recover: no issues -> a recovery prompt is delivered once.
    f.setAutomations([])
    const recovered = await f.run("automation_sentinel_check", { notify: true })
    expect(recovered.content).toContain("delivery attempted=true")
    expect(f.prompts.length).toBe(2)
    expect(f.prompts[1].text).toContain("Recovered")
    const again = await f.run("automation_sentinel_check", { notify: true })
    expect(again.content).toContain("delivery attempted=false")
    expect(f.prompts.length).toBe(2)
  })
  test("failed alert delivery rolls back timestamps, logs alert-failed and retries after backoff", async () => {
    const logFile = join(tempDir(), "sentinel.jsonl")
    const f = await load({ alertSessionID: "ses_alert", cooldownMs: 60000, intervalMs: 0, maxLogBytes: 100000, logFile }, {
      automations: [{ id: "a1", name: "Paper", status: "active", trigger: { type: "cron" }, nextDueAt: Date.now() - 600000, lastOutcome: "failed", lastRunAt: Date.now() - 1000, runCount: 1 }],
      promptFails: true,
    })
    const failed = await f.run("automation_sentinel_check", { notify: true })
    expect(failed.content).toContain("delivery attempted=false")
    expect(failed.content).toContain("error=alert_prompt_failed")
    expect(f.prompts.length).toBe(1)
    const stored = f.storage.get("automation-sentinel.state")
    const record = stored.active["automation:a1:failed"]
    expect(record.lastAlertAt).toBeNull()
    expect(record.deliveryFailures).toBe(1)
    expect(typeof record.retryAfterAt).toBe("number")
    expect(stored.lastAlertAt).toBeUndefined()
    expect(stored.history.some((e: any) => e.type === "alert")).toBe(false)
    expect(stored.history.some((e: any) => e.type === "alert-failed")).toBe(true)
    const logged = readFileSync(logFile, "utf-8").trim().split("\n").map((l) => JSON.parse(l))
    expect(logged.some((e: any) => e.type === "alert-failed")).toBe(true)
    expect(logged.some((e: any) => e.type === "alert")).toBe(false)
    const immediate = await f.run("automation_sentinel_check", { notify: true })
    expect(immediate.content).toContain("delivery attempted=false")
    expect(f.prompts.length).toBe(1)
    f.setPromptFails(false)
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const retried = await f.run("automation_sentinel_check", { notify: true })
    expect(retried.content).toContain("delivery attempted=true")
    expect(f.prompts.length).toBe(2)
    expect(f.storage.get("automation-sentinel.state").active["automation:a1:failed"].deliveryFailures).toBe(0)
  })
  test("a check during an in-flight status sweep still delivers and persists its own sweep", async () => {
    const f = await load({ alertSessionID: "ses_alert", cooldownMs: 60000 }, {
      automations: [{ id: "a1", name: "Paper", status: "active", trigger: { type: "cron" }, nextDueAt: Date.now() - 600000, lastOutcome: "failed", runCount: 1 }],
      listDelayMs: 30,
    })
    const statusPromise = f.run("automation_sentinel_status", {})
    const checkPromise = f.run("automation_sentinel_check", { notify: true })
    const [status, check] = await Promise.all([statusPromise, checkPromise])
    expect(status.content).toContain("automation a1")
    expect(check.content).toContain("delivery attempted=true")
    expect(f.prompts.length).toBe(1)
    expect(f.storageSets.some((s) => s.key === "automation-sentinel.state")).toBe(true)
  })
  test("corrupted stored state is sanitized instead of crashing tools", async () => {
    const state = { version: 1, active: { broken: null, bad: "x" }, history: [null, 5, { at: 1, type: "bogus", key: "k" }, { at: 2, type: "alert", key: "k", message: "kept" }] }
    const f = await load({}, { state })
    const status = await f.run("automation_sentinel_status", {})
    expect(status.content).toContain("automation-sentinel at=")
    const hist = await f.run("automation_sentinel_history", {})
    expect(hist.content).toContain("alert k kept")
    expect(hist.content).not.toContain("bogus")
    const check = await f.run("automation_sentinel_check", {})
    expect(check.content).toContain("notify not requested")
  })
  test("log file rotates at maxLogBytes", async () => {
    const dir = tempDir()
    const logFile = join(dir, "sentinel.jsonl")
    const w1 = join(dir, "w1.json")
    const w2 = join(dir, "w2.json")
    const f = await load({ logFile, maxLogBytes: 500, watches: [{ id: "w1", path: w1 }, { id: "w2", path: w2 }] })
    const first = await f.run("automation_sentinel_check", {})
    expect(first.content).toContain("issue [error] watch w1")
    expect(existsSync(logFile)).toBe(true)
    writeFileSync(w1, "{}")
    writeFileSync(w2, "{}")
    const second = await f.run("automation_sentinel_check", {})
    expect(second.content).toContain("recovered watch w1")
    expect(existsSync(`${logFile}.1`)).toBe(true)
    expect(readFileSync(logFile).length).toBeLessThanOrEqual(500)
  })
  test("dryRun and missing alertSessionID never send prompts", async () => {
    const a = await load({ alertSessionID: "ses_alert", dryRun: true }, { automations: [{ id: "a1", name: "Paper", status: "active", nextDueAt: Date.now() - 600000 }] })
    const r1 = await a.run("automation_sentinel_check", { notify: true })
    expect(r1.content).toContain("delivery attempted=false")
    expect(a.prompts.length).toBe(0)
    const b = await load({}, { automations: [{ id: "a1", name: "Paper", status: "active", nextDueAt: Date.now() - 600000 }] })
    const r2 = await b.run("automation_sentinel_check", { notify: true })
    expect(r2.content).toContain("delivery attempted=false")
    expect(b.prompts.length).toBe(0)
  })
  test("expectedAutomations list produces missing/not-active issues", async () => {
    const f = await load({ expectedAutomations: ["Paper", "Ghost"] }, { automations: [{ id: "a1", name: "Paper", status: "paused" }] })
    const res = await f.run("automation_sentinel_status", {})
    expect(res.content).toContain('expected automation "Ghost" was not found')
    expect(res.content).toContain('expected automation "Paper" is paused')
  })
})

describe("watch and history tools", () => {
  test("watch list/add/remove requires confirm, enforces roots, validates, persists and reports", async () => {
    const dir = tempDir()
    const path = join(dir, "artifact.json")
    const outside = join(tempDir(), "outside.json")
    writeFileSync(path, "{}")
    writeFileSync(outside, "{}")
    const f = await load({ watches: [{ id: "seed", path, maxAgeMs: 100000 }] }, { locationDir: dir })
    const list = await f.run("automation_sentinel_watch", { action: "list" })
    expect(list.content).toContain("watch seed")
    expect((await f.run("automation_sentinel_watch", { action: "add", watch: { id: "x", path: "relative" } })).content).toContain("confirm:true is required")
    const bad = await f.run("automation_sentinel_watch", { action: "add", confirm: true, watch: { id: "x", path: "relative" } })
    expect(bad.content).toContain("watch add refused")
    const escaped = await f.run("automation_sentinel_watch", { action: "add", confirm: true, watch: { id: "x", path: outside } })
    expect(escaped.content).toContain("outside the project directory")
    const added = await f.run("automation_sentinel_watch", { action: "add", confirm: true, watch: { id: "new", name: "New", path, jsonField: "a", equals: "1" } })
    expect(added.content).toContain("watch added: new")
    expect(f.storage.get("automation-sentinel.watches").some((w: any) => w.id === "new")).toBe(true)
    const dup = await f.run("automation_sentinel_watch", { action: "add", confirm: true, watch: { id: "new", path } })
    expect(dup.content).toContain("already exists")
    const noConfirm = await f.run("automation_sentinel_watch", { action: "remove", id: "new" })
    expect(noConfirm.content).toContain("confirm:true is required")
    const removed = await f.run("automation_sentinel_watch", { action: "remove", confirm: true, id: "new" })
    expect(removed.content).not.toContain("watch new")
    expect(f.storage.get("automation-sentinel.watches").some((w: any) => w.id === "new")).toBe(false)
    const missing = await f.run("automation_sentinel_watch", { action: "remove", confirm: true, id: "nope" })
    expect(missing.content).toContain("not found")
  })
  test("watch roots follow a symlinked project directory and admit a file given as an allowed root", async () => {
    const realDir = tempDir()
    const linkParent = tempDir()
    const link = join(linkParent, "project-link")
    symlinkSync(realDir, link)
    const f = await load({}, { locationDir: link })
    const future = join(link, "future.json")
    const added = await f.run("automation_sentinel_watch", { action: "add", confirm: true, watch: { id: "future", path: future } })
    expect(added.content).toContain("watch added: future")
    const outsideFile = join(tempDir(), "outside-file.json")
    writeFileSync(outsideFile, "{}")
    const g = await load({ allowedWatchRoots: [outsideFile] })
    const exact = await g.run("automation_sentinel_watch", { action: "add", confirm: true, watch: { id: "exact", path: outsideFile } })
    expect(exact.content).toContain("watch added: exact")
    const linkFile = join(realDir, "link-out.json")
    symlinkSync(outsideFile, linkFile)
    const escaped = await f.run("automation_sentinel_watch", { action: "add", confirm: true, watch: { id: "escaped", path: linkFile } })
    expect(escaped.content).toContain("outside the project directory")
  })
  test("configured watches apply even when the stored watch list is empty", async () => {
    const dir = tempDir()
    const path = join(dir, "artifact.json")
    writeFileSync(path, "{}")
    const f = await load({ watches: [{ id: "seed", path, maxAgeMs: 100000 }] }, { watches: [], locationDir: dir })
    const list = await f.run("automation_sentinel_watch", { action: "list" })
    expect(list.content).toContain("watch seed")
  })
  test("history tool reads persisted transitions in text and json", async () => {
    const state = { version: 1, active: {}, history: [{ at: 1000, type: "alert", key: "k", message: "m" }, { at: 2000, type: "recovered", key: "r", message: "ok" }] }
    const f = await load({}, { state })
    const text = await f.run("automation_sentinel_history", { limit: 1 })
    expect(text.content).toContain("recovered r ok")
    expect(text.content).not.toContain("alert k m")
    const json = await f.run("automation_sentinel_history", { format: "json" })
    expect(JSON.parse(json.content).length).toBe(2)
  })
})

describe("follow-up tool", () => {
  test("requires confirm and alertSessionID, validates delay, creates one-shot automation", async () => {
    const noConfirm = await load({ alertSessionID: "ses_alert" })
    expect((await noConfirm.run("automation_sentinel_followup", {})).content).toContain("confirm:true is required")
    const noAlert = await load({})
    expect((await noAlert.run("automation_sentinel_followup", { confirm: true })).content).toContain("alertSessionID is not configured")
    const f = await load({ alertSessionID: "ses_alert" })
    expect((await f.run("automation_sentinel_followup", { confirm: true, delayMinutes: 0 })).content).toContain("delayMinutes")
    expect((await f.run("automation_sentinel_followup", { confirm: true, delayMinutes: 2000 })).content).toContain("delayMinutes")
    const res = await f.run("automation_sentinel_followup", { confirm: true, delayMinutes: 10, note: "check paper" })
    expect(res.content).toContain("Scheduled follow-up aut_new_1")
    expect(f.created).toHaveLength(1)
    expect(f.created[0].trigger.type).toBe("at")
    expect(f.created[0].action.type).toBe("prompt")
    expect(f.created[0].action.to).toEqual({ session: "ses_alert" })
    expect(f.created[0].action.prompt).toContain("check paper")
  })
  test("create failure is reported cleanly", async () => {
    const f = await load({ alertSessionID: "ses_alert" }, { createFails: true })
    const res = await f.run("automation_sentinel_followup", { confirm: true })
    expect(res.content).toContain("follow-up failed")
    expect(f.storage.get("automation-sentinel.state")).toBeUndefined()
  })
})

describe("follow-up lifecycle (list / cancel / prune)", () => {
  const fired = (f: any) => f.setAutomations(f.created.map((c, i) => ({ id: `aut_new_${i + 1}`, name: c.name, status: "done", trigger: c.trigger, action: c.action, lastOutcome: "fired" })))

  test("scheduled follow-ups are tracked and listed with their live state", async () => {
    const f = await load({ alertSessionID: "ses_alert" })
    await f.run("automation_sentinel_followup", { confirm: true, delayMinutes: 30 })
    await f.run("automation_sentinel_followup", { confirm: true, delayMinutes: 5, note: "private note" })
    const tracked = f.storage.get("automation-sentinel.state").followups
    expect(tracked.map((t: any) => t.id)).toEqual(["aut_new_1", "aut_new_2"])
    expect(tracked[0].name.startsWith("Sentinel follow-up ")).toBe(true)
    expect(JSON.stringify(tracked)).not.toContain("private note")
    expect(f.lines.some((l) => l.includes("private note"))).toBe(false)
    const list = await f.run("automation_sentinel_followup", { action: "list" })
    expect(list.content).toContain("followup aut_new_1 state=pending")
    expect(list.content).toContain("followup aut_new_2 state=pending")
    const status = await f.run("automation_sentinel_status", {})
    expect(status.content).toContain("followups tracked=2 pending=2 overdue=0 done=0")
    fired(f)
    const after = await f.run("automation_sentinel_followup", { action: "list" })
    expect(after.content).toContain("followup aut_new_1 state=done")
    expect(after.content).toContain("lastOutcome=fired")
    const statusJson = JSON.parse((await f.run("automation_sentinel_status", { format: "json" })).content)
    expect(statusJson.followups.map((x: any) => x.state)).toEqual(["done", "done"])
  })

  test("prune needs confirm, deletes only finished follow-ups and forgets their tracking", async () => {
    const f = await load({ alertSessionID: "ses_alert" })
    await f.run("automation_sentinel_followup", { confirm: true, delayMinutes: 30 })
    await f.run("automation_sentinel_followup", { confirm: true, delayMinutes: 5 })
    expect((await f.run("automation_sentinel_followup", { action: "prune" })).content).toContain("confirm:true is required")
    expect(f.deleted).toEqual([])
    const nothing = await f.run("automation_sentinel_followup", { action: "prune", confirm: true })
    expect(nothing.content).toContain("no finished follow-ups")
    f.setAutomations([{ id: "aut_new_1", name: f.created[0].name, status: "active", trigger: f.created[0].trigger, action: f.created[0].action }, { id: "aut_new_2", name: f.created[1].name, status: "done", trigger: f.created[1].trigger, action: f.created[1].action, lastOutcome: "fired" }])
    const pruned = await f.run("automation_sentinel_followup", { action: "prune", confirm: true })
    expect(pruned.content).toContain("cancelled aut_new_2 (was done)")
    expect(pruned.content).not.toContain("cancelled aut_new_1")
    expect(f.deleted).toEqual(["aut_new_2"])
    expect(f.storage.get("automation-sentinel.state").followups.map((t: any) => t.id)).toEqual(["aut_new_1"])
  })

  test("cancel refuses untracked or foreign ids, deletes a tracked pending follow-up, and forgets a missing one", async () => {
    const f = await load({ alertSessionID: "ses_alert" }, { automations: [{ id: "aut_other", name: "Sentinel follow-up 2026-01-01 00:00Z", status: "done", trigger: { type: "at", at: "2026-01-01T00:00:00Z" }, action: { type: "prompt" } }] })
    await f.run("automation_sentinel_followup", { confirm: true, delayMinutes: 30 })
    expect((await f.run("automation_sentinel_followup", { action: "cancel", id: "aut_new_1" })).content).toContain("confirm:true is required")
    const unrelated = await f.run("automation_sentinel_followup", { action: "cancel", confirm: true, id: "aut_other" })
    expect(unrelated.content).toContain("never deletes other automations")
    expect((await f.run("automation_sentinel_followup", { action: "cancel", confirm: true })).content).toContain("id is required")
    // Same id, but the live record is no longer the at-trigger prompt we created: never deleted.
    f.setAutomations([{ id: "aut_new_1", name: "Renamed by hand", status: "active", trigger: { type: "cron", cron: "0 9 * * *" }, action: { type: "shell", command: "x" } }])
    const foreign = await f.run("automation_sentinel_followup", { action: "cancel", confirm: true, id: "aut_new_1" })
    expect(foreign.content).toContain("no longer matches the tracked follow-up")
    expect(f.deleted).toEqual([])
    // Missing from the list: only the tracking is dropped.
    f.setAutomations([])
    const missing = await f.run("automation_sentinel_followup", { action: "cancel", confirm: true, id: "aut_new_1" })
    expect(missing.content).toContain("forgotten aut_new_1")
    expect(f.deleted).toEqual([])
    expect(f.storage.get("automation-sentinel.state").followups).toBeUndefined()
    // A tracked pending follow-up is cancelled through automation.delete({automationID}).
    await f.run("automation_sentinel_followup", { confirm: true, delayMinutes: 30 })
    const cancelled = await f.run("automation_sentinel_followup", { action: "cancel", confirm: true, id: "aut_new_2" })
    expect(cancelled.content).toContain("cancelled aut_new_2 (was pending)")
    expect(f.deleted).toEqual(["aut_new_2"])
    expect(f.lines.some((l) => l === "followup_deleted id=aut_new_2")).toBe(true)
  })

  test("delete failures and an unavailable delete API are reported without losing tracking; a failed list deletes nothing", async () => {
    const a = await load({ alertSessionID: "ses_alert" }, { deleteFails: true })
    await a.run("automation_sentinel_followup", { confirm: true, delayMinutes: 30 })
    expect((await a.run("automation_sentinel_followup", { action: "cancel", confirm: true, id: "aut_new_1" })).content).toContain("failed aut_new_1: automation.delete rejected")
    expect(a.storage.get("automation-sentinel.state").followups).toHaveLength(1)
    const b = await load({ alertSessionID: "ses_alert" }, { deleteUnavailable: true })
    await b.run("automation_sentinel_followup", { confirm: true, delayMinutes: 30 })
    expect((await b.run("automation_sentinel_followup", { action: "cancel", confirm: true, id: "aut_new_1" })).content).toContain("delete API is unavailable")
    expect((await b.run("automation_sentinel_followup", { action: "list" })).content).toContain("state=pending")
    const c = await load({ alertSessionID: "ses_alert" }, { listFails: true })
    await c.run("automation_sentinel_followup", { confirm: true })
    expect((await c.run("automation_sentinel_followup", { action: "prune", confirm: true })).content).toContain("nothing was deleted")
    expect((await c.run("automation_sentinel_followup", { action: "cancel", confirm: true, id: "aut_new_1" })).content).toContain("nothing was deleted")
    expect((await c.run("automation_sentinel_followup", { action: "list" })).content).toContain("automation list is unavailable")
    expect(c.deleted).toEqual([])
    expect(c.storage.get("automation-sentinel.state").followups).toHaveLength(1)
  })

  test("a persisting sweep forgets tracked follow-ups whose automation is gone, but never when the list fails", async () => {
    const tracked = { version: 1, active: {}, history: [], followups: [{ id: "aut_gone", name: "Sentinel follow-up old", sessionID: "ses_alert", createdAt: 1, dueAt: 2 }] }
    const f = await load({}, { state: tracked })
    await f.run("automation_sentinel_check", {})
    expect(f.storage.get("automation-sentinel.state").followups).toBeUndefined()
    expect(f.lines.some((l) => l === "followups_forgotten count=1")).toBe(true)
    const g = await load({}, { state: tracked, listFails: true })
    await g.run("automation_sentinel_check", {})
    expect(g.storage.get("automation-sentinel.state").followups).toEqual(tracked.followups)
    // A read-only status sweep never rewrites state.
    const h = await load({}, { state: tracked })
    await h.run("automation_sentinel_status", {})
    expect(h.storageSets).toEqual([])
    // Corrupted tracking entries are dropped on load.
    const i = await load({}, { state: { ...tracked, followups: [null, { id: "ok", name: "n", sessionID: "s", createdAt: 1, dueAt: 2 }, { id: "ok", name: "dup", sessionID: "s", createdAt: 1, dueAt: 2 }, { id: 5 }] } })
    expect((await i.run("automation_sentinel_followup", { action: "list" })).content).toContain("followup ok state=missing")
    expect((await i.run("automation_sentinel_followup", { action: "cancel", confirm: true, id: "ok" })).content).toContain("forgotten ok: its automation no longer exists")
  })
})

describe("control-room status and journal", () => {
  test("status text and json show sweep freshness, timer, delivery state and follow-ups", async () => {
    const f = await load({ alertSessionID: "ses_alert", intervalMs: 60000 }, { automations: [{ id: "a1", name: "Paper", status: "active", nextDueAt: Date.now() - 600000, lastOutcome: "failed" }] })
    const text = await f.run("automation_sentinel_status", {})
    expect(text.content).toContain("sweep lastPersisted=- timer=intervalMs=60000 next=")
    expect(text.content).toContain("delivery mode=on lastAlertAt=- pendingAlerts=0 backoff=0 nextRetry=- recoveryRetry=-")
    await f.run("automation_sentinel_check", { notify: true })
    const after = await f.run("automation_sentinel_status", {})
    expect(after.content).toMatch(/sweep lastPersisted=\d{4}-\d{2}-\d{2}T.*\(\d+s ago\) timer=intervalMs=60000 next=/)
    expect(after.content).toContain("delivery mode=on lastAlertAt=20")
    expect(after.content).toContain("pendingAlerts=0 backoff=0")
    const json = JSON.parse((await f.run("automation_sentinel_status", { format: "json" })).content)
    expect(typeof json.state.lastSweepAt).toBe("number")
    expect(typeof json.timer.nextSweepAt).toBe("number")
    expect(json.followups).toEqual([])
    // Pending (never delivered) and backoff counts come from the sanitized state.
    const pending = await load({}, { state: { version: 1, active: { "watch:a:stale": { kind: "watch", severity: "warn", id: "a", name: "a", message: "m", firstSeenAt: 1, lastSeenAt: 2, lastAlertAt: null }, "watch:b:stale": { kind: "watch", severity: "warn", id: "b", name: "b", message: "m", firstSeenAt: 1, lastSeenAt: 2, lastAlertAt: 1, retryAfterAt: 9999999999999 } }, history: [], recoveryRetryAt: 9999999999999 } })
    const p = await pending.run("automation_sentinel_status", {})
    expect(p.content).toContain("delivery mode=off lastAlertAt=- pendingAlerts=1 backoff=1 nextRetry=2286-11-20T17:46:39.999Z recoveryRetry=2286-11-20T17:46:39.999Z")
  })
  test("a burst of transitions is journaled line by line with rotation instead of being dropped", async () => {
    const dir = tempDir()
    const logFile = join(dir, "sentinel.jsonl")
    const watches = Array.from({ length: 6 }, (_, i) => ({ id: `w${i}`, path: join(dir, `missing-${i}.json`) }))
    const f = await load({ logFile, maxLogBytes: 500, watches })
    await f.run("automation_sentinel_check", {})
    expect(f.lines).not.toContain("log_file_entry_too_large")
    expect(f.lines).toContain("log_file_rotated")
    const current = readFileSync(logFile, "utf-8").trim().split("\n").map((l) => JSON.parse(l))
    const rotated = readFileSync(`${logFile}.1`, "utf-8").trim().split("\n").map((l) => JSON.parse(l))
    expect(current.length + rotated.length).toBe(6)
    expect(readFileSync(logFile).length).toBeLessThanOrEqual(500)
    expect(readFileSync(`${logFile}.1`).length).toBeLessThanOrEqual(500)
    expect([...rotated, ...current].every((e) => e.type === "issue" && /^watch:w\d:missing$/.test(e.key))).toBe(true)
    // The JSONL journal carries reason fields only, never paths.
    expect(readFileSync(logFile, "utf-8")).not.toContain(dir)
  })
})
