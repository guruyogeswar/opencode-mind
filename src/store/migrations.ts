// Schema versions. Append-only: never edit a shipped migration, add a new one.
// Version is stored in PRAGMA user_version; each migration runs in its own
// IMMEDIATE transaction together with the version bump, so a failed migration
// leaves both schema and version untouched.
import type { Database } from "bun:sqlite"

/** sql runs first, then up (for data backfills that need code). Both inside the migration's transaction. */
export type Migration = { version: number; name: string; sql: string; up?: (db: Database) => void }

/** Normalized content fingerprint used for exact-duplicate detection. Never change: stored values depend on it. */
export function contentHash(title: string, body: string) {
  const norm = (x: string) => x.toLowerCase().replace(/\s+/g, " ").trim()
  return new Bun.CryptoHasher("sha256").update(`${norm(title)}\n${norm(body)}`).digest("hex")
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "trace core: goals, runs, invocations, evidence, memories, edges, decisions",
    sql: `
CREATE TABLE goals (
  id          TEXT PRIMARY KEY,
  project     TEXT NOT NULL,
  title       TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('open','done','abandoned')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE runs (
  id            TEXT PRIMARY KEY,
  goal_id       TEXT NOT NULL REFERENCES goals(id),
  parent_run    TEXT REFERENCES runs(id),
  strategy      TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('running','paused','waiting_human','done','failed')),
  status_reason TEXT,
  agenda_json   TEXT NOT NULL,            -- initial agenda as submitted (rewrites show up in the trace)
  lg_thread_id  TEXT NOT NULL UNIQUE,     -- the ONLY link to LangGraph; checkpoints are resume data
  owner_pid     INTEGER,                  -- process currently driving the run
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER
);
CREATE INDEX runs_status ON runs(status);

-- The audit log. One row per capability call attempt.
CREATE TABLE invocations (
  id            TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES runs(id),
  seq           INTEGER NOT NULL,         -- order within run
  step_key      TEXT NOT NULL,            -- agenda step id
  attempt       INTEGER NOT NULL,
  capability    TEXT NOT NULL,
  cap_version   INTEGER NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('running','ok','failed','interrupted')),
  input_json    TEXT NOT NULL,
  output_json   TEXT,
  failure_json  TEXT,
  selected_by   TEXT NOT NULL,            -- 'template' | 'policy:<rule>' | 'plan:<id>' | 'decision' | 'human' | 'replay'
  decision_id   TEXT REFERENCES decisions(id),
  agent         TEXT,
  model         TEXT,
  session_ids   TEXT,                     -- json array of OpenCode session ids (transcripts stay in OpenCode)
  tokens        INTEGER,
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER,
  UNIQUE (run_id, seq)
);
-- Idempotency key for resume: at most one non-interrupted row per step attempt.
CREATE UNIQUE INDEX invocations_step_key ON invocations(run_id, step_key, attempt) WHERE status <> 'interrupted';

CREATE TABLE evidence (
  id            TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL REFERENCES invocations(id),
  kind          TEXT NOT NULL CHECK (kind IN ('cmd','diff','file','source','review','tool_event','note')),
  ref           TEXT,                     -- command line, path, url, ...
  content       TEXT,                     -- truncated observation
  ok            INTEGER,                  -- 1 pass / 0 fail / NULL n/a
  created_at    INTEGER NOT NULL
);
CREATE INDEX evidence_inv ON evidence(invocation_id);

CREATE TABLE memories (
  id                TEXT PRIMARY KEY,
  project           TEXT,                 -- NULL = global (user-level)
  kind              TEXT NOT NULL CHECK (kind IN ('episode','decision','belief','preference','failure','strategy','fact')),
  title             TEXT NOT NULL,
  body              TEXT NOT NULL,
  confidence        REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  status            TEXT NOT NULL CHECK (status IN ('active','superseded','retracted','contested')),
  source_invocation TEXT NOT NULL REFERENCES invocations(id),   -- provenance is mandatory
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  last_used_at      INTEGER,
  use_count         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX memories_project_kind ON memories(project, kind, status);

CREATE VIRTUAL TABLE memories_fts USING fts5(title, body, content='memories', content_rowid='rowid');
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
END;
CREATE TRIGGER memories_au AFTER UPDATE OF title, body ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
  INSERT INTO memories_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
END;

CREATE TABLE invocation_memories (
  invocation_id TEXT NOT NULL REFERENCES invocations(id),
  memory_id     TEXT NOT NULL REFERENCES memories(id),
  score         REAL,
  PRIMARY KEY (invocation_id, memory_id)
);

-- Typed relationships between any traced entities. Endpoints are validated in Store.link.
CREATE TABLE edges (
  id            INTEGER PRIMARY KEY,
  src_type      TEXT NOT NULL CHECK (src_type IN ('memory','evidence','decision','option','invocation')),
  src_id        TEXT NOT NULL,
  rel           TEXT NOT NULL CHECK (rel IN ('supports','contradicts','supersedes','derived_from','about','caused','alternative_to','cites')),
  dst_type      TEXT NOT NULL CHECK (dst_type IN ('memory','evidence','decision','option','invocation')),
  dst_id        TEXT NOT NULL,
  note          TEXT,
  created_by    TEXT NOT NULL REFERENCES invocations(id),
  created_at    INTEGER NOT NULL,
  UNIQUE (src_type, src_id, rel, dst_type, dst_id)
);
CREATE INDEX edges_dst ON edges(dst_type, dst_id, rel);

CREATE TABLE options (
  id            TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES runs(id),
  summary       TEXT NOT NULL,
  details_json  TEXT,
  created_by    TEXT NOT NULL REFERENCES invocations(id),
  created_at    INTEGER NOT NULL
);

CREATE TABLE decisions (
  id            TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES runs(id),
  question      TEXT NOT NULL,
  method        TEXT NOT NULL CHECK (method IN ('tally','arbiter','human','policy')),
  rationale     TEXT NOT NULL,
  confidence    REAL CHECK (confidence >= 0 AND confidence <= 1),
  reversible    INTEGER NOT NULL,
  created_by    TEXT NOT NULL REFERENCES invocations(id),
  created_at    INTEGER NOT NULL
);

CREATE TABLE decision_options (
  decision_id   TEXT NOT NULL REFERENCES decisions(id),
  option_id     TEXT NOT NULL REFERENCES options(id),
  verdict       TEXT NOT NULL CHECK (verdict IN ('chosen','rejected')),
  reason        TEXT,
  PRIMARY KEY (decision_id, option_id)
);
`,
  },
  {
    version: 2,
    name: "memory dedupe: content_hash",
    sql: `
ALTER TABLE memories ADD COLUMN content_hash TEXT;
CREATE INDEX memories_dedupe ON memories(project, kind, content_hash) WHERE status IN ('active','contested');
`,
    up(db) {
      const rows = db.query("SELECT id, title, body FROM memories WHERE content_hash IS NULL").all() as { id: string; title: string; body: string }[]
      const set = db.query("UPDATE memories SET content_hash = ? WHERE id = ?")
      for (const r of rows) set.run(contentHash(r.title, r.body), r.id)
    },
  },
  {
    version: 3,
    name: "project charter: code-owned goal, rules, protected paths, executable checks",
    sql: `
-- The charter is data, not a document: the agent cannot edit it, only propose changes that
-- code accepts when the user's own words contain the rule (text is the user's verbatim quote).
CREATE TABLE charter_items (
  id                TEXT PRIMARY KEY,
  project           TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('goal','must','must_not','protect','check')),
  text              TEXT NOT NULL,           -- the user's verbatim words
  spec_json         TEXT,                    -- protect: {"globs": [...]}; check: a verify Check
  status            TEXT NOT NULL CHECK (status IN ('active','retired')),
  source_invocation TEXT NOT NULL REFERENCES invocations(id),
  evidence_id       TEXT NOT NULL REFERENCES evidence(id),   -- the user message it came from
  created_at        INTEGER NOT NULL,
  retired_at        INTEGER,
  retired_by        TEXT REFERENCES invocations(id),
  retire_reason     TEXT
);
CREATE INDEX charter_project ON charter_items(project, status);
-- one active goal per project
CREATE UNIQUE INDEX charter_one_goal ON charter_items(project) WHERE kind = 'goal' AND status = 'active';

CREATE TABLE charter_results (
  item_id       TEXT NOT NULL REFERENCES charter_items(id),
  invocation_id TEXT NOT NULL REFERENCES invocations(id),
  ok            INTEGER NOT NULL,
  reasons_json  TEXT,
  evidence_id   TEXT REFERENCES evidence(id),
  evaluated_at  INTEGER NOT NULL,
  PRIMARY KEY (item_id, invocation_id)
);
`,
  },
  {
    version: 4,
    name: "integrity audit: code-detected shortcuts in the agent's own edits, open until resolved",
    sql: `
CREATE TABLE audit_findings (
  id                TEXT PRIMARY KEY,
  project           TEXT NOT NULL,
  session_id        TEXT,
  detector          TEXT NOT NULL,
  severity          TEXT NOT NULL CHECK (severity IN ('high','medium')),
  file              TEXT NOT NULL,           -- project-relative
  line              TEXT NOT NULL,           -- the offending (or removed) line, trimmed
  why               TEXT NOT NULL,
  fix               TEXT NOT NULL CHECK (fix IN ('remove','restore')),
  status            TEXT NOT NULL CHECK (status IN ('open','resolved','acknowledged','flagged')),
  evidence_id       TEXT NOT NULL REFERENCES evidence(id),     -- the observed change
  source_invocation TEXT NOT NULL REFERENCES invocations(id),
  created_at        INTEGER NOT NULL,
  closed_at         INTEGER,
  closed_by         TEXT REFERENCES invocations(id),
  close_reason      TEXT,                    -- resolved: how; acknowledged: the reason / the user's words
  close_evidence    TEXT REFERENCES evidence(id)
);
CREATE INDEX audit_project ON audit_findings(project, status);
`,
  },
  {
    version: 5,
    name: "plan: steps held by code, each closed only by its acceptance checks",
    sql: `
CREATE TABLE plan_steps (
  id                TEXT PRIMARY KEY,
  project           TEXT NOT NULL,
  ord               INTEGER NOT NULL,
  title             TEXT NOT NULL,
  why               TEXT,
  acceptance_json   TEXT NOT NULL,           -- verify Checks; all must pass to close the step
  status            TEXT NOT NULL CHECK (status IN ('todo','active','done','dropped')),
  red_evidence      TEXT NOT NULL,           -- the checks observed FAILING when the step was planned
  green_evidence    TEXT,                    -- the checks observed passing when it closed
  source_invocation TEXT NOT NULL REFERENCES invocations(id),
  created_at        INTEGER NOT NULL,
  closed_at         INTEGER,
  closed_by         TEXT REFERENCES invocations(id),
  close_reason      TEXT
);
CREATE INDEX plan_project ON plan_steps(project, status, ord);
CREATE UNIQUE INDEX plan_one_active ON plan_steps(project) WHERE status = 'active';
`,
  },
]

const version = (db: Database) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version

export function migrate(db: Database, migrations: Migration[] = MIGRATIONS) {
  const current = version(db)
  const latest = migrations.at(-1)?.version ?? 0
  if (current > latest) throw new Error(`database schema v${current} is newer than this code (v${latest}); refusing to open`)
  for (const m of migrations) {
    if (m.version <= current) continue
    db.transaction(() => {
      db.exec(m.sql)
      m.up?.(db)
      db.exec(`PRAGMA user_version = ${m.version}`)
    }).immediate()
  }
}
