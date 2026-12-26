import type Database from 'better-sqlite3';

/**
 * Each entry moves the database from version `index` to `index + 1` (`PRAGMA user_version`).
 * Append new migrations; never edit one that has shipped.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE users (
    id             TEXT PRIMARY KEY,
    github_user_id INTEGER UNIQUE,
    login          TEXT NOT NULL,
    display_name   TEXT NOT NULL,
    is_fixture     INTEGER NOT NULL CHECK (is_fixture IN (0, 1)),
    created_at     TEXT NOT NULL,
    CHECK ((is_fixture = 1 AND github_user_id IS NULL) OR (is_fixture = 0 AND github_user_id IS NOT NULL))
  );
  CREATE UNIQUE INDEX users_fixture_login ON users (login) WHERE is_fixture = 1;

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX sessions_user ON sessions (user_id);
  CREATE INDEX sessions_expires ON sessions (expires_at);

  CREATE TABLE github_tokens (
    user_id            TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    access_token_enc   TEXT NOT NULL,
    refresh_token_enc  TEXT,
    access_expires_at  TEXT,
    refresh_expires_at TEXT,
    updated_at         TEXT NOT NULL
  );

  CREATE TABLE projects (
    id                TEXT PRIMARY KEY,
    user_id           TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    mode              TEXT NOT NULL CHECK (mode IN ('fixture', 'live')),
    repo_id           INTEGER NOT NULL,
    repo_full_name    TEXT NOT NULL,
    installation_id   INTEGER,
    default_branch    TEXT NOT NULL,
    access_state      TEXT NOT NULL CHECK (access_state IN ('ok', 'revoked', 'unknown')),
    access_checked_at TEXT,
    created_at        TEXT NOT NULL,
    UNIQUE (user_id, mode, repo_id),
    UNIQUE (id, user_id)
  );

  CREATE TABLE runs (
    id                    TEXT PRIMARY KEY,
    project_id            TEXT NOT NULL,
    user_id               TEXT NOT NULL,
    mode                  TEXT NOT NULL CHECK (mode IN ('fixture', 'live')),
    commit_sha            TEXT NOT NULL,
    commit_summary        TEXT NOT NULL,
    commit_committed_at   TEXT,
    checks_requested      TEXT NOT NULL,
    idempotency_key       TEXT NOT NULL UNIQUE,
    snapshot_id           TEXT NOT NULL,
    lab_job_id            TEXT,
    state                 TEXT NOT NULL CHECK (state IN ('queued', 'running', 'complete', 'failed')),
    attempt               INTEGER NOT NULL,
    progress              TEXT,
    failure               TEXT,
    commit_relations      TEXT NOT NULL,
    lab_runner            TEXT,
    lab_worker_id         TEXT,
    lab_unreachable_since TEXT,
    reconciled            INTEGER NOT NULL CHECK (reconciled IN (0, 1)),
    created_at            TEXT NOT NULL,
    started_at            TEXT,
    finished_at           TEXT,
    UNIQUE (id, project_id),
    FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX runs_project_created ON runs (project_id, created_at);
  CREATE INDEX runs_user ON runs (user_id);
  CREATE INDEX runs_state ON runs (state, created_at);

  CREATE TABLE check_results (
    id            TEXT PRIMARY KEY,
    run_id        TEXT NOT NULL,
    project_id    TEXT NOT NULL,
    check_id      TEXT NOT NULL,
    check_version TEXT NOT NULL,
    kind          TEXT NOT NULL,
    outcome       TEXT NOT NULL,
    summary       TEXT NOT NULL,
    reason        TEXT,
    duration_ms   INTEGER NOT NULL,
    position      INTEGER NOT NULL,
    FOREIGN KEY (run_id, project_id) REFERENCES runs (id, project_id) ON DELETE CASCADE
  );
  CREATE INDEX check_results_run ON check_results (run_id, position);

  CREATE TABLE observations (
    id              TEXT PRIMARY KEY,
    check_result_id TEXT NOT NULL REFERENCES check_results (id) ON DELETE CASCADE,
    run_id          TEXT NOT NULL,
    project_id      TEXT NOT NULL,
    key             TEXT NOT NULL,
    title           TEXT NOT NULL,
    status          TEXT NOT NULL,
    severity        TEXT NOT NULL,
    expected        TEXT NOT NULL,
    observed        TEXT NOT NULL,
    location        TEXT NOT NULL,
    remediation     TEXT,
    position        INTEGER NOT NULL,
    UNIQUE (id, project_id)
  );
  CREATE INDEX observations_check ON observations (check_result_id, position);
  CREATE INDEX observations_run ON observations (run_id);

  CREATE TABLE evidence (
    id              TEXT PRIMARY KEY,
    observation_id  TEXT NOT NULL REFERENCES observations (id) ON DELETE CASCADE,
    check_result_id TEXT NOT NULL,
    run_id          TEXT NOT NULL,
    project_id      TEXT NOT NULL,
    type            TEXT NOT NULL,
    summary         TEXT NOT NULL,
    data            TEXT NOT NULL,
    redactions      TEXT NOT NULL,
    position        INTEGER NOT NULL
  );
  CREATE INDEX evidence_observation ON evidence (observation_id, position);
  CREATE INDEX evidence_run ON evidence (run_id);

  CREATE TABLE findings (
    id                   TEXT PRIMARY KEY,
    project_id           TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    check_id             TEXT NOT NULL,
    key                  TEXT NOT NULL,
    kind                 TEXT NOT NULL CHECK (kind IN ('failed_assertion', 'source_suspicion')),
    title                TEXT NOT NULL,
    severity             TEXT NOT NULL,
    status               TEXT NOT NULL CHECK (status IN ('open', 'verified_fixed', 'no_longer_flagged')),
    first_run_id         TEXT NOT NULL,
    last_seen_run_id     TEXT NOT NULL,
    last_seen_commit_sha TEXT NOT NULL,
    resolved_run_id      TEXT,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    UNIQUE (project_id, check_id, key),
    UNIQUE (id, project_id),
    FOREIGN KEY (first_run_id, project_id) REFERENCES runs (id, project_id),
    FOREIGN KEY (last_seen_run_id, project_id) REFERENCES runs (id, project_id),
    FOREIGN KEY (resolved_run_id, project_id) REFERENCES runs (id, project_id)
  );
  CREATE INDEX findings_project_status ON findings (project_id, status, updated_at);

  CREATE TABLE finding_events (
    id             TEXT PRIMARY KEY,
    finding_id     TEXT NOT NULL,
    project_id     TEXT NOT NULL,
    run_id         TEXT NOT NULL,
    observation_id TEXT REFERENCES observations (id) ON DELETE SET NULL,
    type           TEXT NOT NULL,
    detail         TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    FOREIGN KEY (finding_id, project_id) REFERENCES findings (id, project_id) ON DELETE CASCADE,
    FOREIGN KEY (run_id, project_id) REFERENCES runs (id, project_id) ON DELETE CASCADE
  );
  CREATE INDEX finding_events_finding ON finding_events (finding_id, created_at);
  CREATE INDEX finding_events_run ON finding_events (run_id, created_at);
  CREATE INDEX finding_events_observation ON finding_events (observation_id);

  -- A composite key cannot null only observation_id on delete, so the project match is enforced here.
  CREATE TRIGGER finding_events_observation_project_insert
  BEFORE INSERT ON finding_events
  WHEN NEW.observation_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM observations o WHERE o.id = NEW.observation_id AND o.project_id = NEW.project_id)
  BEGIN
    SELECT RAISE(ABORT, 'finding event observation belongs to another project');
  END;
  CREATE TRIGGER finding_events_observation_project_update
  BEFORE UPDATE OF observation_id, project_id ON finding_events
  WHEN NEW.observation_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM observations o WHERE o.id = NEW.observation_id AND o.project_id = NEW.project_id)
  BEGIN
    SELECT RAISE(ABORT, 'finding event observation belongs to another project');
  END;

  CREATE TABLE assistant_messages (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    project_id TEXT NOT NULL,
    role       TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content    TEXT NOT NULL,
    citations  TEXT NOT NULL,
    source     TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX assistant_messages_scope ON assistant_messages (user_id, project_id, created_at);

  CREATE TABLE project_notes (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    project_id TEXT NOT NULL,
    body       TEXT NOT NULL,
    author     TEXT NOT NULL CHECK (author IN ('user', 'assistant')),
    created_at TEXT NOT NULL,
    FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX project_notes_scope ON project_notes (user_id, project_id, created_at);
  `,
  // Settings that belong to the database itself. `github_issuer` ties a live database to one
  // GitHub instance, because users are keyed by GitHub's numeric account id, which is only
  // unique within one instance. An existing database records the instance it next starts with.
  `
  CREATE TABLE instance_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // An operator approves repositories by owner/name; names can be reused, so each approved name is
  // bound to the repository id it was first seen with on a GitHub instance (see src/github/real.ts).
  `
  CREATE TABLE approved_repo_bindings (
    instance  TEXT NOT NULL,
    full_name TEXT NOT NULL,
    repo_id   INTEGER NOT NULL,
    bound_at  TEXT NOT NULL,
    PRIMARY KEY (instance, full_name)
  );
  `,
  // The exact job request of a run, recorded before the lab is called, so that a submission
  // whose answer was lost can be sent again with the same idempotency key. Older rows keep NULL.
  `
  ALTER TABLE runs ADD COLUMN lab_request TEXT;
  `,
  // Commit relations confirmed by GitHub, per project and commit pair, so that a relation
  // learned for one run serves every run (in both directions). Unknown is never stored.
  // Each check result keeps the coverage its source review reported (NULL: none reported).
  // The finding ledger reads one check's results of a project at a time (src/reviews/ledger.ts).
  `
  CREATE TABLE commit_relations (
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    base_sha   TEXT NOT NULL,
    head_sha   TEXT NOT NULL,
    relation   TEXT NOT NULL CHECK (relation IN ('ahead', 'behind', 'diverged')),
    checked_at TEXT NOT NULL,
    PRIMARY KEY (project_id, base_sha, head_sha)
  );
  -- Only rows holding a JSON object are read (one malformed value must not stop the upgrade),
  -- and only keys that are full lowercase commit ids.
  INSERT OR IGNORE INTO commit_relations (project_id, base_sha, head_sha, relation, checked_at)
    SELECT r.project_id, j.key, r.commit_sha, j.value, r.created_at
    FROM runs r,
      json_each(CASE WHEN json_valid(r.commit_relations) AND json_type(r.commit_relations) = 'object' THEN r.commit_relations ELSE '{}' END) j
    WHERE j.value IN ('ahead', 'behind', 'diverged') AND j.key <> r.commit_sha
      AND length(j.key) = 40 AND j.key NOT GLOB '*[^0-9a-f]*';

  ALTER TABLE check_results ADD COLUMN coverage TEXT;
  CREATE INDEX check_results_project_check ON check_results (project_id, check_id);
  `,
  // An assistant question and its answers share a turn id, so overlapping questions are never
  // paired with each other's answers. Rows written before this have none and are paired as before.
  `
  ALTER TABLE assistant_messages ADD COLUMN turn_id TEXT;
  `,
  // A user's conversation with their personal agent. It belongs to the user, not to a project:
  // the personal agent talks about all of the user's projects.
  `
  CREATE TABLE personal_agent_messages (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content    TEXT NOT NULL,
    citations  TEXT NOT NULL,
    source     TEXT NOT NULL,
    created_at TEXT NOT NULL,
    turn_id    TEXT
  );
  CREATE INDEX personal_agent_messages_user ON personal_agent_messages (user_id, created_at);
  `,
  // Runs on the agent host that are not known to be over: written before a run is started and
  // removed once it has ended and its session is deleted. What a process left behind is stopped and
  // cleaned up by the next one (src/hermes/agents.ts). `run_id` is NULL
  // until the host has said it. No question and no user is in here, only the agent's name.
  `
  CREATE TABLE agent_runs (
    id         TEXT PRIMARY KEY,
    agent_name TEXT NOT NULL,
    run_id     TEXT,
    started_at TEXT NOT NULL
  );
  `,
  // What a run asked of each model, as the lab reported it (NULL: nothing reported).
  `
  ALTER TABLE runs ADD COLUMN model_usage TEXT;
  `,
  // Chats: a user has any number of conversations with their personal agent (project_id NULL)
  // and with the assistant of each of their projects, and every message belongs to one of them.
  // The messages stored before this become one chat per user (and per project for the
  // assistant), named "Earlier conversation", so nothing that was said is lost.
  // `last_message_at` orders the list of chats; it is the time the chat was made until a
  // message is stored in it.
  `
  CREATE TABLE chats (
    id              TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    project_id      TEXT,
    title           TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    last_message_at TEXT NOT NULL,
    FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX chats_scope ON chats (user_id, project_id, last_message_at);

  ALTER TABLE personal_agent_messages ADD COLUMN chat_id TEXT REFERENCES chats (id) ON DELETE CASCADE;
  ALTER TABLE assistant_messages ADD COLUMN chat_id TEXT REFERENCES chats (id) ON DELETE CASCADE;

  INSERT INTO chats (id, user_id, project_id, title, created_at, last_message_at)
    SELECT 'chat_' || lower(hex(randomblob(12))), user_id, NULL, 'Earlier conversation', MIN(created_at), MAX(created_at)
    FROM personal_agent_messages GROUP BY user_id;
  UPDATE personal_agent_messages SET chat_id =
    (SELECT c.id FROM chats c WHERE c.user_id = personal_agent_messages.user_id AND c.project_id IS NULL);

  INSERT INTO chats (id, user_id, project_id, title, created_at, last_message_at)
    SELECT 'chat_' || lower(hex(randomblob(12))), user_id, project_id, 'Earlier conversation', MIN(created_at), MAX(created_at)
    FROM assistant_messages GROUP BY user_id, project_id;
  UPDATE assistant_messages SET chat_id =
    (SELECT c.id FROM chats c WHERE c.user_id = assistant_messages.user_id AND c.project_id = assistant_messages.project_id);

  CREATE INDEX personal_agent_messages_chat ON personal_agent_messages (chat_id, created_at);
  CREATE INDEX assistant_messages_chat ON assistant_messages (chat_id, created_at);
  `,
  // What each answer to a question cost in tokens, as the model server or the agent host reported
  // it: one row per answered call of the personal agent or of a project's assistant (reviews keep
  // theirs in runs.model_usage). Numbers only: no question, no answer and no agent name is in
  // here. The rows belong to the user and to no chat, so deleting a chat leaves the sums as they
  // were. The three counts are NULL together when the reply came without usable counts.
  // `project_id` is the project of an assistant's answer and is not a reference: it only says
  // where the tokens went.
  `
  CREATE TABLE token_use (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    mode          TEXT NOT NULL CHECK (mode IN ('fixture', 'live')),
    source        TEXT NOT NULL CHECK (source IN ('personal_agent', 'assistant')),
    project_id    TEXT,
    model         TEXT NOT NULL,
    input_tokens  INTEGER,
    output_tokens INTEGER,
    total_tokens  INTEGER,
    created_at    TEXT NOT NULL
  );
  CREATE INDEX token_use_user ON token_use (user_id, mode, created_at);
  `,
  // Which chat holds what was said before chats existed, for the pages of that time: they knew
  // one conversation per user (and per project for the assistant), and such a page, still open in
  // a browser, sends its question without naming a chat. No row: nothing was said then. A row
  // whose chat_id is NULL: that chat was deleted, or may have been, so none can be named.
  // The title does not tell, because it can be edited and any chat can be given the same one. The
  // id does: the migration to chats made its ids of 24 hex digits, the site makes them of 16
  // characters (src/core/ids.ts). Where there are chats but none of that kind, it is not known
  // whether there was one.
  `
  CREATE TABLE earlier_chats (
    user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    project_id TEXT,
    chat_id    TEXT UNIQUE REFERENCES chats (id) ON DELETE SET NULL,
    FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX earlier_chats_scope ON earlier_chats (user_id, ifnull(project_id, ''));

  INSERT INTO earlier_chats (user_id, project_id, chat_id)
    SELECT user_id, project_id, MAX(CASE WHEN length(id) = 29 AND substr(id, 6) NOT GLOB '*[^0-9a-f]*' THEN id END)
    FROM chats GROUP BY user_id, project_id;
  `,
  // Messages without a chat. A site of the version before chats can still be running when a newer
  // one has upgraded the database, and it stores its answers without a chat, where no page and no
  // search finds them. The rule is a trigger and not a repair by the site, because a trigger also
  // runs when that older site writes, so there is no moment at which such a message is missing:
  // it joins the chat of the question with the same turn id, or else the chat of what was said
  // before chats existed, which is made when there is none.
  // First the same for the messages that earlier upgrades left behind.
  `
  UPDATE personal_agent_messages SET chat_id =
    (SELECT q.chat_id FROM personal_agent_messages q
     WHERE q.user_id = personal_agent_messages.user_id AND q.turn_id = personal_agent_messages.turn_id AND q.role = 'user' AND q.chat_id IS NOT NULL)
    WHERE chat_id IS NULL;
  INSERT INTO chats (id, user_id, project_id, title, created_at, last_message_at)
    SELECT 'chat_' || lower(hex(randomblob(12))), m.user_id, NULL, 'Earlier conversation', MIN(m.created_at), MAX(m.created_at)
    FROM personal_agent_messages m
    WHERE m.chat_id IS NULL AND NOT EXISTS (SELECT 1 FROM earlier_chats e WHERE e.user_id = m.user_id AND e.project_id IS NULL AND e.chat_id IS NOT NULL)
    GROUP BY m.user_id;
  UPDATE assistant_messages SET chat_id =
    (SELECT q.chat_id FROM assistant_messages q
     WHERE q.user_id = assistant_messages.user_id AND q.project_id = assistant_messages.project_id AND q.turn_id = assistant_messages.turn_id AND q.role = 'user' AND q.chat_id IS NOT NULL)
    WHERE chat_id IS NULL;
  INSERT INTO chats (id, user_id, project_id, title, created_at, last_message_at)
    SELECT 'chat_' || lower(hex(randomblob(12))), m.user_id, m.project_id, 'Earlier conversation', MIN(m.created_at), MAX(m.created_at)
    FROM assistant_messages m
    WHERE m.chat_id IS NULL AND NOT EXISTS (SELECT 1 FROM earlier_chats e WHERE e.user_id = m.user_id AND e.project_id = m.project_id AND e.chat_id IS NOT NULL)
    GROUP BY m.user_id, m.project_id;
  INSERT INTO earlier_chats (user_id, project_id, chat_id)
    SELECT c.user_id, c.project_id, c.id FROM chats c
    WHERE length(c.id) = 29 AND substr(c.id, 6) NOT GLOB '*[^0-9a-f]*' AND NOT EXISTS (SELECT 1 FROM earlier_chats e WHERE e.chat_id = c.id)
    ON CONFLICT (user_id, ifnull(project_id, '')) DO UPDATE SET chat_id = excluded.chat_id;
  UPDATE personal_agent_messages SET chat_id =
    (SELECT e.chat_id FROM earlier_chats e WHERE e.user_id = personal_agent_messages.user_id AND e.project_id IS NULL)
    WHERE chat_id IS NULL;
  UPDATE assistant_messages SET chat_id =
    (SELECT e.chat_id FROM earlier_chats e WHERE e.user_id = assistant_messages.user_id AND e.project_id = assistant_messages.project_id)
    WHERE chat_id IS NULL;
  UPDATE chats SET last_message_at = MAX(last_message_at,
    ifnull((SELECT MAX(m.created_at) FROM personal_agent_messages m WHERE m.chat_id = chats.id), ''),
    ifnull((SELECT MAX(m.created_at) FROM assistant_messages m WHERE m.chat_id = chats.id), ''));

  CREATE TRIGGER personal_agent_messages_without_chat
  AFTER INSERT ON personal_agent_messages WHEN NEW.chat_id IS NULL
  BEGIN
    UPDATE personal_agent_messages SET chat_id =
      (SELECT q.chat_id FROM personal_agent_messages q
       WHERE q.user_id = NEW.user_id AND q.turn_id = NEW.turn_id AND q.role = 'user' AND q.chat_id IS NOT NULL)
      WHERE id = NEW.id;
    INSERT INTO chats (id, user_id, project_id, title, created_at, last_message_at)
      SELECT 'chat_' || lower(hex(randomblob(12))), NEW.user_id, NULL, 'Earlier conversation', NEW.created_at, NEW.created_at
      WHERE EXISTS (SELECT 1 FROM personal_agent_messages WHERE id = NEW.id AND chat_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM earlier_chats WHERE user_id = NEW.user_id AND project_id IS NULL AND chat_id IS NOT NULL);
    INSERT INTO earlier_chats (user_id, project_id, chat_id)
      SELECT NEW.user_id, NULL, c.id FROM chats c
      WHERE c.rowid = last_insert_rowid()
        AND EXISTS (SELECT 1 FROM personal_agent_messages WHERE id = NEW.id AND chat_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM earlier_chats WHERE user_id = NEW.user_id AND project_id IS NULL AND chat_id IS NOT NULL)
      ON CONFLICT (user_id, ifnull(project_id, '')) DO UPDATE SET chat_id = excluded.chat_id;
    UPDATE personal_agent_messages SET chat_id = (SELECT chat_id FROM earlier_chats WHERE user_id = NEW.user_id AND project_id IS NULL)
      WHERE id = NEW.id AND chat_id IS NULL;
    UPDATE chats SET last_message_at = MAX(last_message_at, NEW.created_at)
      WHERE id = (SELECT chat_id FROM personal_agent_messages WHERE id = NEW.id);
  END;

  CREATE TRIGGER assistant_messages_without_chat
  AFTER INSERT ON assistant_messages WHEN NEW.chat_id IS NULL
  BEGIN
    UPDATE assistant_messages SET chat_id =
      (SELECT q.chat_id FROM assistant_messages q
       WHERE q.user_id = NEW.user_id AND q.project_id = NEW.project_id AND q.turn_id = NEW.turn_id AND q.role = 'user' AND q.chat_id IS NOT NULL)
      WHERE id = NEW.id;
    INSERT INTO chats (id, user_id, project_id, title, created_at, last_message_at)
      SELECT 'chat_' || lower(hex(randomblob(12))), NEW.user_id, NEW.project_id, 'Earlier conversation', NEW.created_at, NEW.created_at
      WHERE EXISTS (SELECT 1 FROM assistant_messages WHERE id = NEW.id AND chat_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM earlier_chats WHERE user_id = NEW.user_id AND project_id = NEW.project_id AND chat_id IS NOT NULL);
    INSERT INTO earlier_chats (user_id, project_id, chat_id)
      SELECT NEW.user_id, NEW.project_id, c.id FROM chats c
      WHERE c.rowid = last_insert_rowid()
        AND EXISTS (SELECT 1 FROM assistant_messages WHERE id = NEW.id AND chat_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM earlier_chats WHERE user_id = NEW.user_id AND project_id = NEW.project_id AND chat_id IS NOT NULL)
      ON CONFLICT (user_id, ifnull(project_id, '')) DO UPDATE SET chat_id = excluded.chat_id;
    UPDATE assistant_messages SET chat_id = (SELECT chat_id FROM earlier_chats WHERE user_id = NEW.user_id AND project_id = NEW.project_id)
      WHERE id = NEW.id AND chat_id IS NULL;
    UPDATE chats SET last_message_at = MAX(last_message_at, NEW.created_at)
      WHERE id = (SELECT chat_id FROM assistant_messages WHERE id = NEW.id);
  END;
  `,
  // Rebuild only findings: SQLite cannot alter a CHECK constraint in place. Foreign keys
  // are disabled around this migration, then checked before the transaction commits.
  `
  CREATE TABLE findings_new (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    check_id TEXT NOT NULL, key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('failed_assertion', 'source_suspicion')),
    title TEXT NOT NULL, severity TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'verified_fixed', 'no_longer_flagged', 'verification_required')),
    first_run_id TEXT NOT NULL, last_seen_run_id TEXT NOT NULL, last_seen_commit_sha TEXT NOT NULL,
    resolved_run_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (project_id, check_id, key), UNIQUE (id, project_id),
    FOREIGN KEY (first_run_id, project_id) REFERENCES runs (id, project_id),
    FOREIGN KEY (last_seen_run_id, project_id) REFERENCES runs (id, project_id),
    FOREIGN KEY (resolved_run_id, project_id) REFERENCES runs (id, project_id)
  );
  INSERT INTO findings_new SELECT * FROM findings;
  DROP TABLE findings;
  ALTER TABLE findings_new RENAME TO findings;
  CREATE INDEX findings_project_status ON findings (project_id, status, updated_at);
  CREATE TABLE audit_versions (name TEXT PRIMARY KEY, version INTEGER NOT NULL);
  `,
  // Which process of the site recorded a run on the agent host, as its lock names it
  // (src/core/process-lock.ts), so that another one can tell whether it is gone. NULL in what
  // versions before this one recorded, whose process may still be running.
  `
  ALTER TABLE agent_runs ADD COLUMN owner TEXT;
  `,
  // The submission of a review, kept so that nothing said about it is taken back or lost.
  // run_submissions holds each attempt to hand a run to the lab that has no answer yet, so that a
  // refusal of one attempt does not end a run the lab may have taken with another. An attempt is
  // inconclusive when the answer to another one was lost while it was under way.
  // A recorded run is never removed, whatever the lab answers. A site of an earlier version can
  // still be running on the database, and it removes a run whose first attempt is refused: the
  // trigger keeps the row, and that site then goes on as for any run it still has to submit.
  // Removing a whole project (or user) still removes its runs.
  // project_former_names remembers what a repository was called before it was renamed: the request
  // of a run from before requests were kept can only be rebuilt with the name of that time. A
  // trigger, because a site of an earlier version records a new name too.
  // lab_job_missing_since: since when the lab has said that it does not know the job it took. NULL
  // while it knows it.
  // snapshot_archives names the archives this site wrote into the snapshot directory. Another site,
  // with a database of its own, may use the same directory: only what is listed here is removed.
  `
  ALTER TABLE runs ADD COLUMN lab_job_missing_since TEXT;

  CREATE TABLE run_submissions (
    id           TEXT PRIMARY KEY,
    run_id       TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
    sent_at      TEXT NOT NULL,
    inconclusive INTEGER NOT NULL DEFAULT 0 CHECK (inconclusive IN (0, 1))
  );
  CREATE INDEX run_submissions_run ON run_submissions (run_id);

  CREATE TRIGGER runs_stay_recorded
  BEFORE DELETE ON runs
  WHEN OLD.lab_job_id IS NULL AND OLD.state = 'queued' AND EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id)
  BEGIN
    SELECT RAISE(IGNORE);
  END;

  CREATE TABLE project_former_names (
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    full_name  TEXT NOT NULL,
    PRIMARY KEY (project_id, full_name)
  );
  CREATE TRIGGER projects_former_names
  AFTER UPDATE OF repo_full_name ON projects WHEN OLD.repo_full_name <> NEW.repo_full_name
  BEGIN
    INSERT INTO project_former_names (project_id, full_name) VALUES (OLD.id, OLD.repo_full_name) ON CONFLICT DO NOTHING;
  END;

  CREATE TABLE snapshot_archives (snapshot_id TEXT PRIMARY KEY);
  `,
  // Where the pages from before chats existed go on, and where a message without a chat is kept,
  // are two questions. A chat deleted by its owner answers the first for good: earlier_chats keeps
  // its row with chat_id NULL, and no chat ever takes the deleted one's place, or a question typed
  // under the deleted conversation would be put into another one. Messages that still come without
  // a chat are then kept in `late_chat_id`, a chat of their own.
  // The triggers did give such a chat the place of the deleted one. Those are told from the real
  // earlier chats by their age: the real ones were made when chats were added, so before any chat
  // the site made itself (its rowid is higher) and before any answer was counted in token_use.
  `
  ALTER TABLE earlier_chats ADD COLUMN late_chat_id TEXT REFERENCES chats (id) ON DELETE SET NULL;
  UPDATE earlier_chats SET late_chat_id = chat_id, chat_id = NULL
    WHERE EXISTS (
      SELECT 1 FROM chats e WHERE e.id = earlier_chats.chat_id AND (
        EXISTS (SELECT 1 FROM chats c WHERE c.rowid < e.rowid AND (length(c.id) <> 29 OR substr(c.id, 6) GLOB '*[^0-9a-f]*'))
        OR e.created_at > (SELECT MIN(created_at) FROM token_use)));

  DROP TRIGGER personal_agent_messages_without_chat;
  CREATE TRIGGER personal_agent_messages_without_chat
  AFTER INSERT ON personal_agent_messages WHEN NEW.chat_id IS NULL
  BEGIN
    UPDATE personal_agent_messages SET chat_id =
      (SELECT q.chat_id FROM personal_agent_messages q
       WHERE q.user_id = NEW.user_id AND q.turn_id = NEW.turn_id AND q.role = 'user' AND q.chat_id IS NOT NULL)
      WHERE id = NEW.id;
    INSERT INTO chats (id, user_id, project_id, title, created_at, last_message_at)
      SELECT 'chat_' || lower(hex(randomblob(12))), NEW.user_id, NULL, 'Earlier conversation', NEW.created_at, NEW.created_at
      WHERE EXISTS (SELECT 1 FROM personal_agent_messages WHERE id = NEW.id AND chat_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM earlier_chats WHERE user_id = NEW.user_id AND project_id IS NULL AND ifnull(chat_id, late_chat_id) IS NOT NULL);
    INSERT INTO earlier_chats (user_id, project_id, chat_id)
      SELECT NEW.user_id, NULL, c.id FROM chats c
      WHERE c.rowid = last_insert_rowid()
        AND EXISTS (SELECT 1 FROM personal_agent_messages WHERE id = NEW.id AND chat_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM earlier_chats WHERE user_id = NEW.user_id AND project_id IS NULL AND ifnull(chat_id, late_chat_id) IS NOT NULL)
      ON CONFLICT (user_id, ifnull(project_id, '')) DO UPDATE SET late_chat_id = excluded.chat_id;
    UPDATE personal_agent_messages SET chat_id = (SELECT ifnull(chat_id, late_chat_id) FROM earlier_chats WHERE user_id = NEW.user_id AND project_id IS NULL)
      WHERE id = NEW.id AND chat_id IS NULL;
    UPDATE chats SET last_message_at = MAX(last_message_at, NEW.created_at)
      WHERE id = (SELECT chat_id FROM personal_agent_messages WHERE id = NEW.id);
  END;

  DROP TRIGGER assistant_messages_without_chat;
  CREATE TRIGGER assistant_messages_without_chat
  AFTER INSERT ON assistant_messages WHEN NEW.chat_id IS NULL
  BEGIN
    UPDATE assistant_messages SET chat_id =
      (SELECT q.chat_id FROM assistant_messages q
       WHERE q.user_id = NEW.user_id AND q.project_id = NEW.project_id AND q.turn_id = NEW.turn_id AND q.role = 'user' AND q.chat_id IS NOT NULL)
      WHERE id = NEW.id;
    INSERT INTO chats (id, user_id, project_id, title, created_at, last_message_at)
      SELECT 'chat_' || lower(hex(randomblob(12))), NEW.user_id, NEW.project_id, 'Earlier conversation', NEW.created_at, NEW.created_at
      WHERE EXISTS (SELECT 1 FROM assistant_messages WHERE id = NEW.id AND chat_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM earlier_chats WHERE user_id = NEW.user_id AND project_id = NEW.project_id AND ifnull(chat_id, late_chat_id) IS NOT NULL);
    INSERT INTO earlier_chats (user_id, project_id, chat_id)
      SELECT NEW.user_id, NEW.project_id, c.id FROM chats c
      WHERE c.rowid = last_insert_rowid()
        AND EXISTS (SELECT 1 FROM assistant_messages WHERE id = NEW.id AND chat_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM earlier_chats WHERE user_id = NEW.user_id AND project_id = NEW.project_id AND ifnull(chat_id, late_chat_id) IS NOT NULL)
      ON CONFLICT (user_id, ifnull(project_id, '')) DO UPDATE SET late_chat_id = excluded.chat_id;
    UPDATE assistant_messages SET chat_id = (SELECT ifnull(chat_id, late_chat_id) FROM earlier_chats WHERE user_id = NEW.user_id AND project_id = NEW.project_id)
      WHERE id = NEW.id AND chat_id IS NULL;
    UPDATE chats SET last_message_at = MAX(last_message_at, NEW.created_at)
      WHERE id = (SELECT chat_id FROM assistant_messages WHERE id = NEW.id);
  END;

  -- The GitHub instance each account was signed in with. NULL for the accounts of a database that
  -- has none on record: nothing says that the next start is with the instance they are from.
  ALTER TABLE users ADD COLUMN github_issuer TEXT;
  UPDATE users SET github_issuer = (SELECT value FROM instance_settings WHERE key = 'github_issuer') WHERE is_fixture = 0;
  `,
  // The status of a finding follows from what is stored, so it has to be worked out again when the
  // rule changes or more evidence comes in (see settleProject in src/reviews/reconcile.ts).
  // settled_findings has the projects whose findings are in line with their evidence, and under
  // which version of the rule. New evidence takes the row away, whoever stores it: a site of an
  // earlier version that is still running on the database, too.
  // archive_files has what GitHub said about a file that a source review did not mention: whether
  // the commit still has it, and whether the archive the review read could have held it.
  `
  CREATE TABLE settled_findings (
    project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
    rule       INTEGER NOT NULL
  );

  CREATE TABLE archive_files (
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    commit_sha TEXT NOT NULL,
    path       TEXT NOT NULL,
    state      TEXT NOT NULL CHECK (state IN ('deleted', 'in_archive', 'left_out', 'unknown')),
    checked_at TEXT NOT NULL,
    PRIMARY KEY (project_id, commit_sha, path)
  );

  CREATE TRIGGER settled_findings_new_result AFTER INSERT ON check_results
  BEGIN
    DELETE FROM settled_findings WHERE project_id = NEW.project_id;
  END;
  CREATE TRIGGER settled_findings_new_relation AFTER INSERT ON commit_relations
  BEGIN
    DELETE FROM settled_findings WHERE project_id = NEW.project_id;
  END;
  CREATE TRIGGER settled_findings_other_relation AFTER UPDATE OF relation ON commit_relations WHEN NEW.relation <> OLD.relation
  BEGIN
    DELETE FROM settled_findings WHERE project_id = NEW.project_id;
  END;
  CREATE TRIGGER settled_findings_new_file AFTER INSERT ON archive_files
  BEGIN
    DELETE FROM settled_findings WHERE project_id = NEW.project_id;
  END;
  CREATE TRIGGER settled_findings_other_file AFTER UPDATE OF state ON archive_files WHEN NEW.state <> OLD.state
  BEGIN
    DELETE FROM settled_findings WHERE project_id = NEW.project_id;
  END;
  `,

  // A page of a chat, and what is sent along with a question, is read by turns and not by going
  // through the whole chat (see src/chats/reader.ts).
  `
  CREATE INDEX personal_agent_messages_turn ON personal_agent_messages (chat_id, turn_id);
  CREATE INDEX assistant_messages_turn ON assistant_messages (chat_id, turn_id);
  `,

  // What the owner of a project said about a finding: "Not a problem", and why. It is kept apart
  // from the finding's status, which follows from the evidence alone (see src/reviews/ledger.ts).
  // A row that has not ended is the mark the finding carries now; the others are its history.
  // "It no longer applies" says that what was flagged is gone, so it ends when a review of another
  // commit than the one the problem was last seen on reports it again. A trigger, so that it holds
  // for whatever records that a review saw the problem.
  `
  CREATE TABLE finding_dismissals (
    id         INTEGER PRIMARY KEY,
    finding_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    reason     TEXT NOT NULL CHECK (reason IN ('wrong', 'outdated', 'accepted')),
    note       TEXT NOT NULL,
    seen_on    TEXT NOT NULL,
    created_at TEXT NOT NULL,
    ended_at   TEXT,
    ended_by   TEXT CHECK (ended_by IN ('user', 'seen_again')),
    CHECK ((ended_at IS NULL) = (ended_by IS NULL)),
    FOREIGN KEY (finding_id, project_id) REFERENCES findings (id, project_id) ON DELETE CASCADE
  );
  CREATE INDEX finding_dismissals_finding ON finding_dismissals (finding_id, project_id);
  CREATE UNIQUE INDEX finding_dismissals_current ON finding_dismissals (finding_id) WHERE ended_at IS NULL;

  CREATE TRIGGER finding_dismissals_seen_again
  AFTER INSERT ON finding_events WHEN NEW.type IN ('observed_again', 'reopened')
  BEGIN
    UPDATE finding_dismissals SET ended_at = NEW.created_at, ended_by = 'seen_again'
      WHERE finding_id = NEW.finding_id AND ended_at IS NULL AND reason = 'outdated'
        AND seen_on <> (SELECT commit_sha FROM runs WHERE id = NEW.run_id);
  END;
  `,

  // cancel_requested_at: when the user cancelled the review. jobs_ahead: how many jobs the lab does
  // before this one, as it last said. Both NULL for most runs.
  `
  ALTER TABLE runs ADD COLUMN cancel_requested_at TEXT;
  ALTER TABLE runs ADD COLUMN jobs_ahead INTEGER;
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;
const FINDINGS_MIGRATION_INDEX = 13;

// Version 12 was briefly used by a branch with the findings migration instead of
// earlier_chats. Recognize only that exact table definition, never guess from a version alone.
function isInterimFindings(db: Database.Database): boolean {
  const table = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = 'findings'").get() as { sql: string } | undefined;
  const expected = MIGRATIONS[FINDINGS_MIGRATION_INDEX]?.match(/CREATE TABLE findings_new \([\s\S]*?\n  \)/)?.[0]
    .replace('CREATE TABLE findings_new', 'CREATE TABLE "findings"');
  const audit = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = 'audit_versions'").get() as { sql: string } | undefined;
  return !!expected && table?.sql === expected && audit?.sql === 'CREATE TABLE audit_versions (name TEXT PRIMARY KEY, version INTEGER NOT NULL)';
}

/** Brings the database up to SCHEMA_VERSION. Refuses a database written by a newer version. */
export function migrate(db: Database.Database): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > SCHEMA_VERSION) {
    throw new Error(`Database schema version ${current} is newer than this code supports (${SCHEMA_VERSION})`);
  }
  // SQLite ignores foreign_keys changes inside a transaction; rebuilding there could
  // therefore cascade-delete dependent rows. Require control of the outer transaction.
  if (current < SCHEMA_VERSION && db.inTransaction) {
    throw new Error('Cannot migrate within an existing transaction');
  }
  for (let version = current; version < SCHEMA_VERSION; version++) {
    const sql = MIGRATIONS[version];
    if (sql === undefined) throw new Error(`Missing migration ${version + 1}`);
    const rebuild = version === FINDINGS_MIGRATION_INDEX;
    const foreignKeys = rebuild ? db.pragma('foreign_keys', { simple: true }) as number : 0;
    if (rebuild) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        // The version read before acquiring the write lock may already be stale.
        const lockedVersion = db.pragma('user_version', { simple: true }) as number;
        if (lockedVersion > SCHEMA_VERSION) {
          throw new Error(`Database schema version ${lockedVersion} is newer than this code supports (${SCHEMA_VERSION})`);
        }
        if (lockedVersion !== version) return;
        if (version === 12 && !db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'earlier_chats'").get()) {
          if (!isInterimFindings(db)) throw new Error('Unsupported version 12 schema; migration requires manual intervention');
          db.exec(MIGRATIONS[11]!);
        }
        if (rebuild && isInterimFindings(db)) {
          if ((db.pragma('foreign_key_check') as unknown[]).length > 0) throw new Error('Foreign key check failed during findings migration');
          db.pragma(`user_version = ${version + 1}`);
          return;
        }
        // A reconstruction from a fixed CREATE statement cannot preserve arbitrary table
        // constraints, generated columns or table options. Accept only the exact shipped
        // definition; even harmless customizations must be handled manually rather than lost.
        let objects: { type: string; name: string; sql: string }[] = [];
        if (rebuild) {
          const expected = MIGRATIONS[0]?.match(/CREATE TABLE findings \([\s\S]*?\n  \)/)?.[0];
          const table = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = 'findings'").get() as { sql: string } | undefined;
          if (!expected || table?.sql !== expected) throw new Error('Unsupported custom findings table schema; migration requires manual intervention');
          // Temporary objects may shadow main names or depend on the table, and are not
          // represented in main.sqlite_schema. Do not attempt a rebuild in their presence.
          if (db.prepare('SELECT 1 FROM sqlite_temp_schema LIMIT 1').get()) {
            throw new Error('Unsupported temporary schema objects during findings migration');
          }
          // Views and triggers on other tables may reference findings (directly or through
          // other views), making ALTER TABLE fail while findings is absent. Save and remove
          // all of them transactionally instead of guessing dependencies from SQL text.
          objects = db.prepare(`SELECT type, name, sql FROM main.sqlite_schema
            WHERE sql IS NOT NULL AND (type IN ('view', 'trigger') OR (type = 'index' AND tbl_name = 'findings'))
            ORDER BY rowid`).all() as typeof objects;
          for (const object of objects) {
            if (object.type === 'view' || object.type === 'trigger') {
              const name = '"' + object.name.replaceAll('"', '""') + '"';
              db.exec(`DROP ${object.type === 'view' ? 'VIEW' : 'TRIGGER'} main.${name}`);
            }
          }
        }
        // Restore even a deliberately removed or repurposed standard index exactly as found.
        const migrationSql = rebuild ? sql
          .replace('  CREATE INDEX findings_project_status ON findings (project_id, status, updated_at);', '')
          .replace('INSERT INTO findings_new SELECT * FROM findings;', `INSERT INTO findings_new
            (rowid, id, project_id, check_id, key, kind, title, severity, status, first_run_id,
             last_seen_run_id, last_seen_commit_sha, resolved_run_id, created_at, updated_at)
            SELECT rowid, * FROM findings;`) : sql;
        db.exec(migrationSql);
        if (rebuild) {
          // SQLite permits views to refer to views created later. Restore triggers last.
          for (const type of ['index', 'view', 'trigger']) {
            for (const object of objects.filter(object => object.type === type)) db.prepare(object.sql).run();
          }
          if ((db.pragma('foreign_key_check') as unknown[]).length > 0) throw new Error('Foreign key check failed during findings migration');
        }
        db.pragma(`user_version = ${version + 1}`);
      }).immediate();
    } finally {
      if (rebuild && foreignKeys) db.pragma('foreign_keys = ON');
    }
  }
}
