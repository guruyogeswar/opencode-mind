# opencode-mind — design v1

> **Historical document.** This is the proposal written before the code (2026-10-08). The plugin that was built differs:
> `understand`, `execute`, `reflect`, `alternatives`, `decide`, the strategy templates and the `/mind` commands below were
> not built, and the charter, sandbox, integrity audit and claims audit came later. The [README](../README.md) describes
> what exists.

Baseline (verified before writing this):
- OpenCode 1.18.35, `@opencode-ai/plugin` 1.18.35. Plugins run in Bun 1.3.14, which has `bun:sqlite` (SQLite 3.53).
- LangGraph JS 1.4.21 + `@langchain/langgraph-checkpoint-sqlite` 1.0.4 **run inside an OpenCode plugin**. Tested: parallel `Send` fan-out, reducer join, `interrupt()`, SQLite checkpoints, resume via `Command({resume})` **in a second OpenCode process**, `getStateHistory`.
- Caveat found: the official SQLite saver needs `better-sqlite3`, which **Bun refuses to load**. A 10-line adapter over `bun:sqlite` (pragma shim, `null→undefined` on `.get`) makes it work. opencode-langgraph solved the same problem with its own file-based saver.

---

## Decision summary

1. **The architecture is the capabilities and the agent state, not the workflow.** Capabilities are typed, executable services with explicit input/output schemas, side-effect classes, provenance and typed failures. The orchestrator composes them.
2. **The workflow is data.** A run executes an *agenda*: an ordered or DAG list of capability invocations. Strategy templates seed it, the `plan` capability proposes changes, and deterministic policy decides whether to accept them. The LangGraph graph is a small, generic *interpreter* of agendas. It is not one hand-wired pipeline.
3. **Adopt LangGraph now** as the orchestration substrate (§H). It provides durability, fan-out/join, interrupts and history, and all four were verified working today. A custom runner would rebuild exactly those. Lock-in is kept small by using LangGraph only for control flow: no LangChain models, tools, messages or memory.
4. **SQLite stays the persistence layer** for durable agent state. It is our own schema, readable with `sqlite3`. LangGraph checkpoints sit in the same file but are treated as *resume data*, never as the source of truth or the audit log.
5. **Every LLM call goes through OpenCode** (child sessions + agents), so model choice, permissions and tools stay OpenCode's job.

---

## A. Revised architecture

```
┌──────────────────────────────────────────────────────────────────────────┐
│ 1. OPENCODE RUNTIME  (native, unchanged)                                 │
│    models · sessions/child sessions · agents · permissions · tools ·     │
│    MCP · commands · compaction · event bus · TUI                         │
└───────────────▲───────────────────────────────────────▲──────────────────┘
                │ ctx.llm (child session per call)      │ hooks (evidence)
┌───────────────┴───────────────────────────────────────┴──────────────────┐
│ 4. ORCHESTRATION  (LangGraph, thin)                                      │
│    interpreter graph:  select ─► invoke ─► gate ─► select … ─► END       │
│    policies (pure code) · strategy templates (data) · Send fan-out ·     │
│    interrupt/resume · checkpointer(bun:sqlite)                           │
└───────────────┬──────────────────────────────────────────────────────────┘
                │ registry.invoke(name, input, ctx)
┌───────────────▼──────────────────────────────────────────────────────────┐
│ 3. INTELLIGENCE SERVICES  (capabilities, engine-agnostic)                │
│  memory.recall · memory.write · understand · plan · execute · verify ·   │
│  reflect · research · alternatives · council · decide  (+ future ones)   │
│  each = schema in/out + mechanism + validator + typed failures           │
└───────┬───────────────────────────────────────────────┬──────────────────┘
        │ store API (only writer of domain state)       │ ctx.tools
┌───────▼──────────────────────────────┐   ┌────────────▼─────────────────┐
│ 2. DURABLE AGENT STATE  (SQLite)     │   │ 5. EXECUTION TOOLS           │
│ goals · runs · invocations(trace) ·  │   │ OpenCode built-ins (fs, bash,│
│ memories · edges · plans · tasks ·   │   │ edit, webfetch, websearch),  │
│ evidence · decisions · positions ·   │   │ MCP (GitHub, search, DBs),   │
│ sources · claims · lg_checkpoints    │   │ Bun.$ for verification cmds  │
└──────────────────────────────────────┘   └──────────────────────────────┘
```

