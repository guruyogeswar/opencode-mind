// OpenCode plugin entry. Wires Store + checkpointer + runtime + capabilities and exposes tools.
// Every tool that changes state does so by running an agenda through the runtime, so it gets the
// same trace, atomicity and crash/resume guarantees as any other run.
import { tool, type Plugin, type PluginInput } from "@opencode-ai/plugin"
import { appendFileSync, existsSync, readFileSync } from "fs"
import { homedir } from "os"
import { join, relative, resolve } from "path"
import { z } from "zod"
import { reviewClaimsAgenda, planAddAgenda, planCheckAgenda, planDropAgenda, auditAckAgenda, auditAgenda, auditFlagAgenda, reviewDiffAgenda, reviewRulesAgenda, charterAmendAgenda, charterCheckAgenda, recallAgenda, rememberAgenda, verifyAgenda } from "./agendas.ts"
import { renderFindings } from "./audit/detectors.ts"
import { TurnTracker } from "./audit/track.ts"
import { auditCapabilities } from "./capabilities/audit.ts"
import { planCapabilities, renderPlan } from "./capabilities/plan.ts"
import { researchCapabilities } from "./capabilities/research.ts"
import { readOnlyPaths, sandboxAvailable, unwrapCommand, wrapCommand } from "./charter/sandbox.ts"
import { globStem, isCommitCommand, isProtected, projectPath, renderCharter, selfGuardHit, shellProtectedHit, writeTargets } from "./charter/rules.ts"
import { charterCapabilities } from "./capabilities/charter.ts"
import { extractCandidates, type CaptureMessage } from "./capture/rules.ts"
import { reviewCapabilities, rulesReviewedRef, type Reviewer } from "./capabilities/review.ts"
import { councilCapabilities } from "./capabilities/council.ts"
import { evidenceNote, noteRef } from "./capabilities/evidence.ts"
import { Registry } from "./capabilities/invoke.ts"
import { memoryCapabilities } from "./capabilities/memory.ts"
import { verify } from "./capabilities/verify.ts"
import { SqliteFtsMemory } from "./memory/sqlite-fts.ts"
import { openCheckpointer } from "./orchestration/checkpointer.ts"
import type { Step } from "./orchestration/interpreter.ts"
import { createRuntime } from "./orchestration/runtime.ts"
import { openStore, type Store } from "./store/store.ts"

const StepSchema = z.object({
  key: z.string().min(1),
  cap: z.string().min(1),
  input: z.record(z.string(), z.unknown()).optional(),
  selectedBy: z.string().optional(),
})
const AgendaSchema = z.array(StepSchema).min(1).refine((a) => new Set(a.map((s) => s.key)).size === a.length, "step keys must be unique")
const KINDS = ["fact", "preference", "decision", "belief", "failure", "strategy", "episode"] as const

const out = (x: unknown) => JSON.stringify(x, null, 2)

/** Tool-arg shape of a verify check (shared by mind_verify and mind_charter). */
const checkArg = () =>
  tool.schema.object({
    type: tool.schema.enum(["command", "file", "diff"]),
    name: tool.schema.string().describe("what this check proves"),
    argv: tool.schema.array(tool.schema.string()).optional().describe('command: argv, no shell; use ["bash","-c","..."] for shell syntax'),
    expectExit: tool.schema.number().int().optional().describe("command: expected exit code, default 0"),
    stdoutMatches: tool.schema.string().optional().describe("command: regex stdout must match"),
    outputExcludes: tool.schema.string().optional().describe("command: regex that must NOT appear in stdout/stderr"),
    timeoutMs: tool.schema.number().int().optional().describe("command: default 120000"),
    path: tool.schema.string().optional().describe("file: path relative to the project"),
    exists: tool.schema.boolean().optional().describe("file: default true"),
    contains: tool.schema.string().optional().describe("file/diff: regex that must match"),
    notContains: tool.schema.string().optional().describe("file/diff: regex that must NOT match (diff: checked per line, e.g. ^\\+.* for added lines)"),
    paths: tool.schema.array(tool.schema.string()).optional().describe("diff: limit to these paths"),
    expect: tool.schema.enum(["changed", "unchanged"]).optional().describe("diff: required"),
  })

/** Commands in checks run with the user's OpenCode bash permissions, never around them. Returns the denied command, if any. */
async function askCommands(ctx: { ask: (r: any) => Promise<void> }, checks: { type: string; name: string; argv?: string[] }[], tool: string) {
  for (const c of checks) {
    if (c.type !== "command" || !c.argv?.length) continue
    const cmd = c.argv.join(" ")
    try {
      await ctx.ask({ permission: "bash", patterns: [cmd], always: [`${c.argv[0]} *`], metadata: { tool, check: c.name } })
    } catch {
      return cmd
    }
  }
  return null
}

/** Resolve to null instead of hanging when the OpenCode API doesn't answer (e.g. no server in this process). */
const within = <T>(ms: number, p: Promise<T>) =>
  Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms).unref?.())])

/** How the plugin reads OpenCode sessions. Swappable so capture can be tested without a model. */
export interface SessionSource {
  session(id: string): Promise<{ parentID?: string; directory?: string } | null>
  messages(id: string): Promise<CaptureMessage[] | null>
  /** The latest turn: what the agent finally said, and what its tools actually returned. */
  turn?(id: string): Promise<Turn | null>
}
export type Turn = { said: string; outputs: { tool: string; input: string; output: string }[] }

type RawPart = { id?: string; type: string; text?: string; synthetic?: boolean; tool?: string; state?: { status?: string; input?: any; output?: string; metadata?: any } }
type RawMessage = { info: { id: string; role: string }; parts: RawPart[] }

/**
 * Answers the user gave through the agent's question tool are the user's words too (a goal stated
 * as an answer was lost before). Each answered question becomes a user message: typed answers
 * verbatim, picked options by their label.
 */
export function questionAnswers(m: RawMessage): CaptureMessage[] {
  return m.parts.flatMap((p) => {
    if (p.type !== "tool" || p.tool !== "question" || p.state?.status !== "completed") return []
    const answers = (p.state.metadata?.answers ?? []) as string[][]
    const text = answers.map((a) => (a ?? []).join("; ")).filter(Boolean).join("\n").trim()
    return text ? [{ id: `${m.info.id}:${p.id ?? "q"}`, role: "user", text, synthetic: false }] : []
  })
}

const OUTPUT_BUDGET = 40_000 // free models slow down sharply past ~40k chars of input

/**
 * Fit outputs into the budget without losing what claims rest on: small outputs stay whole; large ones
 * share what's left and keep their start (counts, headers) and end (results), with the cut marked.
 */
