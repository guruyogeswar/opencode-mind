// Child process for checkpointer tests: a raw LangGraph graph (no capabilities)
// with parallel seats, a slow node, and an interrupt.
// Usage: bun lg-worker.ts <ckptPath> <logPath> <mode: start|resume|answer> [slowSeat]
import { Annotation, Command, END, interrupt, Send, START, StateGraph } from "@langchain/langgraph"
import { appendFileSync } from "fs"
import { openCheckpointer } from "../../src/orchestration/checkpointer.ts"

const [ckptPath, logPath, mode, slowSeat] = process.argv.slice(2)
const log = (s: string) => appendFileSync(logPath!, s + "\n")
const saver = openCheckpointer(ckptPath!)
;(globalThis as any).__pin = saver // keep the db handle alive (see db-worker.ts)

const S = Annotation.Root({
  q: Annotation<string>,
  who: Annotation<string>,
  votes: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  verdict: Annotation<string>,
})

const graph = new StateGraph(S)
  .addNode("seat", async (s) => {
    log(`seat:${s.who}:start`)
    if (s.who === slowSeat) {
      console.log("SLOW_SEAT_RUNNING")
      await new Promise(() => {}) // hang until killed
    }
    log(`seat:${s.who}:done`)
    return { votes: [s.who] }
  })
  .addNode("arbiter", async (s) => {
    log("arbiter:start")
    const answer = interrupt({ votes: s.votes })
    log(`arbiter:resumed:${answer}`)
    return { verdict: `${answer}:${[...s.votes].sort().join(",")}` }
  })
  .addConditionalEdges(START, (s) => ["a", "b", "c"].map((seat) => new Send("seat", { ...s, who: seat })))
  .addEdge("seat", "arbiter")
  .addEdge("arbiter", END)
  .compile({ checkpointer: saver })

const cfg = { configurable: { thread_id: "t1" } }
const out = (x: unknown) => console.log(JSON.stringify(x))

if (mode === "start") {
  const r: any = await graph.invoke({ q: "x" }, cfg)
  out({ interrupted: (r.__interrupt__ ?? []).length > 0, votes: r.votes })
} else if (mode === "resume") {
  // continue from latest checkpoint after a crash (no new input)
  const r: any = await graph.invoke(null, cfg)
  out({ interrupted: (r.__interrupt__ ?? []).length > 0, votes: [...r.votes].sort() })
} else if (mode === "answer") {
  const r = await graph.invoke(new Command({ resume: "approved" }), cfg)
  const history = []
  for await (const c of graph.getStateHistory(cfg)) history.push(c.next)
  out({ verdict: r.verdict, historyLen: history.length })
}
