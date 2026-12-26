import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { Database } from "bun:sqlite"
import { emptyCheckpoint } from "@langchain/langgraph-checkpoint"
import { openCheckpointer } from "../src/orchestration/checkpointer.ts"
import { openStore } from "../src/store/store.ts"

const WORKER = join(import.meta.dir, "procs/lg-worker.ts")
let dir: string, ckpt: string, logPath: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-lg-"))
  ckpt = join(dir, "mind.lg.db")
  logPath = join(dir, "log")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const logLines = () => (existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n") : [])

async function run(mode: string, extra: string[] = [], waitFor?: string) {
  const proc = Bun.spawn(["bun", WORKER, ckpt, logPath, mode, ...extra], { stdout: "pipe", stderr: "pipe" })
  if (!waitFor) {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    if (code !== 0) throw new Error(`worker ${mode} exited ${code}: ${stderr}`)
    return { result: JSON.parse(stdout.trim().split("\n").at(-1)!), proc }
  }
  const reader = proc.stdout.getReader()
  let buf = ""
  while (!buf.includes(waitFor)) {
    const { value, done } = await reader.read()
    if (done) throw new Error(`worker exited before ${waitFor}: ${await new Response(proc.stderr).text()}`)
    buf += new TextDecoder().decode(value)
  }
  return { result: null, proc }
}

test("put/getTuple/list/putWrites/deleteThread round trip", async () => {
  const saver = openCheckpointer(ckpt)
  const cfg = { configurable: { thread_id: "t", checkpoint_ns: "" } }
  const c1 = { ...emptyCheckpoint(), id: "0001", channel_values: { x: 1 } }
  const saved1 = await saver.put(cfg, c1, { source: "input", step: -1, parents: {} } as any, {})
  const c2 = { ...emptyCheckpoint(), id: "0002", channel_values: { x: 2 } }
  const saved2 = await saver.put(saved1, c2, { source: "loop", step: 0, parents: {} } as any, {})
  await saver.putWrites(saved2, [["x", 3]], "task-1")

  const latest = await saver.getTuple(cfg)
  expect(latest!.checkpoint.id).toBe("0002")
  expect(latest!.checkpoint.channel_values).toEqual({ x: 2 })
  expect(latest!.parentConfig!.configurable!.checkpoint_id).toBe("0001")
  expect(latest!.pendingWrites).toEqual([["task-1", "x", 3]])
  expect((await saver.getTuple({ configurable: { thread_id: "t", checkpoint_id: "0001" } }))!.checkpoint.id).toBe("0001")

  const listed = []
  for await (const t of saver.list(cfg)) listed.push(t.checkpoint.id)
  expect(listed).toEqual(["0002", "0001"])
  const filtered = []
  for await (const t of saver.list(cfg, { filter: { source: "input" } })) filtered.push(t.checkpoint.id)
  expect(filtered).toEqual(["0001"])

  await saver.deleteThread("t")
  expect(await saver.getTuple(cfg)).toBeUndefined()
})

test("fan-out + interrupt + answer in a later process; history is replayable", async () => {
  const a = await run("start")
  expect(a.result).toEqual({ interrupted: true, votes: expect.arrayContaining(["a", "b", "c"]) })
  const b = await run("answer")
  expect(b.result.verdict).toBe("approved:a,b,c")
  expect(b.result.historyLen).toBeGreaterThan(2)
  expect(logLines().filter((l) => l === "arbiter:start")).toHaveLength(2) // interrupted node re-executes on resume (LangGraph semantics)
})

test("SIGKILL mid fan-out: on resume only the unfinished seat re-runs", async () => {
  const { proc } = await run("start", ["b"], "SLOW_SEAT_RUNNING")
  await Bun.sleep(100) // let sibling seats finish and their writes commit
  proc.kill(9)
  await proc.exited
  const beforeCrash = logLines()
  expect(beforeCrash).toContain("seat:a:done")
  expect(beforeCrash).toContain("seat:c:done")
  expect(beforeCrash).not.toContain("seat:b:done")

  const resumed = await run("resume")
  expect(resumed.result).toEqual({ interrupted: true, votes: ["a", "b", "c"] })
  const afterCrash = logLines().slice(beforeCrash.length)
  expect(afterCrash).toEqual(["seat:b:start", "seat:b:done", "arbiter:start"]) // a and c NOT re-run
})

test("checkpoints live in their own file; our domain db never gets LangGraph tables", async () => {
  const store = openStore(join(dir, "mind.db"))
  await run("start")
  const tables = (db: Database) => (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name)
  expect(tables(store.db).some((t) => t.startsWith("checkpoint") || t === "writes")).toBe(false)
  const lg = new Database(ckpt, { readonly: true })
  expect(tables(lg).sort()).toEqual(["checkpoints", "writes"])
  lg.close()
  store.close()
})
