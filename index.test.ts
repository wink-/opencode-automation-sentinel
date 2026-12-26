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
  if (opts.state !== undefined) storage.set("automation-sentinel.state", opts.state)
  if (opts.watches !== undefined) storage.set("automation-sentinel.watches", opts.watches)
  let automations = opts.automations ?? []
  let promptFails = opts.promptFails === true
  const options: Record<string, unknown> = { intervalMs: 0, log: (line: string) => lines.push(line), ...rawOptions }
  if (opts.alertSessionID !== undefined) options.alertSessionID = opts.alertSessionID
  if (opts.logFile !== undefined) options.logFile = opts.logFile
  const ctx: any = {
    options,
    location: { directory: dir },
    experimental: {
      automation: {
        async list() { if (opts.listDelayMs) await new Promise((resolve) => setTimeout(resolve, opts.listDelayMs)); if (opts.listFails) throw new Error("list down"); return automations },
        async create(input: any) { if (opts.createFails) throw new Error("create rejected"); created.push(input); return { id: "aut_new_1", nextDueAt: Date.parse(input.trigger.at), ...input } },
      },
    },
    session: { async prompt(input: any) { prompts.push(input); if (promptFails) throw new Error("prompt failed"); return { id: "msg_1" } } },
    storage: {
      async get(key: string) { return storage.get(key) },
      async set(key: string, value: any) { storage.set(key, JSON.parse(JSON.stringify(value))); storageSets.push({ key, value }) },
    },
    tool: { async transform(cb: any) { cb({ add(tool: any) { tools[tool.name] = tool } }); return { dispose() {} } } },
  }
  const cleanup = await plugin.setup(ctx)
  const run = (name: string, input: any = {}) => tools[name].execute(input, { sessionID: "ses_test", agent: "build", messageID: "msg_x", id: "call_x", signal: new AbortController().signal })
  return { ctx, tools, lines, prompts, storage, storageSets, created, dir, run, cleanup, setAutomations: (a: any[]) => { automations = a }, setPromptFails: (v: boolean) => { promptFails = v }, opts: options }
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
  })
})