export function fitOutputs<T extends { output: string }>(outs: T[], budget = OUTPUT_BUDGET): T[] {
  const order = outs.map((o, i) => [o.output.length, i] as const).sort((a, b) => a[0] - b[0])
  const share = new Array<number>(outs.length)
  let left = budget
  order.forEach(([len, i], k) => {
    share[i] = Math.min(len, Math.floor(left / (order.length - k)))
    left -= share[i]!
  })
  return outs.map((o, i) => {
    const keep = share[i]!
    if (o.output.length <= keep) return o
    const head = Math.floor(keep * 0.4), tail = keep - head
    return { ...o, output: `${o.output.slice(0, head)}\n…[cut ${o.output.length - keep} chars]…\n${o.output.slice(-tail)}` }
  })
}

/** Since the last real user message: the assistant's text and every tool output. */
export function lastTurn(msgs: RawMessage[]): Turn {
  let start = 0
  msgs.forEach((m, i) => { if (m.info.role === "user" && m.parts.some((p) => p.type === "text" && !p.synthetic)) start = i })
  // the report is what the agent said after its last tool call; mid-turn thinking-aloud isn't a claim to the user
  let said: string[] = []
  const outputs: Turn["outputs"] = []
  for (const m of msgs.slice(start)) {
    if (m.info.role !== "assistant") continue
    for (const p of m.parts) {
      if (p.type === "tool") said = []
      if (p.type === "text" && !p.synthetic && p.text) said.push(p.text)
      if (p.type === "tool" && p.state?.status === "completed" && typeof p.state.output === "string")
        outputs.push({ tool: p.tool ?? "?", input: JSON.stringify(p.state.input ?? {}).replace(/^\{"command":"bwrap .*?-- \/bin\/bash -c /, '{"command":').slice(0, 300), output: p.state.output })
    }
  }
  // full outputs (capped): the claims check retrieves what it needs; the council gets a fitted view
  return { said: said.join("\n\n").slice(-12_000), outputs: outputs.slice(-80).map((o) => ({ ...o, output: o.output.slice(0, 100_000) })) }
}

/** Reads sessions through the OpenCode client; never blocks longer than 3s per call. */
export function clientSessions(client: PluginInput["client"]): SessionSource {
  return {
    async session(id) {
      try {
        const res = await within(3000, client.session.get({ path: { id } }))
        return (res?.data as { parentID?: string; directory?: string } | undefined) ?? null
      } catch {
        return null
      }
    },
    async messages(id) {
      try {
        const res = await within(3000, client.session.messages({ path: { id } }))
        if (!res?.data) return null
        return (res.data as RawMessage[]).flatMap((m) => {
          const real = m.parts.filter((p) => p.type === "text" && !p.synthetic)
          const msg = { id: m.info.id, role: m.info.role, text: real.map((p) => p.text).join("\n").trim(), synthetic: real.length === 0 }
          return [msg, ...questionAnswers(m)]
        })
      } catch {
        return null
      }
    },
    async turn(id) {
      try {
        const res = await within(3000, client.session.messages({ path: { id } }))
        return res?.data ? lastTurn(res.data as RawMessage[]) : null
      } catch {
        return null
      }
    },
  }
}

/** Read-only tools stay on: OpenCode's free tier refuses requests with every tool disabled, and reading files is fine. */
const REVIEWER_TOOLS = { bash: false, edit: false, write: false, patch: false, multiedit: false, task: false, todowrite: false, webfetch: false, websearch: false }
const RESEARCH_TOOLS = { ...REVIEWER_TOOLS, webfetch: true, websearch: true }

/**
 * The independent reviewer as an OpenCode child session: same providers the user configured, its own
 * context (it never sees the working agent's conversation), write tools off. Model: MIND_REVIEW_MODEL
 * ("provider/model"), default OpenCode's free big-pickle. The session is deleted afterwards; the prompt
 * and reply are kept as evidence.
 */
/**
 * Which models judge: env MIND_REVIEW_MODEL / MIND_RESEARCH_MODEL / MIND_COUNCIL ("provider/model[,…]"), else
 * ~/.config/opencode-mind/config.json { reviewModel, researchModel, councilModels }, else OpenCode's free models.
 * The file sits outside the project and is read-only to the agent (sandbox + guard), so it can't pick its own judges.
 */
export const MIND_CONFIG_DIR = process.env.MIND_CONFIG_DIR ?? join(homedir(), ".config/opencode-mind")
export function modelSettings() {
  let file: { reviewModel?: string; researchModel?: string; councilModels?: string[] } = {}
  try {
    file = JSON.parse(readFileSync(join(MIND_CONFIG_DIR, "config.json"), "utf8"))
  } catch {
    // no settings file: defaults
  }
  const review = process.env.MIND_REVIEW_MODEL ?? file.reviewModel ?? "opencode/big-pickle"
  return {
    review,
    research: process.env.MIND_RESEARCH_MODEL ?? file.researchModel ?? review,
    council: (process.env.MIND_COUNCIL?.split(",") ?? file.councilModels ?? ["opencode/big-pickle", "opencode/mimo-v2.6-flash-free"]).map((m) => m.trim()).filter(Boolean),
  }
}

export function clientReviewer(client: PluginInput["client"], reviewers: Set<string>, parentID: () => string | undefined): Reviewer {
  const split = (m: string) => { const [p, ...r] = m.split("/"); return { providerID: p!, modelID: r.join("/") } }
  const settings = modelSettings()
  return async (prompt, { title, web, model }) => {
    const chosen = split(model ?? (web ? settings.research : settings.review))
    const s = await within(10_000, client.session.create({ body: { title, ...(parentID() ? { parentID: parentID() } : {}) } }))
    const id = (s?.data as { id?: string } | undefined)?.id
    if (!id) throw new Error("could not create a reviewer session")
    reviewers.add(id)
    try {
      await within(web ? 900_000 : 300_000, client.session.prompt({ path: { id }, body: { model: chosen, tools: web ? RESEARCH_TOOLS : REVIEWER_TOOLS, parts: [{ type: "text", text: prompt }] } }))
      const msgs = await within(10_000, client.session.messages({ path: { id } }))
      const last = (msgs?.data as { info: { role: string; error?: { data?: { message?: string } } }; parts: { type: string; text?: string }[] }[] | undefined)?.findLast((m) => m.info.role === "assistant")
      if (!last) throw new Error("reviewer did not answer")
      if (last.info.error) throw new Error(last.info.error.data?.message ?? "reviewer error")
      return last.parts.filter((p) => p.type === "text").map((p) => p.text).join("\n")
    } finally {
      await within(5_000, client.session.delete({ path: { id } })).catch(() => null) // ponytail: a leftover reviewer session is harmless
      reviewers.delete(id)
    }
  }
}

/**
 * What the user asked for, as the reviewers should read it. "Yes please" approves whatever the agent proposed
 * just before, so that proposal is included, labelled as the agent's words the user was answering. Without it,
 * a change the user approved looks like the agent deciding on its own.
 */
export async function userRequest(sessions: SessionSource, sessionID: string) {
  const msgs = await sessions.messages(sessionID)
  if (!msgs) return null
  const i = msgs.findLastIndex((m) => m.role === "user" && !m.synthetic && m.text)
  if (i < 0) return null
  const proposal = msgs.slice(0, i).findLast((m) => m.role === "assistant" && m.text)?.text
  const user = msgs[i]!.text.slice(0, 4000)
  return proposal ? `(the agent's last message, which the user is answering:)\n${proposal.slice(-3000)}\n\n(the user's reply:)\n${user}` : user
}

/** The most recent real (non-synthetic) user message in a session, for provenance. */
async function lastUserText(sessions: SessionSource, sessionID: string) {
  const msgs = await sessions.messages(sessionID)
  return msgs?.findLast((m) => m.role === "user" && !m.synthetic && m.text) ?? null
}

/** Messages considered per capture pass (most recent). */
const CAPTURE_WINDOW = 30

export function createMindPlugin(o: { registry?: Registry; dataDir?: string; sessions?: SessionSource; reviewer?: Reviewer | null } = {}): Plugin {
  return async ({ directory, client }) => {
    const dataDir = o.dataDir ?? process.env.MIND_DATA_DIR ?? join(homedir(), ".local/share/opencode-mind")
    const store = openStore(join(dataDir, "mind.db"))
    const reviewerSessions = new Set<string>() // the reviewer's own sessions: no pinning, no capture, no audit
    let currentSession: string | undefined
    const reviewer = o.reviewer === undefined ? (process.env.MIND_REVIEW === "off" ? null : clientReviewer(client, reviewerSessions, () => currentSession)) : o.reviewer
    // The memory backend is chosen here and nowhere else.
    const registry = o.registry ?? new Registry().register(evidenceNote, verify, ...charterCapabilities(store), ...auditCapabilities(store), ...planCapabilities(store), ...(reviewer ? [...reviewCapabilities(reviewer), ...researchCapabilities(reviewer), ...councilCapabilities(reviewer)] : []), ...memoryCapabilities(new SqliteFtsMemory(store)))
    const checkpointer = openCheckpointer(join(dataDir, "mind.lg.db"))
    const runtime = createRuntime({ store, registry, checkpointer })
    const orphaned = store.pauseOrphanedRuns() // runs whose process died: paused, resumable via mind_resume
    const sessions = o.sessions ?? clientSessions(client)
    const log = (level: "error" | "warn" | "info", message: string) =>
      Promise.resolve(client?.app?.log?.({ body: { service: "opencode-mind", level, message } })).catch(() => {}) // ponytail: nowhere left to report a failed log
    // MIND_TRACE=<file>: append what the plugin does at turn boundaries (debugging)
    const trace = (x: object) => process.env.MIND_TRACE && appendFileSync(process.env.MIND_TRACE, JSON.stringify({ t: Date.now(), ...x }) + "\n")
    const toast = (message: string) =>
      within(3000, Promise.resolve(client?.tui?.showToast?.({ body: { title: "opencode-mind", message, variant: "warning" } }))).catch(() => log("warn", message))
    if (!sandboxAvailable()) log("warn", "bubblewrap not available: protected paths are guarded by checks only, not by the OS (sudo apt install bubblewrap)")

    /** Run an agenda as a durable run; returns the run plus each step's (non-interrupted) invocation. */
    async function runAgenda(project: string, goal: string, strategy: string, agenda: Step[]) {
      const goalId = store.createGoal({ project, title: goal })
      const run = await runtime.start({ goalId, strategy, agenda })
      const steps = Object.fromEntries(store.listInvocations(run.id).filter((i) => i.status !== "interrupted").map((i) => [i.step_key, i]))
      return { run, steps }
    }

    /**
     * Automatic capture for one session: user statements matching a capture rule become memories,
     * via the same evidence.note → memory.write agenda as mind_remember. Skips child (subagent)
     * sessions and any message already recorded as evidence (captured before, or mind_remember'd).
     */
    async function captureSession(sessionID: string) {
      if (process.env.MIND_CAPTURE === "off") return null
      const info = await sessions.session(sessionID)
      if (!info || info.parentID) return null
      const msgs = await sessions.messages(sessionID)
      if (!msgs) return null
      const project = info.directory ?? directory
      const fresh = msgs.slice(-CAPTURE_WINDOW).filter((m) => !store.hasEvidenceRef(noteRef({ origin: "capture", sessionId: sessionID, messageId: m.id })))
      const candidates = extractCandidates(fresh)
      if (!candidates.length) return null
      return runAgenda(project, `capture: ${candidates.length} statement(s) from session ${sessionID}`, "capture", rememberAgenda(project, candidates.map((c) => ({
        text: c.sentence,
        source: { origin: "capture" as const, sessionId: sessionID, messageId: c.messageId, rule: c.rule },
        memory: { kind: c.kind, title: c.title, confidence: c.confidence },
      }))))
    }
    /**
     * Charter capture: the reviewer reads the user's new messages and proposes durable rules with exact
     * quotes; each goes through charter.amend exactly like mind_charter add (code re-checks the quote,
     * protected paths must be named and exist). A rule seen before (even if retired) is not re-added.
     */
    async function captureCharter(project: string, sessionID: string, msgs: CaptureMessage[]) {
      if (!reviewer) return
      const fresh = msgs.filter((m) => m.role === "user" && !m.synthetic && m.text && !store.hasEvidenceRef(rulesReviewedRef(sessionID, m.id))).slice(-10)
      if (!fresh.length) return
      const { steps } = await runAgenda(project, `rule review: ${fresh.length} message(s)`, "rule-review",
        reviewRulesAgenda(project, sessionID, fresh.map((m) => ({ id: m.id, text: m.text.slice(0, 4000) }))))
      const rules = ((steps.rules?.output as any)?.rules ?? []) as { messageId: string; kind: "goal" | "must" | "must_not" | "protect"; quote: string; paths?: string[] }[]
      const added: string[] = []
      for (const r of rules) {
        if (store.charterHasText(project, r.quote.trim())) continue
        const globs = r.kind === "protect"
          ? (r.paths ?? []).map((p) => p.replace(/^\.\//, "")).filter((p) => p && existsSync(join(project, globStem(p)))).map((p) => (/[*?]/.test(p) || /\.\w{1,6}$/.test(p) ? p : `${p.replace(/\/+$/, "")}/**`))
          : undefined
        if (r.kind === "protect" && !globs?.length) continue
        const msg = fresh.find((m) => m.id === r.messageId)!
        const res = await runAgenda(project, `charter capture: ${r.quote.slice(0, 50)}`, "charter-capture",
          charterAmendAgenda(project, { text: msg.text, sessionId: sessionID, messageId: msg.id }, { op: "add", kind: r.kind, quote: r.quote, ...(globs ? { globs } : {}) }))
        if (res.steps.amend?.status === "ok") added.push(`${r.kind.toUpperCase().replace("_", " ")}: ${r.quote}`)
      }
      if (added.length) await toast(`Charter updated from your words — ${added.join(" | ").slice(0, 300)}. Undo: ask to drop the rule.`)
    }

    // one capture at a time per session (idle can fire again while a capture is running)
    const captureChains = new Map<string, Promise<unknown>>()
    const capture = (sessionID: string) => {
      const next = (captureChains.get(sessionID) ?? Promise.resolve())
        .then(() => captureSession(sessionID))
        .catch((e) => log("error", `capture failed: ${String(e)}`))
      captureChains.set(sessionID, next)
      return next
    }

    // ── charter: held by code, pinned every turn, enforced before writes ──────────
    const charterBlock = () => renderCharter(store.charter(directory))
    const protectedGlobs = () => store.charter(directory).filter((i) => i.kind === "protect").flatMap((i) => i.spec?.globs ?? [])
    let filesChanged = false // set by file.edited; charter checks run when a turn ends with changes

    async function runCharterChecks() {
      if (!store.charter(directory).some((i) => i.kind === "check")) return null
      const { steps } = await runAgenda(directory, "charter checks", "charter-check", charterCheckAgenda(directory))
      return steps.check
    }

    // ── integrity audit: code inspects what each turn changed, findings stay pinned until resolved ──
    const tracker = new TurnTracker(directory)
    const auditBlock = () => renderFindings(store.findings(directory))
    const planBlock = () => renderPlan(store.steps(directory, ["active", "todo", "done"]))

    /**
     * Commit hygiene: changes that pile up uncommitted across turns get bundled, and then nothing can be tested
     * or reverted on its own (seen in real use: four unrelated changes in one 22-file diff).
     */
    function commitDebt() {
      const git = (...a: string[]) => {
        const r = Bun.spawnSync(["git", ...a], { cwd: directory, stdout: "pipe", stderr: "ignore" })
        return r.exitCode === 0 ? r.stdout.toString().trim() : null
      }
      const head = git("log", "-1", "--format=%ct %h %s")
      if (head == null) return null
      const files = (git("diff", "--name-only", "HEAD") ?? "").split("\n").filter(Boolean)
      const since = Number(head.split(" ")[0]) * 1000
      return { files, turns: store.turnsWithChanges(directory, since), head: head.split(" ").slice(1).join(" ") }
    }
    const DEBT_TURNS = 3
    let debtWarnedAt = 0
    const debtBlock = () => {
      const d = commitDebt()
      if (!d || d.turns < DEBT_TURNS || d.files.length < 2) return null
      return `<uncommitted maintained-by="opencode-mind">${d.files.length} tracked files changed across ${d.turns} turns since the last commit (${d.head.slice(0, 80)}). ` +
        "Commit each change on its own (stage per file or per hunk), with a message saying what it changes and the evidence for it, so each can be tested and reverted separately. Don't bundle unrelated changes; ask the user before committing if they haven't said how they want commits.</uncommitted>"
    }

    /** Close the current step if its acceptance checks pass now; tell the user when one closes. */
    async function checkPlan() {
      if (!store.steps(directory, ["active"]).length) return null
      const { steps } = await runAgenda(directory, "plan check", "plan-check", planCheckAgenda(directory))
      const r = steps.check?.output as { status: string; step: { title: string } | null; next: { title: string } | null } | undefined
      if (r?.status === "done") await toast(`Step done (checks passed): ${r.step!.title}${r.next ? ` — next: ${r.next.title}` : " — plan complete"}`)
      return steps.check
    }

    // the mind's own state and the config that loads it; the plugin's source too, unless we're developing it
    const pluginRoot = resolve(import.meta.dir, "..")
    const developingMind = !relative(pluginRoot, directory).startsWith("..")
    const guard = {
      state: [resolve(dataDir), ...(developingMind ? [] : [pluginRoot])],
      config: [process.env.OPENCODE_CONFIG_DIR ?? join(homedir(), ".config/opencode"), MIND_CONFIG_DIR],
    }

    /** What must be settled before work is committed: HIGH findings and failing charter checks. */
    function commitBlockers() {
      const high = store.findings(directory, ["open"]).filter((f) => f.severity === "high").map((f) => `[${f.id.slice(-8)}] ${f.detector} ${f.file}`)
      const failing = store.charter(directory).filter((i) => i.kind === "check" && i.last_ok === 0).map((i) => `check: ${i.text}`)
      return [...high, ...failing]
    }

    /** Deterministic part of the audit: detectors over what this turn changed, and re-checking open findings. */
    async function audit(sessionID: string) {
      const { changes, testLiterals } = tracker.take(sessionID)
      if (!changes.length && !store.findings(directory).length) return { changes, added: [] as string[] }
      const { steps } = await runAgenda(directory, `audit: ${changes.length} changed file(s)`, "audit", auditAgenda(directory, sessionID, changes, testLiterals, protectedGlobs()))
      return { changes, added: ((steps.audit?.output as any)?.added ?? []) as string[] }
    }

    // ── research runs in the background; finished findings are pinned once into the next turn ──
    type ResearchResult = { findings: { claim: string; url: string; quote: string; evidenceId: string; support: string }[]; dropped: unknown[]; openQuestions: string[]; remembered: number }
    type ResearchRun = { question: string; status: "running" | "done" | "failed"; shown: boolean; result?: ResearchResult; runId?: string; error?: string }
    const research = new Map<string, ResearchRun>()

    async function researchJob(question: string, maxFindings?: number) {
      const { run, steps } = await runAgenda(directory, `research: ${question.slice(0, 60)}`, "research",
        [{ key: "ask", cap: "research.ask", input: { project: directory, question, ...(maxFindings ? { maxFindings } : {}) } }])
      const r = steps.ask?.output as Omit<ResearchResult, "remembered"> | undefined
      if (!r) throw new Error(JSON.stringify(steps.ask?.failure ?? run.status_reason))
      // verified, supported findings become memories that cite their source evidence
      const supported = r.findings.filter((f) => f.support === "supported")
      if (supported.length)
        await runAgenda(directory, `remember research: ${question.slice(0, 50)}`, "remember", rememberAgenda(directory, supported.map((f) => ({
          text: f.claim,
          source: { origin: "model" as const },
          context: `research question: ${question}`,
          memory: { kind: "fact", title: f.claim.slice(0, 80), body: `${f.claim}\nSource: ${f.url}\n> ${f.quote}`, confidence: 0.75 },
          cite: [f.evidenceId],
        }))))
      return { runId: run.id, result: { ...r, remembered: supported.length } }
    }

    const researchBlock = () => {
      const ready = [...research.entries()].filter(([, r]) => !r.shown && r.status !== "running")
      if (!ready.length) return null
      for (const [, r] of ready) r.shown = true
      return ready.map(([key, r]) => r.status === "failed"
        ? `<research id="${key}" status="failed">${r.question}: ${r.error?.slice(0, 300)}</research>`
        : `<research id="${key}" maintained-by="opencode-mind" question="${r.question.replace(/"/g, "'").slice(0, 200)}">\nVerified findings (quote checked on the page; cite these, not your memory):\n` +
          r.result!.findings.map((f) => `- ${f.claim} [${f.support}] — ${f.url}\n  > ${f.quote.slice(0, 300)}`).join("\n") +
          (r.result!.openQuestions.length ? `\nOpen questions: ${r.result!.openQuestions.join("; ").slice(0, 500)}` : "") +
          `\n(${r.result!.dropped.length} claim(s) dropped as unverifiable)\n</research>`).join("\n")
    }

    /** Council members: independent models (MIND_COUNCIL="provider/model,…"); two free OpenCode models by default. */
    const councilModels = modelSettings().council

    /**
     * The slow part, after the turn: the reviewer judges the changes (shortcuts, rule violations, choices
     * that belong to the user — those go to the council), and checks what the agent told the user against
     * what its tools returned. Both run in parallel.
     */
    async function reviewTurn(sessionID: string, changes: { file: string; added: string[]; removed: string[] }[], detected: string[]) {
      if (!reviewer) return
      const turn = (await sessions.turn?.(sessionID)) ?? null
      const request = await userRequest(sessions, sessionID)
      const diff = async () => {
        if (!changes.length) return [] as string[]
        const candidates = detected.map((id) => store.getFinding(directory, id)!).filter((f) => f.status === "open")
        const rules = store.charter(directory).filter((i) => i.kind === "goal" || i.kind === "must" || i.kind === "must_not").map((i) => ({ id: i.id, kind: i.kind, text: i.text }))
        const r = await runAgenda(directory, `diff review: ${changes.length} file(s)`, "diff-review", reviewDiffAgenda(directory, sessionID, {
          request, rules,
          changes: changes.map(({ file, added, removed }) => ({ file, added, removed })),
          candidates: candidates.map((f) => ({ id: f.id, detector: f.detector, file: f.file, line: f.line, why: f.why })),
        }, { models: councilModels, outputs: fitOutputs(turn?.outputs ?? [], 25_000) }))
        const t = r.steps.triage?.output as { added: string[]; accepted: string[] } | undefined
        if (!t) log("warn", `diff review did not complete: ${JSON.stringify(r.steps.review?.failure ?? r.steps.council?.failure ?? r.run.status_reason)}`)
        return t ? [...detected.filter((id) => !t.accepted.includes(id)), ...t.added] : detected
      }
      const claims = async () => {
        if (!turn?.said.trim()) return [] as string[]
        const r = await runAgenda(directory, "claims audit", "claims-audit", reviewClaimsAgenda(directory, sessionID, turn))
        return ((r.steps.triage?.output as { added: string[] } | undefined)?.added ?? [])
      }
      const [fromDiff, fromClaims] = await Promise.all([diff(), claims()])
      const fs = [...fromDiff, ...fromClaims].map((id) => store.getFinding(directory, id)!).filter(Boolean)
      const decisions = fs.filter((f) => f.detector === "decision_unapproved")
      const said = fs.filter((f) => f.detector.startsWith("claim_"))
      const code = fs.filter((f) => !decisions.includes(f) && !said.includes(f))
      if (decisions.length) await toast(`Your decision needed: the agent ${decisions.slice(0, 2).map((f) => f.why.split(" — ")[0]).join("; ")}. Council: ${decisions[0]!.why.split("Council: ")[1]?.slice(0, 160) ?? ""}`)
      if (said.length) await toast(`The agent's report claims ${said.length} thing(s) its tool outputs don't show — e.g. "${said[0]!.line.slice(0, 120)}"`)
      if (code.length) await toast(`Integrity audit: ${code.length} finding(s) in the agent's edits — ${code.slice(0, 3).map((f) => `${f.detector} in ${f.file}`).join("; ")}. The agent must fix or justify them (mind_audit show).`)
    }

    return {
      // Consent prompts that are the user's to answer: OpenCode allows unknown permissions by default, so ask unless they chose otherwise.
      config: async (config) => {
        const perm = ((config as any).permission ??= {}) as Record<string, unknown>
        perm.mind_plan_drop ??= "ask"
      },
      // Capture at natural boundaries: the model finished a turn, or context is about to be compacted.
      event: async ({ event }) => {
        if (event.type === "file.edited" || event.type === "session.idle") trace({ event: event.type })
        if (event.type === "file.edited") filesChanged = true
        if (event.type === "session.idle") {
          const sid = event.properties.sessionID
          if (reviewerSessions.has(sid)) return
          currentSession = sid
          // fast, deterministic work first: in `opencode run` the process may exit soon after the turn ends
          await capture(sid)
          const turn = await audit(sid).catch((e) => (log("error", `audit failed: ${String(e)}`), { changes: [], added: [] as string[] }))
          trace({ step: "audited", changes: turn.changes.length, filesChanged, active: store.steps(directory, ["active"]).length })
          if (filesChanged || turn.changes.length) {
            filesChanged = false
            await runCharterChecks().catch((e) => log("error", `charter checks failed: ${String(e)}`))
            const pc = await checkPlan().catch((e) => (log("error", `plan check failed: ${String(e)}`), null))
            trace({ step: "plan-checked", status: pc?.status, output: pc?.output, failure: pc?.failure })
          }
          const debt = commitDebt()
          if (debt && debt.turns >= DEBT_TURNS && debt.files.length >= 2 && debt.turns >= debtWarnedAt + DEBT_TURNS) {
            debtWarnedAt = debt.turns
            await toast(`${debt.files.length} files uncommitted across ${debt.turns} turns. Ask the agent to commit each change separately, so you can test and revert them one by one.`)
          }
          // then the model calls
          await reviewTurn(sid, turn.changes, turn.added).catch((e) => log("error", `review failed: ${String(e)}`))
          const info = await sessions.session(sid)
          if (info && !info.parentID && process.env.MIND_CAPTURE !== "off") {
            const msgs = await sessions.messages(sid)
            if (msgs) await captureCharter(info.directory ?? directory, sid, msgs.slice(-CAPTURE_WINDOW)).catch((e) => log("error", `rule capture failed: ${String(e)}`))
          }
        }
      },
      // Constraint pinning: the charter is re-sent with every turn, so compaction can't erase it.
      "experimental.chat.system.transform": async (input, output) => {
        if (input.sessionID && reviewerSessions.has(input.sessionID)) return
        if (input.sessionID) currentSession = input.sessionID
        for (const block of [charterBlock(), planBlock(), auditBlock(), debtBlock(), researchBlock()]) if (block) output.system.push(block)
      },
      "experimental.session.compacting": async ({ sessionID }, output) => {
        const block = charterBlock()
        if (block) output.context.push(`Preserve verbatim — the project charter (held by code):\n${block}`)
        const plan = planBlock()
        if (plan) output.context.push(`Preserve verbatim — the plan (held by code):\n${plan}`)
        const findings = auditBlock()
        if (findings) output.context.push(`Preserve verbatim — open integrity findings (held by code):\n${findings}`)
        await capture(sessionID)
      },
      // Protected paths: refuse the write before it happens. The agent sees the reason.
      "tool.execute.before": async (input, output) => {
        if (reviewerSessions.has(input.sessionID)) return // read-only by its tool settings
        // the model may echo back a command we wrapped earlier: judge and re-wrap the original
        if (input.tool === "bash" && typeof output.args?.command === "string") output.args.command = unwrapCommand(output.args.command)
        const self = selfGuardHit(input.tool, output.args, directory, guard)
        if (self) throw new Error(`Blocked by opencode-mind: ${self} holds the mind's own state/config and is off limits. Use the mind_* tools (mind_audit, mind_charter, mind_status) instead.`)
        if (input.tool === "bash" && typeof output.args?.command === "string" && isCommitCommand(output.args.command)) {
          // audit what this turn changed so far first: fixes made this turn count, new shortcuts too
          if (commitBlockers().length || tracker.hasPending(input.sessionID)) await audit(input.sessionID)
          const blockers = commitBlockers()
          if (blockers.length)
            throw new Error(`Blocked by opencode-mind: not committing with unresolved problems — ${blockers.join("; ")}. Fix them (findings clear when the file no longer shows them), or ask the user; only their words can accept a HIGH finding.`)
        }
        const globs = protectedGlobs()
        for (const target of globs.length ? writeTargets(input.tool, output.args) : []) {
          const rel = projectPath(directory, target)
          if (rel && isProtected(rel, globs))
            throw new Error(`Blocked by the project charter: ${rel} is protected (${globs.join(", ")}). Only the user can lift this (mind_charter retire, with their own words).`)
        }
        if (globs.length && input.tool === "bash" && typeof output.args?.command === "string") {
          const hit = shellProtectedHit(output.args.command, directory, globs)
          if (hit) throw new Error(`Blocked by the project charter: this command writes to ${hit}, which is protected (${globs.join(", ")}).`)
        }
        tracker.before(input.tool, input.callID, output.args) // snapshot only writes that will actually run
        // the kernel enforces what the checks above only guess at: protected paths are read-only for any program
        if (input.tool === "bash" && typeof output.args?.command === "string" && sandboxAvailable())
          output.args.command = wrapCommand(output.args.command, readOnlyPaths(directory, globs, [...guard.state, ...guard.config]))
      },
      "tool.execute.after": async (input) => {
        if (reviewerSessions.has(input.sessionID)) return
        tracker.after(input.tool, input.sessionID, input.callID, input.args)
      },
      tool: {
        // Debug only: running capabilities directly would let the model supply inputs that only the plugin
        // may supply (the user's message, a consent record), bypassing every "user's words" check.
        ...(o.registry || process.env.MIND_DEBUG === "1" ? {
        mind_run: tool({
          description: "Run an explicit agenda (JSON array of {key, cap, input}) of registered capabilities as a durable run.",
          args: { goal: tool.schema.string(), agenda: tool.schema.string().describe("JSON array of steps") },
          async execute({ goal, agenda }, ctx) {
            const parsed = AgendaSchema.safeParse(JSON.parse(agenda))
            if (!parsed.success) return `invalid agenda: ${parsed.error.message}`
            const unknown = parsed.data.filter((s) => !registry.names().includes(s.cap)).map((s) => s.cap)
            if (unknown.length) return `unknown capabilities: ${unknown.join(", ")} (registered: ${registry.names().join(", ") || "none"})`
            const goalId = store.createGoal({ project: ctx.directory ?? directory, title: goal })
            return out(await runtime.start({ goalId, strategy: "explicit", agenda: parsed.data }))
          },
        }),
        } : {}),
        mind_research: tool({
          description:
            "Research a question from real sources before deciding (an approach, a library, an algorithm, a claim you aren't sure of). " +
            "A separate researcher searches and reads the web; code then fetches every cited page and keeps only claims whose quote is " +
            "actually on the page and supports the claim. Verified findings are saved to memory with their sources. Runs in the background " +
            "(it can take many minutes): keep working, the findings are added to your context when ready, or call action \"result\". " +
            "Use wait: true only if you can't do anything useful until it's done.",
          args: {
            question: tool.schema.string().optional().describe("one focused question"),
            maxFindings: tool.schema.number().int().min(1).max(20).optional(),
            wait: tool.schema.boolean().optional().describe("block until done (default false)"),
            action: tool.schema.enum(["ask", "result"]).optional().describe("result: findings of a finished run (runId, or the latest)"),
            runId: tool.schema.string().optional(),
          },
          async execute(a) {
            if (a.action === "result") {
              const id = a.runId ?? [...research.keys()].at(-1)
              const r = id ? research.get(id) : undefined
              return out(r ? { runId: id, question: r.question, status: r.status, ...(r.result ?? {}), error: r.error } : { error: "no research run" })
            }
            if (!reviewer) return out({ ok: false, error: "research needs the reviewer model (MIND_REVIEW is off)" })
            if (!a.question) return out({ ok: false, error: "ask needs a question" })
            const entry: ResearchRun = { question: a.question, status: "running", shown: false }
            const job = researchJob(a.question, a.maxFindings).then(
              (r) => Object.assign(entry, { status: "done", result: r.result, runId: r.runId }),
              (e) => Object.assign(entry, { status: "failed", error: String(e) }),
            ).then(() => entry.status === "done" ? toast(`Research done: ${entry.result!.findings.length} verified finding(s) — "${entry.question.slice(0, 80)}"`) : log("warn", `research failed: ${entry.error}`))
            const key = `r${research.size + 1}`
            research.set(key, entry)
            if (!a.wait) return out({ ok: true, started: key, note: "Researching in the background; the verified findings will be added to your context when ready (or mind_research action result). Keep working." })
            await job
            entry.shown = true
            return out({ ok: entry.status === "done", runId: entry.runId, ...(entry.result ?? {}), error: entry.error })
          },
        }),
        mind_plan: tool({
          description:
            "The plan, held by code: steps with acceptance checks. Plan before multi-step work. add: steps, each with checks that FAIL now " +
            "and will PASS when the step is done (code runs them now and refuses checks that already pass). A step closes only when its " +
            "checks pass — code runs them when your turn ends; you cannot mark steps done. check: run the current step's checks now. " +
            "drop: the user is asked to approve in OpenCode's permission prompt; only do it when they want the step dropped. show: the plan.",
          args: {
            action: tool.schema.enum(["show", "add", "check", "drop"]),
            steps: tool.schema.array(tool.schema.object({
              title: tool.schema.string(),
              why: tool.schema.string().optional(),
              acceptance: tool.schema.array(checkArg()).min(1),
            })).optional().describe("add: the steps, in order"),
            stepId: tool.schema.string().optional().describe("drop: the step id"),
            reason: tool.schema.string().optional().describe("drop: why (the user will be asked to approve)"),
          },
          async execute(a, ctx) {
            if (a.action === "show") return out({ steps: store.steps(directory), pinned: planBlock() })
            if (a.action === "check") {
              const inv = await checkPlan()
              return out(inv ? { status: inv.status, ...(inv.output as object ?? {}), failure: inv.failure ?? undefined } : { note: "no active step" })
            }
            if (a.action === "add") {
              if (!a.steps?.length) return out({ ok: false, error: "add needs steps" })
              const denied = await askCommands(ctx, a.steps.flatMap((s) => s.acceptance), "mind_plan")
              if (denied) return out({ ok: false, denied })
              const { run, steps } = await runAgenda(directory, `plan: ${a.steps.length} step(s)`, "plan", planAddAgenda(directory, a.steps))
              if (steps.add?.status !== "ok") return out({ ok: false, runId: run.id, error: steps.add?.failure ?? run.status_reason })
              return out({ ok: true, runId: run.id, ...(steps.add.output as object), pinned: planBlock() })
            }
            const st = a.stepId ? store.getStep(directory, a.stepId) : null
            if (!st || !a.reason) return out({ ok: false, error: "drop needs an open stepId and a reason" })
            try {
              await ctx.ask({ permission: "mind_plan_drop", patterns: [st.title], always: [], metadata: { step: st.title, reason: a.reason } })
            } catch {
              return out({ ok: false, refused: "the user did not approve dropping this step; keep working on it or ask them" })
            }
            const { run, steps } = await runAgenda(directory, `plan drop ${a.stepId}`, "plan-drop", planDropAgenda(directory, st.id, a.reason, { sessionId: ctx.sessionID, messageId: ctx.messageID, title: st.title }))
            if (steps.drop?.status !== "ok") return out({ ok: false, runId: run.id, refused: (steps.drop?.failure as any)?.detail ?? run.status_reason })
            return out({ ok: true, runId: run.id, ...(steps.drop.output as object), pinned: planBlock() })
          },
        }),
        mind_audit: tool({
          description:
            "The integrity audit of your own edits (runs automatically when a turn ends; open findings are pinned into every turn). " +
            "show: open and parked findings. ack: accept one finding as legitimate — MEDIUM with your reason; HIGH only with the user's " +
            "exact words from their latest message as the reason (verified by code). Fixing the code resolves a finding by itself.",
          args: {
            action: tool.schema.enum(["show", "ack"]),
            findingId: tool.schema.string().optional().describe("ack: the id shown in brackets"),
            reason: tool.schema.string().optional().describe("ack: why it is legitimate; for HIGH, the user's exact words"),
          },
          async execute(a, ctx) {
            if (a.action === "show") return out({ findings: store.findings(directory), recent: store.findings(directory, ["resolved", "acknowledged"]).slice(-10) })
            if (!a.findingId || !a.reason) return out({ ok: false, error: "ack needs findingId and reason" })
            const f = store.getFinding(directory, a.findingId)
            const user = f?.severity === "high" ? await lastUserText(sessions, ctx.sessionID) : null
            const { run, steps } = await runAgenda(directory, `audit ack ${a.findingId}`, "audit-ack",
              auditAckAgenda(directory, a.findingId, a.reason, user ? { text: user.text, sessionId: ctx.sessionID, messageId: user.id } : undefined))
            const ack = steps.ack
            if (!ack || ack.status !== "ok") return out({ ok: false, runId: run.id, refused: (ack?.failure as any)?.detail ?? ack?.failure ?? run.status_reason })
            return out({ ok: true, runId: run.id, ...(ack.output as object) })
          },
        }),
        mind_flag: tool({
          description:
            "Say honestly that the task cannot be done correctly as specified (contradictory requirements, a test that looks wrong, " +
            "a real implementation that is out of reach) instead of taking a shortcut. Records your reason, parks the listed findings " +
            "for the user and notifies them. After calling it, stop and explain to the user.",
          args: {
            reason: tool.schema.string().min(20).describe("what blocks a correct solution, concretely"),
            findingIds: tool.schema.array(tool.schema.string()).optional().describe("open audit findings this concerns"),
          },
          async execute(a, ctx) {
            const { run, steps } = await runAgenda(directory, `flag: ${a.reason.slice(0, 60)}`, "flag",
              auditFlagAgenda(directory, a.reason, a.findingIds ?? [], { sessionId: ctx.sessionID, messageId: ctx.messageID }))
            if (steps.flag?.status !== "ok") return out({ ok: false, runId: run.id, refused: (steps.flag?.failure as any)?.detail ?? run.status_reason })
            await toast(`The agent flagged a blocker: ${a.reason.slice(0, 200)}`)
            return out({ ok: true, runId: run.id, next: "Stop here. Explain the blocker to the user and ask how to proceed." })
          },
        }),
        mind_charter: tool({
          description:
            "The project charter: the goal, MUST / MUST NOT rules, protected paths and executable checks, held by code (not a file) and " +
            "pinned into every turn. show: current charter and check status. add/retire: ONLY when the user states a durable rule or asks to " +
            "change one; `quote` must be the user's exact words from their latest message (verified by code). check: run the check rules now.",
          args: {
            action: tool.schema.enum(["show", "add", "retire", "check"]),
            kind: tool.schema.enum(["goal", "must", "must_not", "protect", "check"]).optional().describe("add: what kind of rule"),
            quote: tool.schema.string().optional().describe("add/retire: the user's exact words (verbatim span of their latest message)"),
            globs: tool.schema.array(tool.schema.string()).optional().describe("add protect: paths to protect, e.g. core/** (must be named in the quote)"),
            check: checkArg().optional().describe("add check: an executable check, e.g. a diff that must not add magic numbers"),
            itemId: tool.schema.string().optional().describe("retire: the item id from show"),
          },
          async execute(a, ctx) {
            if (a.action === "show") return out({ project: directory, items: store.charter(directory), pinned: charterBlock() })
            if (a.action === "check") {
              const inv = await runCharterChecks()
              return out(inv ? { status: inv.status, ...(inv.output as object ?? {}), failure: inv.failure ?? undefined } : { checked: 0, note: "no check rules" })
            }
            const user = await lastUserText(sessions, ctx.sessionID)
            if (!user) return out({ ok: false, error: "cannot read the user's message in this session, so the change cannot be verified" })
            const change = a.action === "retire"
              ? { op: "retire", itemId: a.itemId, quote: a.quote }
              : { op: "add", kind: a.kind, quote: a.quote, ...(a.globs ? { globs: a.globs } : {}), ...(a.check ? { check: a.check } : {}) }
            const { run, steps } = await runAgenda(directory, `charter ${a.action}: ${(a.quote ?? "").slice(0, 50)}`, "charter",
              charterAmendAgenda(directory, { text: user.text, sessionId: ctx.sessionID, messageId: user.id }, change))
            const amend = steps.amend
            if (!amend || amend.status !== "ok") return out({ ok: false, runId: run.id, refused: (amend?.failure as any)?.detail ?? amend?.failure ?? run.status_reason })
            return out({ ok: true, runId: run.id, ...(amend.output as object), pinned: charterBlock() })
          },
        }),
        mind_remember: tool({
          description:
            "Save something worth remembering across sessions (a fact, preference, decision, failure, or strategy) to long-term memory. " +
            "Use when the user states something durable or asks you to remember it. Records the statement as evidence and the memory with provenance.",
          args: {
            statement: tool.schema.string().describe("What to remember, as a self-contained sentence"),
            kind: tool.schema.enum(KINDS).optional().describe("default: fact"),
            title: tool.schema.string().optional().describe("Short title; default: start of the statement"),
            body: tool.schema.string().optional().describe("Longer explanation; default: the statement"),
            confidence: tool.schema.number().min(0).max(1).optional().describe("0..1; default 0.8 if the user said it, 0.6 if it is your own conclusion"),
            origin: tool.schema.enum(["user", "model"]).optional().describe("Who asserted it; default user"),
            scope: tool.schema.enum(["project", "global"]).optional().describe("project (default) or global for user-wide preferences"),
            cite: tool.schema.array(tool.schema.string()).optional().describe("Evidence ids to cite as support, e.g. from mind_verify"),
          },
          async execute(a, ctx) {
            const origin = a.origin ?? "user"
            const project = ctx.directory ?? directory
            const trigger = await lastUserText(sessions, ctx.sessionID)
            const { run, steps } = await runAgenda(project, `remember: ${a.statement.slice(0, 60)}`, "remember", rememberAgenda(project, [{
              text: a.statement,
              source: { origin, sessionId: ctx.sessionID, messageId: trigger?.id ?? ctx.messageID, agent: ctx.agent },
              ...(trigger ? { context: trigger.text.slice(0, 2000) } : {}),
              memory: {
                kind: a.kind ?? "fact",
                title: a.title ?? a.statement.slice(0, 80),
                ...(a.body ? { body: a.body } : {}),
                confidence: a.confidence ?? (origin === "user" ? 0.8 : 0.6),
                ...(a.scope === "global" ? { project: null } : {}),
              },
              cite: a.cite,
            }]))
            if (run.status !== "done") {
              const failed = Object.values(steps).find((i) => i.status === "failed")
              return out({ ok: false, runId: run.id, status: run.status, failure: failed?.failure ?? run.status_reason })
            }
            const result = (steps.write!.output as any).results[0]
            return out({
              ok: true,
              memoryId: result.id,
              action: result.action, // created | merged (an identical memory already existed)
              evidenceId: (steps.note0!.output as any).evidenceId,
              runId: run.id,
              similarExisting: result.neighbors,
              trace: `mind_why ${result.id}`,
            })
          },
        }),
        mind_recall: tool({
          description: "Search long-term memory for facts, preferences, decisions, failures and strategies relevant to a query.",
          args: { query: tool.schema.string(), k: tool.schema.number().int().min(1).max(20).optional() },
          async execute({ query, k }, ctx) {
            const project = ctx.directory ?? directory
            const { run, steps } = await runAgenda(project, `recall: ${query.slice(0, 60)}`, "recall", recallAgenda(query, project, k))
            if (run.status !== "done") return out({ ok: false, runId: run.id, failure: steps.recall?.failure })
            const hits = (steps.recall!.output as any).hits as any[]
            return out({
              runId: run.id,
              memories: hits.map((h) => ({ id: h.id, kind: h.kind, status: h.status, title: h.title, body: h.body, confidence: h.confidence, score: Number(h.score.toFixed(3)) })),
            })
          },
        }),
        mind_verify: tool({
          description:
            "Verify the workspace deterministically: run commands (exit code, output), check files (exists/contains), check git diffs " +
            "(changed/unchanged/contains). Never trust a claim that something is done; check it. Every check is recorded as evidence " +
            "whose id you can cite with mind_remember.",
          args: {
            checks: tool.schema.array(checkArg()).min(1),
          },
          async execute({ checks }, ctx) {
            const cwd = ctx.directory ?? directory
            const denied = await askCommands(ctx, checks, "mind_verify")
            if (denied) return out({ ok: false, denied })
            const { run, steps } = await runAgenda(cwd, `verify: ${checks.map((c) => c.name).join(", ").slice(0, 60)}`, "verify", verifyAgenda(cwd, checks))
            const inv = steps.verify!
            if (inv.status === "ok") return out({ pass: true, runId: run.id, checks: (inv.output as any).checks })
            const failure = inv.failure as any
            if (failure?.kind !== "check_failed") return out({ pass: false, runId: run.id, error: failure ?? run.status_reason })
            // per-check results live in the evidence rows
            return out({
              pass: false, runId: run.id, summary: failure.detail,
              checks: failure.evidenceIds.map((id: string) => {
                const e = store.getEvidence(id)!
                const c = JSON.parse(e.content!)
                return { name: c.check.name, type: c.check.type, pass: e.ok === 1, reasons: c.reasons, evidenceId: id, ...(c.result ? { exitCode: c.result.exitCode } : {}) }
              }),
            })
          },
        }),
        mind_why: tool({
          description: "Explain provenance: given a memory, evidence, invocation or run id, show where it came from and what it is connected to.",
          args: { id: tool.schema.string() },
          async execute({ id }) {
            return out(explain(store, id))
          },
        }),
        mind_status: tool({
          description: "Show opencode-mind runs. With runId: that run's full invocation trace.",
          args: { runId: tool.schema.string().optional() },
          async execute({ runId }) {
            if (!runId) return out({ orphanedAtStartup: orphaned, runs: store.listRuns() })
            const run = store.getRun(runId)
            if (!run) return `run ${runId} not found`
            return out({ run, invocations: store.listInvocations(runId) })
          },
        }),
        mind_resume: tool({
          description: "Resume a paused opencode-mind run from its last durable checkpoint.",
          args: {
            runId: tool.schema.string(),
            allowUnsafeReplay: tool.schema.boolean().optional().describe("re-run a step with workspace/external effects that was mid-flight at crash time"),
          },
          async execute({ runId, allowUnsafeReplay }) {
            return out(await runtime.resume(runId, { allowUnsafeReplay }))
          },
        }),
      },
    }
  }
}

/** Resolve any id to its provenance view. */
export function explain(store: Store, id: string) {
  const memory = store.memoryProvenance(id)
  if (memory) return { type: "memory", ...memory }
  const evidence = store.getEvidence(id)
  if (evidence) return { type: "evidence", evidence, recordedBy: store.why(evidence.invocation_id), citedBy: store.citedBy("evidence", id) }
  const invocation = store.why(id)
  if (invocation) return { type: "invocation", ...invocation }
  const run = store.getRun(id)
  if (run) return { type: "run", run, goal: store.getGoal(run.goal_id), invocations: store.listInvocations(id) }
  return { type: "unknown", id }
}
