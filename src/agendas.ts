// Agenda builders: workflows as data. Each returns Step[] for the interpreter; none of them
// executes anything. Capabilities are referenced by name only.
import type { Step } from "./orchestration/interpreter.ts"
import type { NoteSource } from "./capabilities/evidence.ts"

export type Statement = {
  text: string
  source: NoteSource
  context?: string
  memory: { kind: string; title: string; body?: string; confidence: number; project?: string | null }
  /** Extra existing evidence ids to cite alongside the statement (e.g. verify results). */
  cite?: string[]
}

/** note each statement as evidence, then write all memories in one atomic step citing their notes. */
export function rememberAgenda(project: string, statements: Statement[]): Step[] {
  const notes: Step[] = statements.map((s, i) => ({
    key: `note${i}`, cap: "evidence.note", input: { text: s.text, source: s.source, ...(s.context ? { context: s.context } : {}) },
  }))
  const write: Step = {
    key: "write",
    cap: "memory.write",
    input: {
      project,
      memories: statements.map((s, i) => ({
        kind: s.memory.kind,
        title: s.memory.title,
        body: s.memory.body ?? s.text,
        confidence: s.memory.confidence,
        ...(s.memory.project !== undefined ? { project: s.memory.project } : {}),
        derivedFrom: [
          { type: "evidence", id: { $from: `note${i}`, path: "evidenceId" } },
          ...(s.cite ?? []).map((id) => ({ type: "evidence", id })),
        ],
      })),
    },
  }
  return [...notes, write]
}

export const recallAgenda = (query: string, project: string, k = 5): Step[] => [
  { key: "recall", cap: "memory.recall", input: { query, project, k } },
]

export const verifyAgenda = (cwd: string, checks: unknown[]): Step[] => [{ key: "verify", cap: "verify", input: { cwd, checks } }]

/** Record the user's message as evidence, then let charter.amend verify the change against it. */
export function charterAmendAgenda(project: string, user: { text: string; sessionId: string; messageId: string }, change: unknown): Step[] {
  return [
    { key: "note", cap: "evidence.note", input: { text: user.text.slice(0, 10_000), source: { origin: "user", sessionId: user.sessionId, messageId: user.messageId } } },
    { key: "amend", cap: "charter.amend", input: { project, userMessage: { text: user.text, evidenceId: { $from: "note", path: "evidenceId" } }, change } },
  ]
}

export const charterCheckAgenda = (project: string): Step[] => [{ key: "check", cap: "charter.check", input: { project, cwd: project } }]

export const auditAgenda = (project: string, sessionId: string | undefined, changes: unknown[], testLiterals: string[], protectedGlobs: string[] = []): Step[] => [
  { key: "audit", cap: "audit.diff", input: { project, ...(sessionId ? { sessionId } : {}), changes, testLiterals, protectedGlobs } },
]

/** Accept a finding. High severity: the user's message is recorded and the reason must quote it. */
export function auditAckAgenda(project: string, findingId: string, reason: string, user?: { text: string; sessionId: string; messageId: string }): Step[] {
  if (!user) return [{ key: "ack", cap: "audit.ack", input: { project, findingId, reason } }]
  return [
    { key: "note", cap: "evidence.note", input: { text: user.text.slice(0, 10_000), source: { origin: "user", sessionId: user.sessionId, messageId: user.messageId } } },
    { key: "ack", cap: "audit.ack", input: { project, findingId, reason, userMessage: { text: user.text, evidenceId: { $from: "note", path: "evidenceId" } } } },
  ]
}

/** The agent says the task can't be done honestly as specified: record why, park the findings for the user. */
export const auditFlagAgenda = (project: string, reason: string, findingIds: string[], source: { sessionId: string; messageId?: string }): Step[] => [
  { key: "note", cap: "evidence.note", input: { text: reason.slice(0, 10_000), source: { origin: "model", ...source } } },
  { key: "flag", cap: "audit.flag", input: { project, findingIds, evidenceId: { $from: "note", path: "evidenceId" } } },
]

export const reviewRulesAgenda = (project: string, sessionId: string, messages: { id: string; text: string }[]): Step[] => [
  { key: "rules", cap: "review.rules", input: { project, sessionId, messages } },
]

/**
 * Independent review of a turn's changes; choices that belong to the user go to the council; then
 * the grounded verdicts are applied to the findings.
 */
export const reviewDiffAgenda = (project: string, sessionId: string, input: { request: string | null; rules: unknown[]; changes: unknown[]; candidates: unknown[] },
  council: { models: string[]; outputs: unknown[] }): Step[] => [
  { key: "review", cap: "review.diff", input: { project, ...input } },
  { key: "council", cap: "council.judge", input: { project, request: input.request, decisions: { $from: "review", path: "decisions" }, outputs: council.outputs, models: council.models } },
  {
    key: "triage", cap: "audit.triage",
    input: {
      project, sessionId,
      reviewEvidenceId: { $from: "review", path: "evidenceId" },
      candidates: { $from: "review", path: "candidates" },
      other: { $from: "review", path: "other" },
      violations: { $from: "review", path: "violations" },
      decisions: { $from: "council", path: "decisions" },
    },
  },
]

/** What the agent told the user, checked against what its tools returned. */
export const reviewClaimsAgenda = (project: string, sessionId: string, turn: { said: string; outputs: unknown[] }): Step[] => [
  { key: "claims", cap: "review.claims", input: { project, said: turn.said, outputs: turn.outputs } },
  { key: "triage", cap: "audit.triage", input: { project, sessionId, reviewEvidenceId: { $from: "claims", path: "evidenceId" }, claims: { $from: "claims", path: "flagged" } } },
]

export const planAddAgenda = (project: string, steps: unknown[]): Step[] => [{ key: "add", cap: "plan.add", input: { project, cwd: project, steps } }]
export const planCheckAgenda = (project: string): Step[] => [{ key: "check", cap: "plan.check", input: { project, cwd: project } }]
/** Scope is the user's: a step is dropped only after they approve it in OpenCode's permission prompt. */
export const planDropAgenda = (project: string, stepId: string, reason: string, approval: { sessionId: string; messageId?: string; title: string }): Step[] => [
  { key: "note", cap: "evidence.note", input: { text: `user approved dropping step "${approval.title}": ${reason}`.slice(0, 10_000), source: { origin: "user", sessionId: approval.sessionId, messageId: approval.messageId } } },
  { key: "drop", cap: "plan.drop", input: { project, stepId, reason, consent: { via: "permission", evidenceId: { $from: "note", path: "evidenceId" } } } },
]