Dependency rule: arrows only point down or sideways. Capabilities never import LangGraph. The orchestrator never touches SQL except through the checkpointer. OpenCode knows nothing about any of this, apart from the plugin's tools and commands.

---

## B. Capability interfaces

### B.1 Contract

```ts
type SideEffect = "none" | "reads_state" | "writes_state" | "workspace" | "external"

interface Capability<I, O> {
  name: string                        // "memory.recall"
  version: number                     // bump on contract change; recorded in trace
  input: ZodType<I>
  output: ZodType<O>
  effects: SideEffect[]               // policy uses this (e.g. no "workspace" during dry-run)
  cost: "free" | "cheap" | "llm" | "multi_llm"   // policy budget gating
  run(input: I, ctx: CapCtx): Promise<O>         // throws CapFailure only
}

interface CapCtx {
  runId: string; goalId: string; invocationId: string
  store: Store                         // typed repo, no raw SQL
  llm: Llm                             // OpenCode child-session gateway
  tools: { sh(cmd, opts): Promise<CmdResult>; git: Git }
  evidence(e: EvidenceIn): EvidenceId  // records observation, returns id
  usedMemories(ids: MemoryId[]): void  // provenance
  signal: AbortSignal
}

interface Llm {   // implementation 1: OpenCode client.session.create({parentID}) + prompt
                  // implementation 2: scripted fake for tests
  structured<T>(req: { agent: string; prompt: string; schema: ZodType<T>;
                       model?: string; maxRetries?: number }): Promise<{ value: T; sessionId: string; tokens: number }>
  act(req: { agent: string; prompt: string }): Promise<{ sessionId: string; tokens: number }>  // for execute
}

type CapFailure =
  | { kind: "invalid_input"; detail }    // caller bug → abort run
  | { kind: "invalid_output"; detail }   // LLM produced junk after retries → retry/escalate
  | { kind: "precondition"; detail }     // e.g. no plan to execute → replan
  | { kind: "check_failed"; evidenceIds }// verification negative → replan
  | { kind: "budget"; detail }           // tokens/time exceeded → escalate
  | { kind: "external"; detail; retryable: boolean }   // network, MCP down
  | { kind: "needs_human"; question }    // → interrupt
```

Every invocation, success or failure, writes one `invocations` row (§C), plus links to the evidence and memories it used. A capability's output contains **ids into durable state**, never large blobs.

### B.2 Capabilities and their mechanisms

"Mechanism" means what actually executes. The LLM is one component inside a capability and is always fenced by a validator.

