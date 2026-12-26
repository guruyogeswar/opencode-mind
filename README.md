# opencode-mind

A plugin that gives the [OpenCode](https://opencode.ai) AI coding agent a memory it can trace, and checks its work
instead of trusting what it says.

AI coding agents forget your rules in long sessions, say "done" without checking, and sometimes weaken a test to make
it pass. This plugin keeps goals, rules, plans and evidence in a local SQLite database that the agent can't quietly
rewrite, and compares what the agent says with what its tools actually returned.

**Built with:** TypeScript, Bun, LangGraph, SQLite (FTS5) and bubblewrap.

## What it does

- **Remembers with evidence.** Every memory links back to the message or check it came from.
- **Holds your rules in code.** Goals, rules and protected paths are sent again on every turn, so they survive when a
  long conversation is compacted. A rule must quote your exact words, so the agent can't invent one.
- **Protects files.** Shell commands run in a Linux sandbox where protected paths are read-only.
- **Runs real checks.** A plan step needs a check that fails first, and closes only when code sees it pass.
- **Looks for shortcuts.** It flags deleted or weakened tests, hard-coded answers, stubs, swallowed errors and more.
- **Checks claims.** It compares the agent's report with that turn's tool output and marks what isn't supported.
- **Leaves decisions to you.** If the agent changes a default or threshold, commits are blocked until you accept it.

## How it works

```mermaid
flowchart TB
    U[You] --> OC[OpenCode agent]
    OC -->|tool calls and hooks| P[Plugin<br>src/plugin.ts]
    P -->|before a command or edit| G[Guards<br>charter rules + sandbox]
    P --> O[Orchestration<br>LangGraph interpreter]
    O --> C[Capabilities<br>memory, verify, plan, audit,<br>review, research, council]
    C --> S[(SQLite<br>runs, evidence, memories,<br>findings, plan)]
    C -->|judgment calls| R[Separate reviewer models]
    P -->|rules, current step, open findings| OC
```

A run is a list of steps held as data. LangGraph runs the steps and lets an interrupted run continue in a new process.
Every step is saved with its input, output and evidence, so `mind_why` can explain where something came from.

| Path | Purpose |
|---|---|
| `src/plugin.ts` | OpenCode hooks and tools |
| `src/capabilities/` | Memory, verify, plan, audit, review, research, council |
| `src/orchestration/` | LangGraph interpreter and a checkpoint saver for Bun's SQLite |
| `src/charter/` | Rule checks and the shell sandbox |
| `src/audit/` | Change tracking and shortcut detectors |
| `src/store/` | Database schema, migrations and queries |

The [original design proposal](docs/original-design.md) explains the early reasoning. Parts of it were never built.

## Install

You need [OpenCode](https://opencode.ai), [Bun](https://bun.sh), and Linux or WSL. For the sandbox, also install
bubblewrap (`sudo apt install bubblewrap`).

```bash
git clone https://github.com/guruyogeswar/opencode-mind.git
cd opencode-mind
bun install
```

Add the full path of the folder to `~/.config/opencode/opencode.json`, then restart OpenCode:

```json
{ "plugin": ["/full/path/to/opencode-mind"] }
```

To try it without touching your saved data, run OpenCode in a test folder with a separate data directory:

```bash
mkdir -p /tmp/mind-try && cd /tmp/mind-try && git init -q
MIND_DATA_DIR=/tmp/mind-try/data opencode
```

To uninstall, remove the plugin entry. Your data stays in `~/.local/share/opencode-mind/` until you delete it.

## Use it

Talk to OpenCode normally. The agent decides when to use these tools, or you can ask for one:

| Tool | Say something like |
|---|---|
| `mind_remember`, `mind_recall` | "Remember that staging resets every Sunday." / "What do you remember about deploys?" |
| `mind_verify` | "Verify the tests pass and nothing outside src/ changed." |
| `mind_charter` | "The core/ folder is frozen. Record that in the charter." |
| `mind_plan` | "Plan this first, with the tests as acceptance checks." |
| `mind_audit` | "Show the audit findings." |
| `mind_research` | "Research how X handles Y before choosing." |
| `mind_why`, `mind_status`, `mind_resume` | "Why do you believe that? Use mind_why." |
| `mind_flag` | The agent uses this to say a task can't be done correctly as asked |

Sentences you start with words such as "Remember that", "From now on", "Always" or "Never" are saved automatically.

## What is enforced, and what is only detected

| Rule | How | Strength |
|---|---|---|
| Protected paths, file tools | The write is refused before it runs | **Enforced** |
| Protected paths, shell | Mounted read-only with bubblewrap | **Enforced**, only if `bwrap` works. Otherwise a pattern check and a finding afterwards |
| The plugin's own data and OpenCode's config | Read-only in the sandbox, refused to file tools | **Enforced**, with the same limit |
| Commit, push, merge, tag | Refused while serious findings are open or charter checks fail | **Enforced** when the agent does it |
| Rule text and accepting serious findings | Code checks for your exact words | **Enforced** |
| Shortcuts in code | Patterns suggest, a reviewer model decides | Judged by a model |
| Goals and rules written as prose | A reviewer model checks each turn's changes | Judged by a model |
| The agent's claims | Compared with the turn's tool output | Judged by a model, blocks nothing |
| Decisions that are yours | Several models judge the evidence, then you decide | Judged by models, **commits blocked** |

## Privacy

- The database stays on your computer.
- **Automatic review sends your messages, code changes and tool output to the reviewer models' providers.** By default
  these are free OpenCode models. Choose your own, or turn review off, before using this on private code.
- `mind_research` fetches web pages.

## Settings

Choose models in `~/.config/opencode-mind/config.json`. The agent can't edit this file while the sandbox is on.

```json
{
  "reviewModel": "provider/model",
  "researchModel": "provider/model",
  "councilModels": ["provider/model", "provider/model"]
}
```

| Variable | Effect |
|---|---|
| `MIND_REVIEW=off` | Turn off the reviewer models |
| `MIND_CAPTURE=off` | Turn off automatic saving of what you say |
| `MIND_SANDBOX=off` | Turn off the shell sandbox |
| `MIND_REVIEW_MODEL`, `MIND_RESEARCH_MODEL`, `MIND_COUNCIL` | Choose models, instead of the file |
| `MIND_DATA_DIR`, `MIND_CONFIG_DIR` | Move the data or settings folder |

## Tests

```bash
bun test                          # unit, crash and resume, and end-to-end tests
bun run typecheck
MIND_LIVE=1 bun test tests/live   # optional: real models, slow, results vary
```

The end-to-end tests load the plugin in a real OpenCode process with scripted tool calls and no model. They are skipped
if OpenCode isn't installed. These tests show that the rules in the code work. **They don't measure how accurate the
reviewer models are.**

To see how noisy the shortcut patterns are on your own code, run `bun tools/detector_precision.ts <repo> 300`.

## Known limits

- This is an early version (0.0.1), developed on WSL and not tested on macOS or Windows.
- Reviewer models make mistakes, and free ones have rate limits.
- Changes made by shell commands outside a git repository aren't audited.
- Files created later that match a wildcard rule such as `db/*.sql` aren't read-only in the sandbox. The audit still
  reports changes to them.
- `sudo` doesn't work inside the sandbox.

## Licence

[MIT](LICENSE)
