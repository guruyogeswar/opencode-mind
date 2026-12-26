// Automatic capture through the real plugin in a real OpenCode process (session data injected).
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { openStore } from "../../src/store/store.ts"
import { makeProject, OPENCODE } from "./harness.ts"

let dir: string
let h: ReturnType<typeof makeProject>
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-e2e-cap-"))
  h = makeProject(dir)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const SESSIONS = {
  ses_main: {
    messages: [
      { id: "msg_1", role: "user", text: "Fix the flaky login test. From now on, use pnpm instead of npm in this repo." },
      { id: "msg_2", role: "assistant", text: "Done. Remember that I always run the full suite before claiming success." },
      { id: "msg_3", role: "user", text: "Should we always squash merge?" },
      { id: "msg_4", role: "user", text: "Remember that the staging database is reset every Sunday night." },
    ],
  },
  ses_child: { parentID: "ses_main", messages: [{ id: "msg_c1", role: "user", text: "Always use the fast path for subagent work here." }] },
  ses_told: { messages: [{ id: "msg_t1", role: "user", text: "Remember that our API rate limit is 100 requests per minute." }] },
}
const env = (events: unknown[], extra: Record<string, string> = {}) => ({
  MIND_E2E_SESSIONS: JSON.stringify(SESSIONS), MIND_E2E_EVENTS: JSON.stringify(events), ...extra,
})
const db = () => openStore(join(h.dataDir, "mind.db"))

test.skipIf(!OPENCODE)("session.idle captures only explicit user statements, with rule + message provenance", async () => {
  await h.run([], env([{ type: "session.idle", properties: { sessionID: "ses_main" } }]))
  expect(h.reports().filter((r) => r.error)).toEqual([])

  const s = db()
  const mems = s.db.query("SELECT id, kind, title, body, confidence FROM memories ORDER BY body").all() as any[]
  expect(mems.map((m) => [m.kind, m.body, m.confidence])).toEqual([
    ["preference", "From now on, use pnpm instead of npm in this repo.", 0.6],
    ["fact", "Remember that the staging database is reset every Sunday night.", 0.8],
  ]) // not the assistant's "Remember that...", not the question
  for (const m of mems) {
    const p = s.memoryProvenance(m.id)!
    expect(p.createdBy.strategy).toBe("capture")
    const note = JSON.parse(p.derivedFrom[0]!.evidence!.content!)
    expect(note.source).toMatchObject({ origin: "capture", sessionId: "ses_main", rule: expect.stringMatching(/explicit-remember|standing-instruction/) })
  }
  s.close()
}, 60_000)

test.skipIf(!OPENCODE)("idle again, child sessions, and compaction: no duplicates, children ignored", async () => {
  await h.run([], env([
    { type: "session.idle", properties: { sessionID: "ses_main" } }, // already captured
    { type: "session.idle", properties: { sessionID: "ses_child" } }, // subagent session
    { type: "compacting", sessionID: "ses_main" },
  ]))
  const s = db()
  expect((s.db.query("SELECT count(*) n FROM memories").get() as any).n).toBe(2)
  expect(s.listRuns().filter((r) => r.strategy === "capture")).toHaveLength(1)
  s.close()
}, 60_000)

test.skipIf(!OPENCODE)("a message the model already mind_remember'd is not captured again", async () => {
  await h.run(
    [{ tool: "mind_remember", args: { statement: "The API rate limit is 100 requests per minute.", kind: "fact" } }],
    env([{ type: "session.idle", properties: { sessionID: "ses_told" } }], { MIND_E2E_SESSION: "ses_told" }),
  )
  const s = db()
  const told = s.db.query("SELECT body FROM memories WHERE body LIKE '%rate limit%'").all()
  expect(told).toEqual([{ body: "The API rate limit is 100 requests per minute." }]) // the tool's memory only
  s.close()
}, 60_000)
