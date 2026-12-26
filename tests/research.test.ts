// research.ask keeps only what code can ground: the page loads, the quote is on it, and an independent
// judge (seeing claim + quote only) finds the quote supports the claim. Everything else is dropped with a reason.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { invokeStep, Registry } from "../src/capabilities/invoke.ts"
import { htmlText, quoteOnPage, researchCapabilities, type Fetcher } from "../src/capabilities/research.ts"
import type { Reviewer } from "../src/capabilities/review.ts"
import { openStore, type Store } from "../src/store/store.ts"

let dir: string, store: Store, runId: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mind-research-"))
  store = openStore(join(dir, "mind.db"))
  runId = store.createRun({ goalId: store.createGoal({ project: "/p", title: "g" }), strategy: "t" }).id
})
afterEach(() => (store.close(), rmSync(dir, { recursive: true, force: true })))

const PAGES: Record<string, string> = {
  "https://a.example/paper": "<html><body><h1>Results</h1><p>Plan+ReAct agents kept their declared plan structure in only <b>22–45%</b> of trajectories.</p><script>var x='noise'</script></body></html>",
  "https://b.example/blog": "<html><body><p>Some opinions about agents and planning in general.</p></body></html>",
}
const fetcher: Fetcher = async (url) => (PAGES[url] ? { ok: true, status: 200, text: htmlText(PAGES[url]!) } : { ok: false, status: 404, text: "" })

test("page text: tags, scripts and entities removed; quotes match despite markup and punctuation", () => {
  const text = htmlText(PAGES["https://a.example/paper"]!)
  expect(text).not.toContain("noise")
  expect(quoteOnPage("Plan+ReAct agents kept their declared plan structure in only 22-45% of trajectories", text)).toBe(true)
  expect(quoteOnPage("agents always follow their plans", text)).toBe(false)
  expect(quoteOnPage("in only", text)).toBe(false) // too short to mean anything
})

test("only grounded, supported claims survive; the rest are reported with why", async () => {
  const titles: string[] = []
  const model: Reviewer = async (prompt, { title, web }) => {
    titles.push(`${title}${web ? " (web)" : ""}`)
    if (title.includes("research")) return "Searching...\n" + JSON.stringify({ findings: [
      { claim: "Agents kept their declared plan structure in only 22–45% of trajectories", url: "https://a.example/paper", quote: "Plan+ReAct agents kept their declared plan structure in only 22–45% of trajectories." },
      { claim: "Agents follow plans 90% of the time", url: "https://a.example/paper", quote: "Plan+ReAct agents kept their declared plan structure in only 22–45% of trajectories." }, // quote real, claim not supported
      { claim: "Planning always improves success", url: "https://b.example/blog", quote: "Planning always improves agent success rates dramatically." },                      // not on the page
      { claim: "Hierarchical plans are best", url: "https://gone.example/x", quote: "Hierarchical plans are the best choice for every task." },                             // 404
    ], open_questions: ["does this hold for coding agents?"] })
    expect(prompt).not.toContain("https://gone.example") // the judge sees only grounded items
    return JSON.stringify({ verdicts: [{ i: 0, support: "supported", why: "states the same range" }, { i: 1, support: "unsupported", why: "the quote says 22–45%, not 90%" }] })
  }
  const reg = new Registry().register(...researchCapabilities(model, fetcher))
  const r = await invokeStep(store, reg, { runId, stepKey: "r", attempt: 0, capability: "research.ask", input: { project: "/p", question: "How often do LLM agents follow their declared plans?" }, selectedBy: "t" })
  expect(r.ok).toBe(true)
  const o = (r as any).output
  expect(titles).toEqual(["opencode-mind: research (web)", "opencode-mind: claim check"])
  expect(o.findings.map((f: any) => [f.claim, f.support])).toEqual([["Agents kept their declared plan structure in only 22–45% of trajectories", "supported"]])
  expect(store.getEvidence(o.findings[0].evidenceId)).toMatchObject({ kind: "source", ref: "https://a.example/paper" })
  expect(o.dropped).toHaveLength(3)
  expect(o.dropped.map((d: any) => d.reason)).toEqual(expect.arrayContaining([expect.stringContaining("doesn't support the claim"), expect.stringContaining("quote not found on the page"), "HTTP 404"]))
  expect(o.openQuestions).toEqual(["does this hold for coding agents?"])
})