| Capability | Input → Output | Mechanism (deterministic part **bold**) | Failure handling |
|---|---|---|---|
| `memory.recall` | `{query, kinds?, k, goalId?}` → `MemoryRef[]{id, score, why}` | **FTS5 bm25 × recency decay × confidence × kind weight; filters by project, `status=active`; follows `supersedes` edges to the newest version** | none (empty is valid) |
| `memory.write` | `{candidates: MemoryIn[]}` → `{written[], merged[], conflicts[]}` | **Near-duplicate check (FTS neighbours, same kind), provenance required (`source_invocation`), contradiction ⇒ `contradicts` edge + `contested` status, supersession rules by evidence strength.** LLM only adjudicates flagged conflicts. | rejects any memory without provenance |
| `understand` | `{request, recalled[]}` → `TaskSpec{goal, criteria[{text, check_cmd?}], unknowns[], risk, suggested_strategy}` | LLM structured + **validator: ≥1 criterion; `check_cmd` must parse and its binary must exist in the worktree** | `invalid_output` → retry, then `needs_human` |
| `plan` | `{spec, recalled[], prior_plan?, failure?}` → `PlanVersion{tasks DAG, agenda_patch?}` | LLM proposes; **validator: acyclic, every dependency exists, every criterion has exactly one owning task, every task has a check or a reviewable criterion; diff against the prior version is stored with a reason** | invalid DAG → retry with validator errors fed back |
| `execute` | `{taskId}` → `{changed_files[], evidenceIds[]}` | Child session with the OpenCode `build` agent. **Outcome is taken from observation (`git diff` before/after + `tool.execute.after` events), not from the agent's message** | no diff when one was expected → `check_failed` |
| `verify` | `{taskId \| planId}` → `Verdict{per_criterion[{pass, mechanical, evidenceId}]}` | **Runs `check_cmd`s via `Bun.$`, recording exit code and truncated output.** Only uncheckable criteria go to the `mind-verifier` agent, which receives the diff + criterion and never the executor's self-report | any fail → `check_failed` with evidence |
| `reflect` | `{runId}` → `Reflection` (schema below) | **Computes the facts first: planned vs done, attempts, failed criteria, durations, plan versions.** The LLM then only proposes learnings, and **the validator drops any learning that doesn't cite existing evidence/invocation ids** | `invalid_output` → store the computed facts only |
| `research` (phase 2) | `{questions[]}` → `{sourceIds[], claimIds[], contradictions[], synthesis}` | query generation (LLM) → search (MCP) → fetch → **content hash, dedupe** → claim extraction (LLM) with **verbatim quotes that must substring-match the fetched text** → **cluster claims, mark `contradicts` edges** → synthesis that **must cite claim ids** | unverifiable quotes are dropped and counted |
| `alternatives` | `{spec, constraints, recalled[]}` → `Option[]{id, summary, tradeoffs, assumptions}` | LLM + **dedupe + minimum-distinctness check** | fewer than 2 distinct → returns 1, tagged `no_real_choice` |
| `council` | `{question, optionIds[], seats[]}` → `{positionIds[], tally, dissent}` | **Seats run in parallel (LangGraph `Send`) and blind (no seat sees another's round-1 output).** Each returns `Position{scores per criterion, objections, evidenceIds}`. **Deterministic tally (weighted scores, dissent = objections marked blocking).** | a seat failing does not fail the council; it is recorded as an abstention |
| `decide` | `{optionIds, positionIds?, evidence}` → `Decision{chosen, rejected[], rationale, confidence, reversible}` | **If the tally shows a clear winner (margin > θ, no blocking dissent), pick it with no LLM.** Otherwise the `mind-arbiter` agent synthesizes, and must address every blocking objection by id | unresolved blocking dissent → `needs_human` |

Reflection output (structured, not prose):
```ts
{ facts: { planned, completed, failed, attempts, planVersions, duration },   // computed
  outcome: "success" | "partial" | "failure",
  failures: { taskId, cause, evidenceIds[] }[],
  learnings: { kind: "strategy"|"failure"|"fact"|"preference", title, body, confidence, citeIds[] }[],
  beliefUpdates: { memoryId, action: "reinforce"|"weaken"|"supersede"|"retract", reason, citeIds[] }[],
  strategyFeedback?: { strategy, keep: boolean, reason } }               // feeds template stats
```

---

## C. State model

There are two kinds of state, deliberately kept apart:

- **Durable agent state** (ours, SQLite tables, the source of truth, outlives runs and engines).
- **Orchestration state** (LangGraph channels, per run/thread, *ids + control data only*, resumable).

### C.1 Durable agent state (SQLite, `~/.local/share/opencode-mind/mind.db`)

```sql
goals(id, project, title, status, created_at, updated_at)       -- long-horizon unit; spans runs
runs(id, goal_id, strategy, status, lg_thread_id, started_at, ended_at, parent_run)

invocations(id, run_id, seq, capability, cap_version, status,   -- THE trace / audit log
            input_json, output_json, failure_json,
            selected_by,          -- 'template' | 'policy:<rule>' | 'plan:<plan_version>' | 'human'
            decision_id,          -- why this step (when chosen by a decision)
            session_ids, agent, model, tokens, started_at, ended_at, lg_checkpoint_id)
invocation_memories(invocation_id, memory_id, score)            -- what memories influenced it
evidence(id, invocation_id, kind, ref, content, ok, created_at) -- cmd|diff|file|source|review|tool_event

memories(id, project, kind, title, body, confidence, status,    -- episode|decision|belief|preference|
         source_invocation, created_at, last_used_at, use_count)--   failure|strategy|fact
memories_fts(title, body)                                       -- FTS5
edges(src_type, src, dst_type, dst, rel, note, created_by, created_at)
      -- rel: supports|contradicts|supersedes|derived_from|about|caused|alternative_to|cites

plans(id, goal_id, version, parent_version, reason, created_by_invocation)
tasks(id, plan_id, ord, title, depends_on_json, criteria_json, status, attempts)

options(id, run_id, summary, tradeoffs_json, assumptions_json)
positions(id, run_id, seat, option_scores_json, objections_json, evidence_ids_json)
decisions(id, run_id, question, chosen_option, rejected_json, rationale, confidence,
          reversible, method)  -- 'tally' | 'arbiter' | 'human'

sources(id, url, title, fetched_at, content_hash, text_path)    -- phase 2
claims(id, source_id, text, quote, confidence)                  -- phase 2

lg_checkpoints, lg_writes                                       -- LangGraph saver tables (resume only)
```

Answering your traceability questions using only this schema:

| Question | Query |
|---|---|
| Why was this action selected? | `invocations.selected_by` + `decision_id` → `decisions` |
| What information was available? | `invocations.input_json` (ids) → memories/evidence/claims |
| What memories influenced it? | `invocation_memories` |
| What agents participated? | `invocations.agent/session_ids`; `positions.seat` |
| What alternatives were considered? | `options` + `decisions.rejected_json` |
| What evidence supported it? | `edges rel=supports/cites` → `evidence`, `claims` |
| What happened after execution? | later `invocations` of `verify` in the same run + `evidence` |
| What was learned? | `memories where source_invocation in (reflect invocations of run)` |
| What changed since last attempt? | diff of `plans` versions per goal + memories created between runs |

### C.2 Orchestration state (LangGraph `Annotation`)

```ts
const RunState = Annotation.Root({
  runId:    Annotation<string>,
  goalId:   Annotation<string>,
  agenda:   Annotation<Step[]>,        // remaining steps; replaced whole by gate/policies
  cursor:   Annotation<StepResult | null>,
  results:  Annotation<Record<string, Ref>>({ reducer: merge }),  // stepId → ids returned
  attempts: Annotation<Record<string, number>>({ reducer: merge }),
  budget:   Annotation<{ tokens: number; llmCalls: number }>,
  status:   Annotation<"running" | "waiting_human" | "done" | "failed">,
})
type Step = { id: string; cap: string; input: InputSpec; parallel?: Step[];  // fan-out group
              when?: Condition; selectedBy: string; decisionId?: string }
type InputSpec = Record<string, Literal | { from: stepId; path: string }>   // wire outputs → inputs
```

Rules: no memory bodies, plan text or transcripts in graph state, only ids. The orchestration state of a finished run can be deleted without losing anything a human or a later run needs.

---

## D. Orchestration model

### D.1 The interpreter graph (the only graph in M1)

```
START ─► select ──(agenda empty)──────────────────────────────► finish ─► END
            │
            ├─(step.parallel)─► Send(invoke, s) × n ─┐
            └─(single)────────► invoke ──────────────┴─► gate ─► select
                                                         │
                                                  (needs_human) ─► interrupt() ─► gate
```

- **select**: pops the next step whose `when` holds and whose inputs are resolvable, and runs the *admission policies* (budget, effects allowed, cost class). It returns `Command({goto})`.
- **invoke**: resolves `InputSpec`, calls `registry.invoke(cap, input, ctx)`, writes the `invocations` row, and returns a `StepResult` (ok + output refs, or a typed failure). This is the *only* place capabilities are called.
- **gate**: applies *transition policies* to the result and may **rewrite the agenda**:

| Rule | Trigger | Agenda effect |
|---|---|---|
| `retry_invalid_output` | `invalid_output`, attempts < 2 | re-queue the same step |
| `replan_on_check_failed` | `check_failed` from verify | insert `plan(failure=…)` → `execute` → `verify` for the affected tasks; attempts++ |
| `escalate_strategy` | 2nd `check_failed` on a `quick` strategy | splice in `recall(failures)` + `alternatives` + `decide` before replanning |
| `council_on_risk` | `understand.risk = high` or a decision with `reversible=false` | insert `alternatives → council → decide` before `plan` |
| `accept_plan_patch` | `plan` returned an `agenda_patch` | validate it (known caps, effects allowed, budget) → splice; reject with a recorded reason otherwise |
| `ask_human` | `needs_human` or budget exhausted | `interrupt({question})` |
| `fail_run` | `invalid_input`, non-retryable `external`, attempts exhausted | agenda := `[reflect, memory.write]`, status failed |

Every rewrite is recorded with `selected_by='policy:<rule>'`, so "why did this step happen" always has an answer.

- **finish**: closes the run and writes the run summary to the parent OpenCode session.

### D.2 Where agendas come from (dynamic composition)

1. **Strategy templates** are data in `strategies/*.json`. Examples:
   - `quick`: `recall → plan → execute → verify`
   - `standard`: `recall → understand → plan → execute → verify → reflect → memory.write`
   - `deliberate`: `understand → research → recall → alternatives → council → decide → plan → execute → verify → reflect → memory.write`
2. **Selection**: `/mind <task>` picks `standard` by default, or uses an explicit `--strategy`. Once `understand` runs, its `suggested_strategy` is a *proposal*, and the `accept_plan_patch` policy decides whether to switch.
3. **Plan-proposed patches**: `plan` can emit capability steps such as "research X before task 3". Policy validates them before they enter the agenda.
4. **Policy rewrites** (D.1) handle failure and risk.
5. **Learning**: `reflect.strategyFeedback` is stored per strategy as success rate, cost and replans. M1 only records these. Using them for selection comes later.

The LLM *proposes* composition changes; deterministic policy *disposes*. That boundary is what keeps it from being "prompts disguised as intelligence".

### D.3 Long-horizon (designed now, built later)
- A `goal` holds many runs. Each run is a LangGraph thread (`thread_id = run.id`).
- Multi-run autonomy is a scheduler (later: `session.idle` or cron) that picks open goals, builds the next run's agenda from the goal's current plan version, and starts it. No new orchestration concept is needed.
- Process restart: on plugin load, runs with `status=running` are resumed from their last checkpoint, or marked `paused` when the last step had `workspace` effects. Those wait for `/mind-resume`.

---

## E. What should be OpenCode-native

| Concern | OpenCode feature |
|---|---|
| All model calls | child sessions via `client.session.create({parentID})` + prompt; the model is chosen per agent |
| Roles (planner, verifier, reflector, seats, arbiter) | `.opencode/agents/mind-*.md`: prompt + model + **tool allowlist** (seats and verifier are read-only) |
| Code changes, shell, files | built-in `build` agent + tools inside `execute` |
| Permissions / autonomy level | OpenCode permission config; we never bypass `ctx.ask` |
| Web search / fetch | built-in `websearch`/`webfetch`; MCP servers if needed |
| User entry points | commands `/mind`, `/mind-resume`, `/mind-why`, `/mind-goals` |
| Agent-callable access to state | plugin tools `mind_recall`, `mind_remember`, `mind_status`, `mind_why` (thin wrappers over capabilities) |
| Evidence capture | `tool.execute.after`, `file.edited`, `session.idle` events |
| Context survival | `experimental.session.compacting` re-injects a run pointer (isolated in one file because it's experimental) |
| Transcripts | stay in OpenCode's DB; we store `session_ids` as provenance |

## F. What we implement

- Capability contract, registry and the `CapFailure` taxonomy.
- `Store`: schema, migrations (`PRAGMA user_version`), typed repos, FTS scoring.
- `Llm` gateway over OpenCode child sessions (structured output + zod + in-session retry) and its test fake.
- Capability mechanisms and validators (§B.2): scoring, DAG validator, criterion ownership, quote matching, tally, provenance checks, contradiction marking.
- Interpreter graph + policies + strategy templates.
- `bun:sqlite` adapter for the LangGraph saver (~10 lines, plus a test that guards against Bun/saver upgrades).
- Trace queries (`mind_why`).

Estimated size for M1: ~1.5–2k lines of TypeScript, mostly in capabilities and validators. The orchestration part should be about 200 lines. If it grows much past that, something is in the wrong layer.

## G. What we delegate

| To | What |
|---|---|
| **LangGraph JS** | durable step execution, checkpointing, `Send` fan-out + reducer joins, `interrupt`/resume, state history, recursion/limits |
| **SQLite (bun:sqlite)** | storage, FTS5, transactions, WAL concurrency |
| **OpenCode** | everything in §E |
| **MCP ecosystem** | GitHub, extra search engines (SearXNG/Brave/Exa), DBs, browser |
| **Project toolchains** | test runners, compilers and linters as `check_cmd`s |
| **Later / optional** | embeddings (sqlite-vec, or opencode-mem as a recall backend behind `memory.recall`), megamemory as a concept-graph view, opencode-langgraph patterns |

Explicitly **not** used from LangChain: chat models, prompts, tools, retrievers, memory classes, LangSmith. Only `@langchain/langgraph` and its required peer `@langchain/core`.

---

## H. Migration cost: custom runner vs LangGraph

What a custom runner must eventually provide, and what each choice costs:

| Feature needed by the roadmap | Custom runner | LangGraph JS |
|---|---|---|
| Durable step commits + resume | build (~100 LOC) | built in, verified |
| Parallel fan-out + join (council, research) | build (~100–150 LOC, tricky with partial failure) | `Send` + reducers, verified |
| Human interrupt mid-run, resume across process | build (~80 LOC) | `interrupt`/`Command`, verified |
| State history / replay for debugging | build or skip | `getStateHistory`, verified |
| Subgraphs (council or research as subgraph) | build | built in |
| Streaming progress to the TUI | build | `stream` modes |

**Path 1: custom now, LangGraph later.** Build cost is about 400–500 LOC plus tests for features LangGraph already has. Migration means rewriting the runner, draining or converting in-flight runs (checkpoint formats aren't compatible), re-testing resume semantics, and auditing capabilities for runner-specific assumptions. Those assumptions are the hidden cost: retry and partial-write behaviour leak into capability code. Expected total: **2–4 days of throwaway work, plus migration risk.**

**Path 2: LangGraph now.** Costs:
- **Dependencies:** ~93 MB including `better-sqlite3`, which is unusable under Bun anyway. Vendoring the ~300-line MIT saver onto `bun:sqlite` drops it.
- **Recursion limit:** the default of 25 super-steps must be raised for agenda loops (select→invoke→gate is 3 per step).
- **Inspectability:** checkpoints are serialized blobs. Mitigated because our `invocations` table is the audit log.
- **Bun compatibility:** guarded by the spike as a test.
- **API churn:** v1 has been GA since Oct 2025, and we use a small surface.

Exit cost later is small: the interpreter is ~200 LOC, capabilities never import LangGraph, and durable state is ours. Only in-flight threads need draining.

**Recommendation: Path 2.** The migration cost of Path 1 is low *only if* capabilities are engine-agnostic. That discipline is required in both paths, so writing a runner first just adds throwaway work. Adopting LangGraph is reversible because its role is kept thin.

What would change this: if LangGraph's checkpoint semantics fight the agenda-rewrite pattern in practice (e.g. `Command`/`Send` interplay breaks resume). Slice test S4 (below) is designed to surface that within the first week.

---

## I. Minimal vertical slice: tests the architecture, not a pipeline

### Built
- Store (goals, runs, invocations, invocation_memories, evidence, memories+FTS, edges, plans, tasks, options, positions, decisions).
- Registry + `Llm` (OpenCode + fake) + interpreter graph + 4 policies (`retry_invalid_output`, `replan_on_check_failed`, `council_on_risk`, `fail_run`) + vendored saver on `bun:sqlite`.
- Capabilities: `memory.recall`, `memory.write`, `plan`, `execute`, `verify`, `reflect`, `alternatives`, `council` (2 seats), `decide` (tally only, plus arbiter on a tie).
- Strategies: `quick` and `deliberate`.
- `/mind`, `/mind-resume`, `mind_why`.

### Not built yet
`understand` as a separate capability (folded into `plan` input for now), `research`, embeddings, scheduler, UI.

### Architecture tests (fake `Llm`, deterministic, `bun test`)

| # | Proves | Test |
|---|---|---|
| S1 | **Composition is data** | the same registry runs `quick` and `deliberate`; the graph code is identical; the trace shows different capability sequences |
| S2 | **Dynamic agenda** | a failing check makes `verify` return `check_failed`; the policy inserts `plan → execute → verify`; the second attempt passes; trace rows have `selected_by='policy:replan_on_check_failed'` |
| S3 | **Risk-triggered deliberation** | the same task with `risk:high` gets `alternatives → council → decide` spliced in; with `risk:low` it doesn't |
| S4 | **Fan-out + durability** | 2 council seats run in parallel; the process is killed after seat 1 commits; on restart only seat 2 re-runs, then tally and decide |
| S5 | **Interrupt** | a tie with blocking dissent makes `decide` raise `needs_human`; the run pauses; `Command({resume})` in a new process continues |
| S6 | **Capability swap** | `memory.recall` is replaced with an alternate implementation (e.g. recency-only); no orchestration file changes; the tests still pass |
| S7 | **Cross-run learning** | run 1 fails, reflects and writes a `failure` memory; run 2 on a related goal has that memory in `invocation_memories` for its `plan` step |
| S8 | **Traceability** | `mind_why(<execute invocation of run 2>)` returns: selected_by, plan version, memories used (incl. run 1's), decision + rejected options, verify evidence |
| S9 | **Provenance enforcement** | `memory.write` rejects a learning without `citeIds`; `reflect` drops uncited learnings and records the count |

### Live smoke test (real OpenCode, a real model)
A toy repo with a deliberately failing test. Measure: structured-output parse failures per capability, tokens per capability, wall time, replans, and verify pass rate. These numbers decide what phase 2 needs.

### Build order
1. Store + saver adapter + migrations (tests: schema, FTS scoring, saver round-trip under Bun).
2. Registry + `CapFailure` + fake `Llm` + interpreter + policies with stub capabilities → **S1, S2, S4, S5 pass using stubs.** This validates the orchestration model before any real capability exists.
3. Real `memory.*`, `plan` (DAG validator), `execute`, `verify` → S6, S7.
4. `alternatives`, `council`, `decide`, `reflect` → S3, S8, S9.
5. OpenCode `Llm`, agents, commands, tools → live smoke test + measurements.

Phases after the slice: research (B.2 mechanism) → `understand` split out + strategy-selection learning → knowledge consolidation/embeddings → goals scheduler for multi-run autonomy.

---

## Risks specific to this revision

| Risk | Mitigation |
|---|---|
| Bun ↔ LangGraph saver drift on upgrades | vendored saver + saver round-trip test in CI |
| Agenda rewriting makes runs hard to follow | every rewrite is a trace row with a rule name; `mind_why` prints the agenda diff |
| Policies grow into a second prompt-like blob | policies are pure functions with unit tests; adding a rule needs a slice-style test |
| Capability contracts churn | `cap_version` in the trace; strategies pin versions only if needed |
| Graph state bloat → slow checkpoints | ids only (enforced by a size assertion in `gate`) |
| Structured-output reliability | measured in the live smoke test; per-agent model override in agent md |
