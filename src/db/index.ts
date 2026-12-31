import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { CHECK_COMMITTED_SECRETS, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../checks/catalog.ts';
import { ENTRY_START, wordedByEvidence } from '../checks/input-evidence.ts';
import { githubIssuer } from '../config.ts';
import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import { AccountNotConfirmedError, INSTANCE_CORRECTED_MESSAGE, NotFoundError, ValidationError } from '../core/errors.ts';
import { newId } from '../core/ids.ts';
import type { AgentRun, ArchiveFileRecord, ArchiveFileState, ChatOutline, FindingPatch, ItemObservation, MessageOutline, NewFinding, NewFindingEvent, NewProject, NewRun, ReviewModelUse, RunOutcome, RunPatch, Store, StoredCommitRelation } from '../core/ports.ts';
import type {
  CheckResultRecord,
  CheckResultWithObservations,
  CommitRelation,
  EvidenceRecord,
  Finding,
  FindingStatus,
  ObservationWithEvidence,
  Project,
  Run,
  RunReport,
  TokenSource,
  TokenSum,
  User,
} from '../core/types.ts';
import type { CheckRef, CheckResultV1, JobRequestV1, JsonValue } from '../lab/contract.ts';
import {
  parseModelUsage,
  toAssistantMessage,
  toChat,
  toChatSummary,
  toPersonalAgentMessage,
  toCheckResult,
  toEvidence,
  toFinding,
  toFindingDismissal,
  toFindingEvent,
  toGitHubToken,
  toJson,
  toJsonOrNull,
  toObservation,
  toProject,
  toProjectNote,
  toRun,
  toSession,
  toUser,
} from './rows.ts';
import type {
  AssistantMessageRow,
  ChatRow,
  PersonalAgentMessageRow,
  CheckResultRow,
  EvidenceRow,
  FindingDismissalRow,
  FindingEventRow,
  FindingRow,
  GitHubTokenRow,
  ObservationRow,
  ProjectNoteRow,
  ProjectRow,
  RunRow,
  SessionRow,
  UserRow,
} from './rows.ts';
import { migrate } from './schema.ts';
import { auditInputResolutions } from './input-resolution-audit.ts';

export { MIGRATIONS, SCHEMA_VERSION } from './schema.ts';

const DEFAULT_RUN_LIMIT = 50;
const INVERSE_RELATION: Record<CommitRelation, CommitRelation> = { ahead: 'behind', behind: 'ahead', identical: 'identical', diverged: 'diverged', unknown: 'unknown' };
const MAX_RUN_LIMIT = 200;

/**
 * Of the user `u`: a demo user, or signed in with the GitHub instance on record (both NULL while there
 * is none), which must be the one this process works with as well: the operator can correct the
 * record while an old process still talks to the wrong address (see `bindGitHubIssuer`).
 */
const OF_THIS_INSTANCE = `(u.is_fixture = 1 OR (
  u.github_issuer IS (SELECT value FROM instance_settings WHERE key = 'github_issuer')
  AND ifnull(served_github_issuer(), u.github_issuer) IS u.github_issuer
))`;

const RUN_PATCH_KEYS = [
  'labJobId',
  'state',
  'attempt',
  'progress',
  'failure',
  'labRunner',
  'labWorkerId',
  'labUnreachableSince',
  'labJobMissingSince',
  'cancelRequestedAt',
  'jobsAhead',
  'reconciled',
  'startedAt',
  'finishedAt',
  'modelUsage',
] as const;

const FINDING_PATCH_KEYS = ['title', 'severity', 'status', 'lastSeenRunId', 'lastSeenCommitSha', 'resolvedRunId'] as const;

/** A finding `f` with the mark its owner put on it, if there is one now. */
const FINDING_COLUMNS = 'f.*, d.reason AS dismissed_reason, d.note AS dismissed_note, d.created_at AS dismissed_at';
const FINDING_TABLE = 'findings f LEFT JOIN finding_dismissals d ON d.finding_id = f.id AND d.ended_at IS NULL';

const FINDING_ORDER = `CASE WHEN f.status NOT IN ('open', 'verification_required') THEN 2 WHEN d.reason IS NOT NULL THEN 1 ELSE 0 END, f.updated_at DESC, f.rowid DESC`;

function applyPatch<T extends object, K extends keyof T>(current: T, patch: Partial<Pick<T, K>>, keys: readonly K[]): T {
  const next = { ...current };
  for (const key of keys) {
    if (Object.hasOwn(patch, key) && patch[key] !== undefined) next[key] = patch[key] as T[K];
  }
  return next;
}

/** Where a committed secret stands, as its evidence and its location say. */
function secretPlace(data: Record<string, unknown> | null): ItemObservation['secret'] {
  if (data === null) return null;
  const { line, position, text, block, unsure } = data;
  return { line: typeof line === 'number' ? line : null, position: Number(position), text: typeof text === 'string' ? text : null, block: typeof block === 'string' ? block : null, unsure: unsure === true };
}

/** The flagged line as evidence of the model source review holds it; null when that does not say how it read. */
function flaggedLine(data: Record<string, unknown> | null): ItemObservation['flagged'] {
  if (typeof data?.['line'] !== 'number' || typeof data['excerpt'] !== 'string' || data['excerpt'].trim() === '') return null;
  const { line, excerpt, line_id, copies, secret } = data;
  return { line, excerpt, ...(typeof line_id === 'string' ? { line_id } : {}), ...(typeof copies === 'number' ? { copies } : {}), ...(secret === true ? { secret } : {}) };
}

function isDuplicateIdempotencyKey(err: unknown): boolean {
  return (
    err instanceof Database.SqliteError &&
    err.code === 'SQLITE_CONSTRAINT_UNIQUE' &&
    err.message.includes('runs.idempotency_key')
  );
}

/** How long apart the database is tried to be put back into WAL mode, when it was in use. */
const WAL_AGAIN_MS = 1000;

/** Reads one kind of chat without its texts (see ChatOutline in src/core/ports.ts). Whose chat it is was checked before. */
function outlineReader(db: Database.Database, table: 'assistant_messages' | 'personal_agent_messages'): (chatId: string) => ChatOutline {
  const outline = `SELECT m.id, m.role, m.source, m.turn_id AS turnId FROM ${table} m`;
  // Messages of the same moment stand in the order they were stored.
  const beside = (than: '<' | '>', order: 'ASC' | 'DESC') => ({
    end: db.prepare(`${outline} WHERE m.chat_id = ? ORDER BY m.created_at ${order}, m.rowid ${order} LIMIT ?`),
    from: db.prepare(
      `${outline} JOIN ${table} at ON at.id = ? AND at.chat_id = m.chat_id
       WHERE m.chat_id = ? AND m.created_at ${than}= at.created_at AND (m.created_at ${than} at.created_at OR m.rowid ${than} at.rowid)
       ORDER BY m.created_at ${order}, m.rowid ${order} LIMIT ?`,
    ),
  });
  const sides = { older: beside('<', 'DESC'), newer: beside('>', 'ASC') };
  // The plus keeps SQLite from going through the whole chat in order of time to save sorting these few.
  const ofTurns = db.prepare(`${outline} WHERE m.chat_id = ? AND m.turn_id IN (SELECT value FROM json_each(?)) ORDER BY +m.created_at, m.rowid`);
  const withoutTurn = db.prepare(`${outline} WHERE m.chat_id = ? AND m.turn_id IS NULL ORDER BY +m.created_at, m.rowid`);
  const message = db.prepare(`${outline} WHERE m.id = ? AND m.chat_id = ?`);
  const count = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE chat_id = ?`);
  return (chatId) => ({
    beside: (side, id, limit) => (id === null ? sides[side].end.all(chatId, limit) : sides[side].from.all(id, chatId, limit)) as MessageOutline[],
    ofTurns: (turnIds) => ofTurns.all(chatId, JSON.stringify(turnIds)) as MessageOutline[],
    withoutTurn: () => withoutTurn.all(chatId) as MessageOutline[],
    message: (id) => (message.get(id, chatId) as MessageOutline | undefined) ?? null,
    count: () => (count.get(chatId) as { n: number }).n,
  });
}

/** `owner` names this process in the runs it records (see AgentRun). */
export function openStore(options: { path: string; clock?: Clock; owner?: string }): Store {
  const clock = options.clock ?? systemClock;
  const inMemory = options.path === ':memory:';
  if (!inMemory) mkdirSync(dirname(options.path), { recursive: true });

  const db = new Database(options.path);
  try {
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    if (!inMemory) db.pragma('journal_mode = WAL');
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }

  /** The GitHub instance this process works with; null as long as it did not say (see `bindGitHubIssuer`). */
  let servedIssuer: string | null = null;
  db.function('served_github_issuer', () => servedIssuer);

  const now = (): string => clock.now().toISOString();
  const tx = <T>(fn: () => T, options?: { immediate: boolean }): T => (options?.immediate ? db.transaction(fn).immediate() : db.transaction(fn)());

  let walAgain: NodeJS.Timeout | undefined;
  /**
   * Goes back to WAL mode after `soleUser` has left it. Somebody may have begun to read in that
   * moment. They are not waited for, that would hold up the whole site: it is tried again until they
   * are done. The database works meanwhile, only that a writer has to wait for its readers.
   */
  function takeUpWal(): void {
    clearTimeout(walAgain);
    let back = false;
    db.pragma('busy_timeout = 0');
    try {
      back = db.pragma('journal_mode = WAL', { simple: true }) === 'wal';
    } catch {
      // In use.
    }
    db.pragma('busy_timeout = 5000');
    if (!back) walAgain = setTimeout(takeUpWal, WAL_AGAIN_MS).unref();
  }

  const projectOutline = outlineReader(db, 'assistant_messages');
  const personalOutline = outlineReader(db, 'personal_agent_messages');
  const q = {
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    userByGitHubId: db.prepare('SELECT * FROM users WHERE github_user_id = ?'),
    fixtureUserByLogin: db.prepare('SELECT * FROM users WHERE is_fixture = 1 AND login = ?'),
    insertUser: db.prepare(
      `INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at, github_issuer)
       VALUES (@id, @githubUserId, @login, @displayName, @isFixture, @createdAt, @githubIssuer)`,
    ),
    updateGitHubUser: db.prepare('UPDATE users SET login = @login, display_name = @displayName, github_issuer = @githubIssuer WHERE github_user_id = @githubUserId'),
    githubIssuerInUse: db.prepare('SELECT 1 FROM users WHERE github_issuer = ? LIMIT 1'),
    confirmGitHubUsers: db.prepare('UPDATE users SET github_issuer = ? WHERE is_fixture = 0 AND github_issuer IS NULL'),
    putSetting: db.prepare('INSERT INTO instance_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
    insertSettingIfMissing: db.prepare('INSERT INTO instance_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING'),
    settingByKey: db.prepare('SELECT value FROM instance_settings WHERE key = ?'),

    insertSession: db.prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
       VALUES (@tokenHash, @userId, @csrfToken, @createdAt, @expiresAt)`,
    ),
    getSession: db.prepare(`SELECT s.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND ${OF_THIS_INSTANCE}`),
    deleteSessionsOfUser: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    deleteExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),

    putToken: db.prepare(
      `INSERT INTO github_tokens (user_id, access_token_enc, refresh_token_enc, access_expires_at, refresh_expires_at, updated_at)
       VALUES (@userId, @accessTokenEnc, @refreshTokenEnc, @accessExpiresAt, @refreshExpiresAt, @updatedAt)
       ON CONFLICT (user_id) DO UPDATE SET
         access_token_enc = excluded.access_token_enc,
         refresh_token_enc = excluded.refresh_token_enc,
         access_expires_at = excluded.access_expires_at,
         refresh_expires_at = excluded.refresh_expires_at,
         updated_at = excluded.updated_at`,
    ),
    getToken: db.prepare(`SELECT t.* FROM github_tokens t JOIN users u ON u.id = t.user_id WHERE t.user_id = ? AND ${OF_THIS_INSTANCE}`),
    deleteToken: db.prepare('DELETE FROM github_tokens WHERE user_id = ?'),
    replaceTokenIf: db.prepare(
      `UPDATE github_tokens SET access_token_enc = @accessTokenEnc, refresh_token_enc = @refreshTokenEnc,
         access_expires_at = @accessExpiresAt, refresh_expires_at = @refreshExpiresAt, updated_at = @updatedAt
       WHERE user_id = @userId AND access_token_enc = @expected`,
    ),
    deleteTokenIf: db.prepare('DELETE FROM github_tokens WHERE user_id = ? AND access_token_enc = ?'),

    upsertProject: db.prepare(
      `INSERT INTO projects (id, user_id, mode, repo_id, repo_full_name, installation_id, default_branch, access_state, access_checked_at, created_at)
       VALUES (@id, @userId, @mode, @repoId, @repoFullName, @installationId, @defaultBranch, 'unknown', NULL, @createdAt)
       ON CONFLICT (user_id, mode, repo_id) DO UPDATE SET
         repo_full_name = excluded.repo_full_name,
         installation_id = excluded.installation_id,
         default_branch = excluded.default_branch`,
    ),
    projectByKey: db.prepare('SELECT * FROM projects WHERE user_id = ? AND mode = ? AND repo_id = ?'),
    projectOwned: db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?'),
    projectById: db.prepare('SELECT * FROM projects WHERE id = ?'),
    listProjects: db.prepare('SELECT * FROM projects WHERE user_id = ? AND mode = ? ORDER BY created_at, rowid'),
    setProjectAccess: db.prepare('UPDATE projects SET access_state = ?, access_checked_at = ? WHERE id = ?'),
    updateProjectRepo: db.prepare('UPDATE projects SET repo_full_name = ?, default_branch = ?, installation_id = ? WHERE id = ?'),
    bindApprovedRepo: db.prepare('INSERT INTO approved_repo_bindings (instance, full_name, repo_id, bound_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'),
    approvedRepoBindings: db.prepare('SELECT instance, repo_id FROM approved_repo_bindings WHERE full_name = ? ORDER BY bound_at, rowid'),
    deleteApprovedRepoBinding: db.prepare('DELETE FROM approved_repo_bindings WHERE instance = ? AND full_name = ?'),
    oldestLiveProjectRepoId: db.prepare(
      "SELECT repo_id FROM projects WHERE mode = 'live' AND lower(repo_full_name) = ? ORDER BY created_at, rowid LIMIT 1",
    ),
    // Forgetting keeps a row whose id is 0 (never a GitHub id): "bind the next repository seen", so
    // the first-sight lookup of existing projects below does not bring the old binding back.
    forgetApprovedRepo: db.prepare(
      `INSERT INTO approved_repo_bindings (instance, full_name, repo_id, bound_at) VALUES (?, ?, 0, ?)
       ON CONFLICT (instance, full_name) DO UPDATE SET repo_id = 0, bound_at = excluded.bound_at`,
    ),
    rebindForgottenRepo: db.prepare('UPDATE approved_repo_bindings SET repo_id = ?, bound_at = ? WHERE instance = ? AND full_name = ? AND repo_id = 0'),

    insertRun: db.prepare(
      `INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, commit_committed_at, checks_requested,
         idempotency_key, snapshot_id, lab_job_id, state, attempt, progress, failure, commit_relations, lab_runner,
         lab_worker_id, lab_unreachable_since, reconciled, created_at, started_at, finished_at, lab_request)
       VALUES (@id, @projectId, @userId, @mode, @commitSha, @commitSummary, @commitCommittedAt, @checksRequested,
         @idempotencyKey, @snapshotId, NULL, 'queued', 1, NULL, NULL, @commitRelations, NULL,
         NULL, NULL, 0, @createdAt, NULL, NULL, @labRequest)`,
    ),
    runLabRequest: db.prepare('SELECT lab_request FROM runs WHERE id = ?'),
    setRunLabRequest: db.prepare('UPDATE runs SET lab_request = ? WHERE id = ?'),
    insertSubmission: db.prepare('INSERT INTO run_submissions (id, run_id, sent_at) VALUES (?, ?, ?)'),
    submissionsForRun: db.prepare('SELECT id, sent_at, inconclusive FROM run_submissions WHERE run_id = ? ORDER BY sent_at, rowid'),
    setInconclusive: db.prepare('UPDATE run_submissions SET inconclusive = 1 WHERE run_id = (SELECT run_id FROM run_submissions WHERE id = ?)'),
    deleteSubmission: db.prepare('DELETE FROM run_submissions WHERE id = ?'),
    deleteSubmissionsForRun: db.prepare('DELETE FROM run_submissions WHERE run_id = ?'),
    insertSnapshotArchive: db.prepare('INSERT INTO snapshot_archives (snapshot_id) VALUES (?) ON CONFLICT DO NOTHING'),
    deleteSnapshotArchive: db.prepare('DELETE FROM snapshot_archives WHERE snapshot_id = ?'),
    snapshotArchives: db.prepare('SELECT snapshot_id FROM snapshot_archives ORDER BY rowid').pluck(),
    runsWithSubmissions: db.prepare('SELECT * FROM runs WHERE id IN (SELECT run_id FROM run_submissions) ORDER BY created_at, rowid'),
    // Everywhere a name of the project's repository can be on record: renames, the projects of other
    // users, the requests of other runs, and the operator's approvals (which are in lower case).
    repoNames: db
      .prepare(
        `WITH same AS (SELECT o.id, o.repo_id, o.repo_full_name FROM projects p JOIN projects o ON o.mode = p.mode AND o.repo_id = p.repo_id WHERE p.id = ?)
         SELECT name FROM (
           SELECT 1 AS place, f.rowid AS at, f.full_name AS name FROM project_former_names f WHERE f.project_id IN (SELECT id FROM same)
           UNION ALL SELECT 2, 0, repo_full_name FROM same
           UNION ALL SELECT 3, r.rowid, CASE WHEN json_valid(r.lab_request) THEN json_extract(r.lab_request, '$.source.repository') END
             FROM runs r WHERE r.project_id IN (SELECT id FROM same) AND r.lab_request IS NOT NULL
           UNION ALL SELECT 4, b.rowid, b.full_name FROM approved_repo_bindings b WHERE b.repo_id IN (SELECT repo_id FROM same)
         ) WHERE name IS NOT NULL
         GROUP BY name ORDER BY MIN(place), MAX(at) DESC LIMIT 20`,
      )
      .pluck(),
    runById: db.prepare('SELECT * FROM runs WHERE id = ?'),
    runByIdempotencyKey: db.prepare('SELECT * FROM runs WHERE idempotency_key = ?'),
    runOwned: db.prepare(
      `SELECT r.* FROM runs r JOIN projects p ON p.id = r.project_id AND p.user_id = r.user_id
       WHERE r.id = ? AND r.user_id = ?`,
    ),
    listRuns: db.prepare(
      `SELECT r.* FROM runs r JOIN projects p ON p.id = r.project_id AND p.user_id = r.user_id
       WHERE r.project_id = ? AND r.user_id = ?
       ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
    ),
    // Keyset pages in the same order as listRuns: everything strictly after the cursor run.
    listRunsBefore: db.prepare(
      `SELECT r.* FROM runs r JOIN projects p ON p.id = r.project_id AND p.user_id = r.user_id
       JOIN runs c ON c.id = ? AND c.project_id = r.project_id AND c.user_id = r.user_id
       WHERE r.project_id = ? AND r.user_id = ?
         AND (r.created_at < c.created_at OR (r.created_at = c.created_at AND r.rowid < c.rowid))
       ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
    ),
    previousRun: db.prepare(
      `SELECT r.* FROM runs r JOIN projects p ON p.id = r.project_id AND p.user_id = r.user_id
       JOIN runs c ON c.id = ? AND c.user_id = ? AND c.project_id = r.project_id AND c.user_id = r.user_id
       WHERE r.created_at < c.created_at OR (r.created_at = c.created_at AND r.rowid < c.rowid)
       ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`,
    ),
    latestFinishedRun: db.prepare(
      `SELECT r.* FROM runs r JOIN projects p ON p.id = r.project_id AND p.user_id = r.user_id
       WHERE r.project_id = ? AND r.user_id = ? AND r.state = 'complete'
       ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`,
    ),
    finishedRunsOfCommit: db.prepare(
      `SELECT r.* FROM runs r JOIN projects p ON p.id = r.project_id AND p.user_id = r.user_id
       WHERE r.project_id = ? AND r.user_id = ? AND r.commit_sha = ? AND r.state = 'complete'
       ORDER BY r.created_at DESC, r.rowid DESC LIMIT 100`,
    ),
    outcomesForRuns: db.prepare(
      `SELECT c.run_id, c.check_id, c.check_version, c.outcome,
              CASE WHEN c.check_id = '${CHECK_SESSION_COOKIE_HTTPONLY.id}' AND c.outcome = 'pass' THEN (
                SELECT json_group_array(json_object('key', o.key, 'status', o.status, 'sessionCheck', json((
                  SELECT json_extract(e.data, '$.session_check') FROM evidence e
                  WHERE e.observation_id = o.id AND json_type(e.data, '$.session_check') = 'object'
                  ORDER BY e.position, e.rowid LIMIT 1
                )), 'testEntries', json('[]')))
                FROM observations o WHERE o.check_result_id = c.id
              ) END AS observations
       FROM json_each(?) wanted
       JOIN runs r ON r.id = wanted.value AND r.user_id = ?
       JOIN projects p ON p.id = r.project_id AND p.user_id = r.user_id
       JOIN check_results c ON c.run_id = r.id
       ORDER BY c.run_id, c.position, c.rowid`,
    ),
    listActiveRuns: db.prepare(`SELECT * FROM runs WHERE state IN ('queued', 'running') ORDER BY created_at, rowid`),
    listUserActiveRuns: db.prepare(`SELECT * FROM runs WHERE user_id = ? AND mode = ? AND state IN ('queued', 'running') ORDER BY created_at, rowid`),
    updateRun: db.prepare(
      `UPDATE runs SET lab_job_id = @labJobId, state = @state, attempt = @attempt, progress = @progress, failure = @failure,
         lab_runner = @labRunner, lab_worker_id = @labWorkerId, lab_unreachable_since = @labUnreachableSince,
         lab_job_missing_since = @labJobMissingSince, cancel_requested_at = @cancelRequestedAt, jobs_ahead = @jobsAhead, reconciled = @reconciled, started_at = @startedAt, finished_at = @finishedAt, model_usage = @modelUsage
       WHERE id = @id`,
    ),

    deleteEvidenceForRun: db.prepare('DELETE FROM evidence WHERE run_id = ?'),
    deleteObservationsForRun: db.prepare('DELETE FROM observations WHERE run_id = ?'),
    deleteCheckResultsForRun: db.prepare('DELETE FROM check_results WHERE run_id = ?'),
    insertCheckResult: db.prepare(
      `INSERT INTO check_results (id, run_id, project_id, check_id, check_version, kind, outcome, summary, reason, duration_ms, position, coverage)
       VALUES (@id, @runId, @projectId, @checkId, @checkVersion, @kind, @outcome, @summary, @reason, @durationMs, @position, @coverage)`,
    ),
    insertObservation: db.prepare(
      `INSERT INTO observations (id, check_result_id, run_id, project_id, key, title, status, severity, expected, observed, location, remediation, position)
       VALUES (@id, @checkResultId, @runId, @projectId, @key, @title, @status, @severity, @expected, @observed, @location, @remediation, @position)`,
    ),
    insertEvidence: db.prepare(
      `INSERT INTO evidence (id, observation_id, check_result_id, run_id, project_id, type, summary, data, redactions, position)
       VALUES (@id, @observationId, @checkResultId, @runId, @projectId, @type, @summary, @data, @redactions, @position)`,
    ),
    checkResultsForRun: db.prepare('SELECT * FROM check_results WHERE run_id = ? ORDER BY position, rowid'),
    checkResultsForProjectCheck: db.prepare(
      `SELECT c.*, r.commit_sha AS run_commit_sha, r.state AS run_state, r.created_at AS run_created_at, r.finished_at AS run_finished_at, r.checks_requested AS run_checks_requested
       FROM check_results c JOIN runs r ON r.id = c.run_id AND r.project_id = c.project_id
       WHERE c.project_id = ? AND c.check_id = ?
       ORDER BY r.created_at, r.id, c.position`,
    ),
    itemObservationsForCheck: db.prepare(
      `SELECT o.id, o.check_result_id, o.key, o.status,
              CASE WHEN json_extract(o.location, '$.type') = 'source' THEN json_extract(o.location, '$.path') END AS path,
              CASE WHEN c.check_id = '${CHECK_SESSION_COOKIE_HTTPONLY.id}' THEN (
                SELECT json_extract(e.data, '$.session_check') FROM evidence e
                WHERE e.observation_id = o.id AND json_type(e.data, '$.session_check') = 'object'
                ORDER BY e.position, e.rowid LIMIT 1
              ) END AS session_check,
              CASE WHEN c.check_id = '${CHECK_INPUT_NOT_LOGGED.id}' AND o.status = 'satisfied' THEN (
                SELECT json_group_array(json_object(
                  'text', substr(e.data ->> '$.text', 1, ${ENTRY_START}), 'text_searched', e.data -> '$.text_searched',
                  'text_searched_chars', e.data -> '$.text_searched_chars', 'text_chars', e.data -> '$.text_chars',
                  'text_added_by_lab', e.data -> '$.text_added_by_lab'
                )) FROM evidence e
                WHERE e.observation_id = o.id AND e.type = 'note'
              ) END AS test_entries,
              CASE WHEN c.check_id = '${CHECK_MODEL_SOURCE_REVIEW.id}' THEN (
                SELECT json_object('line', json_extract(o.location, '$.line_start'), 'excerpt', e.data -> '$.text', 'line_id', e.data -> '$.line_id', 'copies', e.data -> '$.copies', 'secret', e.data -> '$.secret')
                FROM evidence e WHERE e.observation_id = o.id AND e.type = 'source_excerpt'
                ORDER BY e.position, e.rowid LIMIT 1
              ) END AS flagged,
              CASE WHEN c.check_id = '${CHECK_COMMITTED_SECRETS.id}' THEN (
                SELECT json_object('line', json_extract(o.location, '$.line_start'), 'position', o.position, 'text', e.data -> '$.text', 'block', e.data -> '$.block', 'unsure', e.data -> '$.block_unsure')
                FROM evidence e WHERE e.observation_id = o.id AND e.type = 'source_excerpt'
                ORDER BY e.position, e.rowid LIMIT 1
              ) END AS secret
       FROM check_results c
       JOIN observations o ON o.check_result_id = c.id
       WHERE c.project_id = ? AND c.check_id = ?
       ORDER BY o.rowid`,
    ),
    observationsForRun: db.prepare('SELECT * FROM observations WHERE run_id = ? ORDER BY position, rowid'),
    evidenceForRun: db.prepare('SELECT * FROM evidence WHERE run_id = ? ORDER BY position, rowid'),
    evidenceOwned: db.prepare(
      `SELECT e.* FROM evidence e
       JOIN runs r ON r.id = e.run_id AND r.project_id = e.project_id
       JOIN projects p ON p.id = r.project_id AND p.user_id = r.user_id
       WHERE e.id = ? AND p.user_id = ?`,
    ),

    listFindingsOwned: db.prepare(
      `SELECT ${FINDING_COLUMNS} FROM ${FINDING_TABLE} JOIN projects p ON p.id = f.project_id
       WHERE f.project_id = @projectId AND p.user_id = @userId AND (@status IS NULL OR (f.status = @status AND (d.reason IS NULL OR f.status NOT IN ('open', 'verification_required'))))
       ORDER BY ${FINDING_ORDER}`,
    ),
    listFindingsForProject: db.prepare(`SELECT ${FINDING_COLUMNS} FROM ${FINDING_TABLE} WHERE f.project_id = ? ORDER BY ${FINDING_ORDER}`),
    findingOwned: db.prepare(`SELECT ${FINDING_COLUMNS} FROM ${FINDING_TABLE} JOIN projects p ON p.id = f.project_id WHERE f.id = ? AND p.user_id = ?`),
    findingById: db.prepare(`SELECT ${FINDING_COLUMNS} FROM ${FINDING_TABLE} WHERE f.id = ?`),
    findingByKey: db.prepare(`SELECT ${FINDING_COLUMNS} FROM ${FINDING_TABLE} WHERE f.project_id = ? AND f.check_id = ? AND f.key = ?`),
    insertFinding: db.prepare(
      `INSERT INTO findings (id, project_id, check_id, key, kind, title, severity, status, first_run_id, last_seen_run_id,
         last_seen_commit_sha, resolved_run_id, created_at, updated_at)
       VALUES (@id, @projectId, @checkId, @key, @kind, @title, @severity, 'open', @firstRunId, @lastSeenRunId,
         @lastSeenCommitSha, NULL, @createdAt, @createdAt)`,
    ),
    updateFinding: db.prepare(
      `UPDATE findings SET title = @title, severity = @severity, status = @status, last_seen_run_id = @lastSeenRunId,
         last_seen_commit_sha = @lastSeenCommitSha, resolved_run_id = @resolvedRunId, updated_at = @updatedAt
       WHERE id = @id`,
    ),
    insertFindingEvent: db.prepare(
      `INSERT INTO finding_events (id, finding_id, project_id, run_id, observation_id, type, detail, created_at)
       VALUES (@id, @findingId, @projectId, @runId, @observationId, @type, @detail, @createdAt)`,
    ),
    findingEventById: db.prepare('SELECT * FROM finding_events WHERE id = ?'),
    eventsForFinding: db.prepare('SELECT * FROM finding_events WHERE finding_id = ? ORDER BY created_at, rowid'),
    dismissFinding: db.prepare(
      `INSERT INTO finding_dismissals (finding_id, project_id, reason, note, seen_on, created_at)
       SELECT id, project_id, @reason, @note, last_seen_commit_sha, @createdAt FROM findings WHERE id = @id
       ON CONFLICT DO NOTHING`,
    ),
    restoreFinding: db.prepare("UPDATE finding_dismissals SET ended_at = ?, ended_by = 'user' WHERE finding_id = ? AND ended_at IS NULL"),
    dismissalsForFinding: db.prepare('SELECT reason, note, created_at, ended_at, ended_by FROM finding_dismissals WHERE finding_id = ? ORDER BY id'),
    commitRelation: db.prepare('SELECT relation FROM commit_relations WHERE project_id = ? AND base_sha = ? AND head_sha = ?'),
    commitRelationsForProject: db.prepare('SELECT base_sha, head_sha, relation FROM commit_relations WHERE project_id = ?').raw(true),
    putCommitRelation: db.prepare(
      `INSERT INTO commit_relations (project_id, base_sha, head_sha, relation, checked_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id, base_sha, head_sha) DO UPDATE SET relation = excluded.relation, checked_at = excluded.checked_at`,
    ),
    projectsWithFindings: db.prepare(
      `SELECT p.id, p.user_id, p.mode FROM projects p
       WHERE (@userId IS NULL OR p.user_id = @userId)
         AND EXISTS (SELECT 1 FROM findings f WHERE f.project_id = p.id)
         AND (@rule IS NULL OR NOT EXISTS (SELECT 1 FROM settled_findings s WHERE s.project_id = p.id AND s.rule = @rule))
       ORDER BY p.created_at, p.rowid`,
    ),
    markFindingsSettled: db.prepare('INSERT INTO settled_findings (project_id, rule) VALUES (?, ?) ON CONFLICT (project_id) DO UPDATE SET rule = excluded.rule'),
    archiveFilesForProject: db.prepare('SELECT commit_sha, path, state FROM archive_files WHERE project_id = ?'),
    putArchiveFile: db.prepare(
      `INSERT INTO archive_files (project_id, commit_sha, path, state, checked_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id, commit_sha, path) DO UPDATE SET state = excluded.state, checked_at = excluded.checked_at WHERE excluded.state <> 'unknown'`,
    ),
    eventsForRunOwned: db.prepare(
      `SELECT e.* FROM finding_events e
       JOIN runs r ON r.id = e.run_id AND r.project_id = e.project_id
       JOIN projects p ON p.id = r.project_id AND p.user_id = r.user_id
       WHERE e.run_id = ? AND p.user_id = ?
       ORDER BY e.created_at, e.rowid`,
    ),

    insertMessage: db.prepare(
      `INSERT INTO assistant_messages (id, user_id, project_id, role, content, citations, source, created_at, turn_id, chat_id)
       VALUES (@id, @userId, @projectId, @role, @content, @citations, @source, @createdAt, @turnId, @chatId)`,
    ),
    messageById: db.prepare('SELECT * FROM assistant_messages WHERE id = ?'),
    listMessages: db.prepare(
      `SELECT * FROM (
         SELECT m.*, m.rowid AS seq FROM assistant_messages m JOIN projects p ON p.id = m.project_id AND p.user_id = m.user_id
         WHERE m.user_id = ? AND m.project_id = ?
         ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?
       ) ORDER BY created_at, seq`,
    ),
    // By their ids alone, whatever else there is an index for: a chat can hold many more than these.
    messagesOwned: db.prepare(
      `SELECT m.* FROM json_each(@ids) wanted CROSS JOIN assistant_messages m ON m.id = wanted.value
       JOIN projects p ON p.id = m.project_id AND p.user_id = m.user_id
       WHERE m.user_id = @userId AND m.project_id = @projectId ORDER BY wanted.key`,
    ),
    personalMessagesOwned: db.prepare(
      `SELECT m.* FROM json_each(@ids) wanted CROSS JOIN personal_agent_messages m ON m.id = wanted.value
       WHERE m.user_id = @userId ORDER BY wanted.key`,
    ),
    insertPersonalMessage: db.prepare(
      `INSERT INTO personal_agent_messages (id, user_id, role, content, citations, source, created_at, turn_id, chat_id)
       VALUES (@id, @userId, @role, @content, @citations, @source, @createdAt, @turnId, @chatId)`,
    ),
    personalMessageById: db.prepare('SELECT * FROM personal_agent_messages WHERE id = ?'),
    listPersonalMessages: db.prepare(
      `SELECT * FROM (
         SELECT m.*, m.rowid AS seq FROM personal_agent_messages m
         WHERE m.user_id = ?
         ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?
       ) ORDER BY created_at, seq`,
    ),
    listMessagesInChat: db.prepare(
      `SELECT * FROM (
         SELECT m.*, m.rowid AS seq FROM assistant_messages m JOIN projects p ON p.id = m.project_id AND p.user_id = m.user_id
         WHERE m.user_id = ? AND m.project_id = ? AND m.chat_id = ?
         ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?
       ) ORDER BY created_at, seq`,
    ),
    listPersonalMessagesInChat: db.prepare(
      `SELECT * FROM (
         SELECT m.*, m.rowid AS seq FROM personal_agent_messages m
         WHERE m.user_id = ? AND m.chat_id = ?
         ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?
       ) ORDER BY created_at, seq`,
    ),
    insertChat: db.prepare(
      `INSERT INTO chats (id, user_id, project_id, title, created_at, last_message_at)
       VALUES (@id, @userId, @projectId, @title, @createdAt, @createdAt)`,
    ),
    chatOwned: db.prepare('SELECT * FROM chats WHERE id = ? AND user_id = ?'),
    earlierPersonalChat: db.prepare('SELECT chat_id AS chatId FROM earlier_chats WHERE user_id = ? AND project_id IS NULL'),
    earlierProjectChat: db.prepare('SELECT chat_id AS chatId FROM earlier_chats WHERE user_id = ? AND project_id = ?'),
    keepsLateMessages: db.prepare('SELECT 1 FROM earlier_chats WHERE user_id = ? AND late_chat_id = ?'),
    touchChat: db.prepare('UPDATE chats SET last_message_at = ? WHERE id = ?'),
    renameChat: db.prepare('UPDATE chats SET title = ? WHERE id = ? AND user_id = ?'),
    deleteChat: db.prepare('DELETE FROM chats WHERE id = ? AND user_id = ?'),
    // @search is the text in lower case, or NULL for every chat. Matching is by plain text, so
    // nothing in it is a pattern. Without a search no message is read: every page lists the chats.
    // At equal timestamps, message insertion order (within each message table) breaks ties; chat
    // creation order breaks remaining ties, including empty chats.
    listPersonalChats: db.prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM personal_agent_messages m WHERE m.chat_id = c.id) AS message_count,
              CASE WHEN @search IS NOT NULL THEN
                (SELECT m.id FROM personal_agent_messages m WHERE m.chat_id = c.id AND instr(lower(m.content), @search) > 0 ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1)
              END AS match_id
       FROM chats c
       WHERE c.user_id = @userId AND c.project_id IS NULL
         AND (@search IS NULL OR instr(lower(c.title), @search) > 0
              OR EXISTS (SELECT 1 FROM personal_agent_messages m WHERE m.chat_id = c.id AND instr(lower(m.content), @search) > 0))
       ORDER BY c.last_message_at DESC,
         (SELECT m.rowid FROM personal_agent_messages m WHERE m.chat_id = c.id AND m.created_at = c.last_message_at ORDER BY m.rowid DESC LIMIT 1) DESC,
         c.rowid DESC LIMIT @limit`,
    ),
    listProjectChats: db.prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM assistant_messages m WHERE m.chat_id = c.id) AS message_count,
              CASE WHEN @search IS NOT NULL THEN
                (SELECT m.id FROM assistant_messages m WHERE m.chat_id = c.id AND instr(lower(m.content), @search) > 0 ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1)
              END AS match_id
       FROM chats c
       WHERE c.user_id = @userId AND c.project_id = @projectId
         AND (@search IS NULL OR instr(lower(c.title), @search) > 0
              OR EXISTS (SELECT 1 FROM assistant_messages m WHERE m.chat_id = c.id AND instr(lower(m.content), @search) > 0))
       ORDER BY c.last_message_at DESC,
         (SELECT m.rowid FROM assistant_messages m WHERE m.chat_id = c.id AND m.created_at = c.last_message_at ORDER BY m.rowid DESC LIMIT 1) DESC,
         c.rowid DESC LIMIT @limit`,
    ),
    insertNote: db.prepare(
      `INSERT INTO project_notes (id, user_id, project_id, body, author, created_at)
       VALUES (@id, @userId, @projectId, @body, @author, @createdAt)`,
    ),
    insertAgentRun: db.prepare('INSERT INTO agent_runs (id, agent_name, run_id, started_at, owner) VALUES (?, ?, NULL, ?, ?)'),
    setAgentRunId: db.prepare('UPDATE agent_runs SET run_id = ? WHERE id = ?'),
    deleteAgentRun: db.prepare('DELETE FROM agent_runs WHERE id = ?'),
    listAgentRuns: db.prepare('SELECT id, agent_name AS agentName, run_id AS runId, started_at AS startedAt, owner FROM agent_runs ORDER BY started_at, rowid'),
    insertTokenUse: db.prepare(
      `INSERT INTO token_use (id, user_id, mode, source, project_id, model, input_tokens, output_tokens, total_tokens, created_at)
       VALUES (@id, @userId, @mode, @source, @projectId, @model, @inputTokens, @outputTokens, @totalTokens, @createdAt)`,
    ),
    sumTokenUse: db.prepare(
      `SELECT source, COUNT(*) AS calls, SUM(total_tokens IS NULL) AS callsWithoutCounts,
              COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens, COALESCE(SUM(total_tokens), 0) AS totalTokens
       FROM token_use
       WHERE user_id = @userId AND mode = @mode AND (@since IS NULL OR created_at >= @since)
       GROUP BY source ORDER BY source`,
    ),
    firstTokenUseAt: db.prepare('SELECT MIN(created_at) AS at FROM token_use WHERE user_id = ? AND mode = ?'),
    listReviewModelUse: db.prepare(
      `SELECT COALESCE(r.finished_at, r.started_at, r.created_at) AS at, r.state, r.attempt, r.checks_requested AS checksRequested,
              json_extract(r.failure, '$.code') AS failureCode, r.started_at IS NOT NULL AS started, r.model_usage AS usage
       FROM runs r
       WHERE r.user_id = ? AND r.mode = ?
       ORDER BY r.created_at, r.rowid`,
    ),
    noteById: db.prepare('SELECT * FROM project_notes WHERE id = ?'),
    listNotes: db.prepare(
      `SELECT n.* FROM project_notes n JOIN projects p ON p.id = n.project_id AND p.user_id = n.user_id
       WHERE n.user_id = ? AND n.project_id = ?
       ORDER BY n.created_at, n.rowid`,
    ),
    deleteNote: db.prepare('DELETE FROM project_notes WHERE id = ? AND user_id = ?'),
  };

  const recordedGitHubIssuer = (): string | null => (q.settingByKey.get('github_issuer') as { value: string } | undefined)?.value ?? null;

  /** Before anything of a GitHub account is stored: refuses when the record names another instance than the one this process works with. */
  function requireServedIssuer(): void {
    if (servedIssuer !== null && recordedGitHubIssuer() !== servedIssuer) throw new AccountNotConfirmedError(INSTANCE_CORRECTED_MESSAGE);
  }

  /** The chat a message is stored in: this user's, and of this project (null: a personal agent chat). */
  function requireChat(userId: string, chatId: string, projectId: string | null): void {
    const row = q.chatOwned.get(chatId, userId) as ChatRow | undefined;
    if (!row || (row.project_id ?? null) !== projectId) throw new NotFoundError('Chat not found');
  }

  const listLimit = (requested: number | undefined): number => (requested === undefined || !Number.isFinite(requested) ? -1 : Math.max(0, Math.floor(requested)));

  function requireOwnedProject(userId: string, projectId: string): Project {
    const row = q.projectOwned.get(projectId, userId) as ProjectRow | undefined;
    if (!row) throw new NotFoundError('Project not found');
    return toProject(row);
  }

  /**
   * The bindings of an approved name on one GitHub instance, oldest first. Earlier versions stored
   * the instance as the operator typed it, so one instance can be on record under several spellings
   * (upper case, an explicit default port); the oldest is the one that counts.
   */
  function approvedRepoBindings(instance: string, fullName: string): { instance: string; repo_id: number }[] {
    const issuer = githubIssuer(instance);
    return (q.approvedRepoBindings.all(fullName) as { instance: string; repo_id: number }[]).filter((row) => githubIssuer(row.instance) === issuer);
  }

  function runUnscoped(runId: string): Run | null {
    const row = q.runById.get(runId) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  /**
   * Adds what GitHub said about files a source review did not mention (see putArchiveFile) to the
   * coverage the lab reported, so that whoever reads the result is told the same.
   */
  function coverageReader(projectId: string): (result: CheckResultRecord, commitSha: string) => CheckResultRecord {
    const notRead = new Map<string, string[]>();
    for (const file of archiveFiles(projectId)) {
      if (file.state === 'left_out' || file.state === 'unknown') notRead.set(file.commitSha, [...(notRead.get(file.commitSha) ?? []), file.path]);
    }
    return (result, commitSha) => {
      const paths = notRead.get(commitSha);
      if (!paths || !result.coverage) return result;
      return { ...result, coverage: { ...result.coverage, complete: false, unreviewed_paths: [...new Set([...result.coverage.unreviewed_paths, ...paths])].sort() } };
    };
  }

  function archiveFiles(projectId: string): ArchiveFileRecord[] {
    const rows = q.archiveFilesForProject.all(projectId) as Array<{ commit_sha: string; path: string; state: ArchiveFileState }>;
    return rows.map((row) => ({ commitSha: row.commit_sha, path: row.path, state: row.state }));
  }

  function buildReport(run: Run): RunReport | null {
    const projectRow = q.projectById.get(run.projectId) as ProjectRow | undefined;
    if (!projectRow) return null;
    const evidenceByObservation = new Map<string, EvidenceRecord[]>();
    for (const row of q.evidenceForRun.all(run.id) as EvidenceRow[]) {
      const record = toEvidence(row);
      const list = evidenceByObservation.get(record.observationId) ?? [];
      list.push(record);
      evidenceByObservation.set(record.observationId, list);
    }
    const observationsByCheck = new Map<string, ObservationWithEvidence[]>();
    for (const row of q.observationsForRun.all(run.id) as ObservationRow[]) {
      const record = toObservation(row);
      const list = observationsByCheck.get(record.checkResultId) ?? [];
      list.push({ ...record, evidence: evidenceByObservation.get(record.id) ?? [] });
      observationsByCheck.set(record.checkResultId, list);
    }
    const withCoverage = coverageReader(run.projectId);
    const checks: CheckResultWithObservations[] = (q.checkResultsForRun.all(run.id) as CheckResultRow[]).map((row) => {
      const record = withCoverage(toCheckResult(row), run.commitSha);
      return wordedByEvidence({ ...record, observations: observationsByCheck.get(record.id) ?? [] });
    });
    return { run, project: toProject(projectRow), checks };
  }

  function writeRun(run: Run): void {
    q.updateRun.run({
      id: run.id,
      labJobId: run.labJobId,
      state: run.state,
      attempt: run.attempt,
      progress: toJsonOrNull(run.progress),
      failure: toJsonOrNull(run.failure),
      labRunner: run.labRunner,
      labWorkerId: run.labWorkerId,
      labUnreachableSince: run.labUnreachableSince,
      labJobMissingSince: run.labJobMissingSince ?? null,
      cancelRequestedAt: run.cancelRequestedAt ?? null,
      jobsAhead: run.jobsAhead ?? null,
      reconciled: run.reconciled ? 1 : 0,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      modelUsage: toJsonOrNull(run.modelUsage ?? null),
    });
  }

  /** Stores a confirmed relation of `headSha` to `baseSha`. Unknown (and identical) is never stored. */
  function putRelation(projectId: string, baseSha: string, headSha: string, relation: CommitRelation): void {
    if (relation === 'unknown' || relation === 'identical' || baseSha === headSha) return;
    q.putCommitRelation.run(projectId, baseSha, headSha, relation, now());
  }

  function findingUnscoped(findingId: string): Finding | null {
    const row = q.findingById.get(findingId) as FindingRow | undefined;
    return row ? toFinding(row) : null;
  }

  const store: Store = {
    transaction: tx,

    close() {
      clearTimeout(walAgain);
      if (db.open) db.close();
    },

    // ---- users ------------------------------------------------------------------------
    upsertGitHubUser(input) {
      return tx(() => {
        requireServedIssuer();
        const existing = q.userByGitHubId.get(input.githubUserId) as UserRow | undefined;
        const issuer = recordedGitHubIssuer();
        if (existing) {
          if (existing.github_issuer !== issuer) {
            // The number alone does not tell: every instance counts its accounts from one.
            if (existing.github_issuer !== null || existing.login.toLowerCase() !== input.login.toLowerCase()) throw new AccountNotConfirmedError();
            q.deleteSessionsOfUser.run(existing.id);
          }
          q.updateGitHubUser.run({ githubUserId: input.githubUserId, login: input.login, displayName: input.displayName, githubIssuer: issuer });
        } else {
          q.insertUser.run({
            id: newId('usr'),
            githubUserId: input.githubUserId,
            login: input.login,
            displayName: input.displayName,
            isFixture: 0,
            createdAt: now(),
            githubIssuer: issuer,
          });
        }
        return toUser(q.userByGitHubId.get(input.githubUserId) as UserRow);
      });
    },

    bindGitHubIssuer(issuer) {
      return tx(() => {
        q.insertSettingIfMissing.run('github_issuer', issuer);
        const recorded = recordedGitHubIssuer() as string;
        if (recorded === issuer) servedIssuer = issuer;
        return recorded;
      });
    },

    confirmGitHubIssuer(issuer) {
      return tx(() => {
        const recorded = recordedGitHubIssuer();
        if (recorded !== null && recorded !== issuer && q.githubIssuerInUse.get(recorded)) return null;
        q.putSetting.run('github_issuer', issuer);
        return q.confirmGitHubUsers.run(issuer).changes;
      });
    },

    ensureFixtureUser(input) {
      return tx(() => {
        const existing = q.fixtureUserByLogin.get(input.login) as UserRow | undefined;
        if (existing) return toUser(existing);
        const user: User = {
          id: newId('usr'),
          githubUserId: null,
          login: input.login,
          displayName: input.displayName,
          isFixture: true,
          createdAt: now(),
        };
        q.insertUser.run({ ...user, isFixture: 1, githubIssuer: null });
        return user;
      });
    },

    getUser(userId) {
      const row = q.userById.get(userId) as UserRow | undefined;
      return row ? toUser(row) : null;
    },

    // ---- sessions ---------------------------------------------------------------------
    insertSession(session) {
      q.insertSession.run({
        tokenHash: session.tokenHash,
        userId: session.userId,
        csrfToken: session.csrfToken,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
      });
    },

    getSession(tokenHash, nowIso) {
      const row = q.getSession.get(tokenHash, nowIso) as SessionRow | undefined;
      return row ? toSession(row) : null;
    },

    deleteSession(tokenHash) {
      q.deleteSession.run(tokenHash);
    },

    deleteExpiredSessions(nowIso) {
      return q.deleteExpiredSessions.run(nowIso).changes;
    },

    // ---- GitHub tokens ----------------------------------------------------------------
    putGitHubToken(token) {
      tx(() => {
        requireServedIssuer();
        q.putToken.run({
          userId: token.userId,
          accessTokenEnc: token.accessTokenEnc,
          refreshTokenEnc: token.refreshTokenEnc,
          accessExpiresAt: token.accessExpiresAt,
          refreshExpiresAt: token.refreshExpiresAt,
          updatedAt: token.updatedAt,
        });
      });
    },

    getGitHubToken(userId) {
      const row = q.getToken.get(userId) as GitHubTokenRow | undefined;
      return row ? toGitHubToken(row) : null;
    },

    deleteGitHubToken(userId) {
      q.deleteToken.run(userId);
    },

    replaceGitHubTokenIf(token, expectedAccessTokenEnc) {
      const result = q.replaceTokenIf.run({
        userId: token.userId,
        accessTokenEnc: token.accessTokenEnc,
        refreshTokenEnc: token.refreshTokenEnc,
        accessExpiresAt: token.accessExpiresAt,
        refreshExpiresAt: token.refreshExpiresAt,
        updatedAt: token.updatedAt,
        expected: expectedAccessTokenEnc,
      });
      return result.changes > 0;
    },

    deleteGitHubTokenIf(userId, expectedAccessTokenEnc) {
      return q.deleteTokenIf.run(userId, expectedAccessTokenEnc).changes > 0;
    },

    // ---- projects ---------------------------------------------------------------------
    createProject(input: NewProject) {
      return tx(() => {
        q.upsertProject.run({
          id: newId('prj'),
          userId: input.userId,
          mode: input.mode,
          repoId: input.repoId,
          repoFullName: input.repoFullName,
          installationId: input.installationId,
          defaultBranch: input.defaultBranch,
          createdAt: now(),
        });
        return toProject(q.projectByKey.get(input.userId, input.mode, input.repoId) as ProjectRow);
      });
    },

    listProjects(userId, mode) {
      return (q.listProjects.all(userId, mode) as ProjectRow[]).map(toProject);
    },

    getProject(userId, projectId) {
      const row = q.projectOwned.get(projectId, userId) as ProjectRow | undefined;
      return row ? toProject(row) : null;
    },

    setProjectAccess(projectId, state, checkedAt) {
      q.setProjectAccess.run(state, checkedAt, projectId);
    },

    updateProjectRepo(projectId, repo) {
      q.updateProjectRepo.run(repo.repoFullName, repo.defaultBranch, repo.installationId, projectId);
    },

    bindApprovedRepo(instance, fullName, repoId) {
      return tx(() => {
        const bound = approvedRepoBindings(instance, fullName)[0];
        if (bound === undefined) {
          // First sight since bindings began (for example just after an upgrade): if a project was
          // already made from a repository with this name, that is the one the operator approved,
          // even if a newcomer has taken the name since.
          const existing = q.oldestLiveProjectRepoId.get(fullName) as { repo_id: number } | undefined;
          q.bindApprovedRepo.run(instance, fullName, existing?.repo_id ?? repoId, now());
        } else if (bound.repo_id === 0) {
          q.rebindForgottenRepo.run(repoId, now(), bound.instance, fullName);
        }
        return (approvedRepoBindings(instance, fullName)[0] as { repo_id: number }).repo_id;
      });
    },

    bindApprovedProjects(instance, fullNames) {
      tx(() => {
        for (const name of fullNames) {
          const existing = q.oldestLiveProjectRepoId.get(name) as { repo_id: number } | undefined;
          // A name that the operator forgot on purpose has a row, and waits for the next repository seen.
          if (existing && approvedRepoBindings(instance, name).length === 0) q.bindApprovedRepo.run(instance, name, existing.repo_id, now());
        }
      });
    },

    forgetApprovedRepo(instance, fullName) {
      return tx(() => {
        const bound = approvedRepoBindings(instance, fullName);
        for (const row of bound) q.deleteApprovedRepoBinding.run(row.instance, fullName);
        q.forgetApprovedRepo.run(instance, fullName, now());
        return bound.some((row) => row.repo_id !== 0);
      });
    },

    // ---- runs -------------------------------------------------------------------------
    createRun(input: NewRun) {
      return tx(() => {
        const project = requireOwnedProject(input.userId, input.projectId);
        if (project.mode !== input.mode) throw new ValidationError('Run mode does not match the project');
        const id = newId('run');
        try {
          q.insertRun.run({
            id,
            projectId: input.projectId,
            userId: input.userId,
            mode: input.mode,
            commitSha: input.commitSha,
            commitSummary: input.commitSummary,
            commitCommittedAt: input.commitCommittedAt,
            checksRequested: toJson(input.checksRequested),
            idempotencyKey: input.idempotencyKey,
            snapshotId: input.snapshotId,
            commitRelations: toJson(input.commitRelations),
            createdAt: now(),
            labRequest: input.labRequest === undefined ? null : toJson(input.labRequest),
          });
          for (const [other, relation] of Object.entries(input.commitRelations)) {
            if (other !== input.commitSha) putRelation(input.projectId, other, input.commitSha, relation);
          }
        } catch (err) {
          if (isDuplicateIdempotencyKey(err)) {
            const error = new ValidationError('A run with this idempotency key already exists');
            error.cause = err;
            throw error;
          }
          throw err;
        }
        return runUnscoped(id) as Run;
      });
    },

    getRunByIdempotencyKey(idempotencyKey) {
      const row = q.runByIdempotencyKey.get(idempotencyKey) as RunRow | undefined;
      return row ? toRun(row) : null;
    },

    getRun(userId, runId) {
      const row = q.runOwned.get(runId, userId) as RunRow | undefined;
      return row ? toRun(row) : null;
    },

    listRuns(userId, projectId, options) {
      const requested = options?.limit ?? DEFAULT_RUN_LIMIT;
      const limit = Number.isFinite(requested) ? Math.min(MAX_RUN_LIMIT, Math.floor(requested)) : DEFAULT_RUN_LIMIT;
      if (limit <= 0) return [];
      return (q.listRuns.all(projectId, userId, limit) as RunRow[]).map(toRun);
    },

    listRunsPage(userId, projectId, options) {
      const requested = options?.limit ?? DEFAULT_RUN_LIMIT;
      const limit = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_RUN_LIMIT, Math.floor(requested))) : DEFAULT_RUN_LIMIT;
      const before = options?.before;
      const rows = (
        before === undefined ? q.listRuns.all(projectId, userId, limit + 1) : q.listRunsBefore.all(before, projectId, userId, limit + 1)
      ) as RunRow[];
      const runs = rows.slice(0, limit).map(toRun);
      return { runs, nextBefore: rows.length > limit ? (runs.at(-1)?.id ?? null) : null };
    },

    getLatestFinishedRun(userId, projectId) {
      const row = q.latestFinishedRun.get(projectId, userId) as RunRow | undefined;
      return row ? toRun(row) : null;
    },

    listFinishedRunsOf(userId, projectId, commitSha) {
      return (q.finishedRunsOfCommit.all(projectId, userId, commitSha) as RunRow[]).map(toRun);
    },

    listRunOutcomes(userId, runIds) {
      const byRun = new Map<string, RunOutcome[]>();
      const rows = q.outcomesForRuns.all(JSON.stringify([...new Set(runIds)]), userId) as Array<Pick<CheckResultRow, 'run_id' | 'check_id' | 'check_version' | 'outcome'> & { observations: string | null }>;
      for (const row of rows) {
        const outcome: RunOutcome = {
          checkId: row.check_id,
          checkVersion: row.check_version,
          outcome: row.outcome as RunOutcome['outcome'],
          observations: row.observations === null ? [] : (JSON.parse(row.observations) as RunOutcome['observations']),
        };
        const known = byRun.get(row.run_id);
        if (known) known.push(outcome);
        else byRun.set(row.run_id, [outcome]);
      }
      return byRun;
    },

    getPreviousRun(userId, runId) {
      const row = q.previousRun.get(runId, userId) as RunRow | undefined;
      return row ? toRun(row) : null;
    },

    listActiveRuns() {
      return (q.listActiveRuns.all() as RunRow[]).map(toRun);
    },

    listUserActiveRuns(userId, mode) {
      return (q.listUserActiveRuns.all(userId, mode) as RunRow[]).map(toRun);
    },

    getRunUnscoped: runUnscoped,

    getRunLabRequest(runId) {
      const row = q.runLabRequest.get(runId) as { lab_request: string | null } | undefined;
      return row?.lab_request ? (JSON.parse(row.lab_request) as JobRequestV1) : null;
    },

    setRunLabRequest(runId, request) {
      q.setRunLabRequest.run(toJson(request), runId);
    },

    listRepoNames(projectId) {
      return q.repoNames.all(projectId) as string[];
    },

    beginSubmission(runId, sentAt) {
      const id = randomUUID();
      q.insertSubmission.run(id, runId, sentAt ?? now());
      return id;
    },

    listSubmissions(runId) {
      const rows = q.submissionsForRun.all(runId) as Array<{ id: string; sent_at: string; inconclusive: number }>;
      return rows.map((row) => ({ id: row.id, sentAt: row.sent_at, inconclusive: row.inconclusive === 1 }));
    },

    endSubmission(submissionId, options) {
      tx(() => {
        if (options?.answerLost) q.setInconclusive.run(submissionId);
        q.deleteSubmission.run(submissionId);
      });
    },

    endSubmissions(runId) {
      q.deleteSubmissionsForRun.run(runId);
    },

    listRunsBeingSubmitted() {
      return (q.runsWithSubmissions.all() as RunRow[]).map(toRun);
    },

    addSnapshotArchive(snapshotId) {
      q.insertSnapshotArchive.run(snapshotId);
    },

    removeSnapshotArchive(snapshotId) {
      q.deleteSnapshotArchive.run(snapshotId);
    },

    listSnapshotArchives() {
      return q.snapshotArchives.all() as string[];
    },

    updateRun(runId, patch: RunPatch) {
      return tx(() => {
        const current = runUnscoped(runId);
        if (!current) throw new NotFoundError('Run not found');
        writeRun(applyPatch(current, patch, RUN_PATCH_KEYS));
        return runUnscoped(runId) as Run;
      });
    },

    saveRunResults(runId, results: CheckResultV1[]) {
      tx(() => {
        const run = runUnscoped(runId);
        if (!run) throw new NotFoundError('Run not found');
        const base = { runId: run.id, projectId: run.projectId };
        q.deleteEvidenceForRun.run(run.id);
        q.deleteObservationsForRun.run(run.id);
        q.deleteCheckResultsForRun.run(run.id);
        results.forEach((result, checkPosition) => {
          const checkResultId = newId('chk');
          q.insertCheckResult.run({
            ...base,
            id: checkResultId,
            checkId: result.check.id,
            checkVersion: result.check.version,
            kind: result.kind,
            outcome: result.outcome,
            summary: result.summary,
            reason: result.reason,
            durationMs: result.duration_ms,
            position: checkPosition,
            coverage: result.coverage ? toJson(result.coverage) : null,
          });
          result.observations.forEach((observation, observationPosition) => {
            const observationId = newId('obs');
            q.insertObservation.run({
              ...base,
              id: observationId,
              checkResultId,
              key: observation.key,
              title: observation.title,
              status: observation.status,
              severity: observation.severity,
              expected: observation.expected,
              observed: observation.observed,
              location: toJson(observation.location),
              remediation: observation.remediation,
              position: observationPosition,
            });
            observation.evidence.forEach((evidence, evidencePosition) => {
              q.insertEvidence.run({
                ...base,
                id: newId('evd'),
                observationId,
                checkResultId,
                type: evidence.type,
                summary: evidence.summary,
                data: toJson(evidence.data),
                redactions: toJson(evidence.redactions),
                position: evidencePosition,
              });
            });
          });
        });
      });
    },

    getRunReport(userId, runId) {
      return tx(() => {
        const row = q.runOwned.get(runId, userId) as RunRow | undefined;
        return row ? buildReport(toRun(row)) : null;
      });
    },

    getRunReportUnscoped(runId) {
      return tx(() => {
        const run = runUnscoped(runId);
        return run ? buildReport(run) : null;
      });
    },

    getEvidence(userId, evidenceId) {
      const row = q.evidenceOwned.get(evidenceId, userId) as EvidenceRow | undefined;
      return row ? toEvidence(row) : null;
    },

    // ---- findings ---------------------------------------------------------------------
    listFindings(userId, projectId, options?: { status?: FindingStatus }) {
      const rows = q.listFindingsOwned.all({ projectId, userId, status: options?.status ?? null }) as FindingRow[];
      return rows.map(toFinding);
    },

    getFinding(userId, findingId) {
      return tx(() => {
        const row = q.findingOwned.get(findingId, userId) as FindingRow | undefined;
        if (!row) return null;
        const events = (q.eventsForFinding.all(row.id) as FindingEventRow[]).map(toFindingEvent);
        const dismissals = (q.dismissalsForFinding.all(row.id) as FindingDismissalRow[]).map(toFindingDismissal);
        return { finding: toFinding(row), events, dismissals };
      });
    },

    listFindingsForProject(projectId) {
      return (q.listFindingsForProject.all(projectId) as FindingRow[]).map(toFinding);
    },

    findFinding(projectId, checkId, key) {
      const row = q.findingByKey.get(projectId, checkId, key) as FindingRow | undefined;
      return row ? toFinding(row) : null;
    },

    insertFinding(input: NewFinding) {
      return tx(() => {
        const id = newId('fnd');
        q.insertFinding.run({
          id,
          projectId: input.projectId,
          checkId: input.checkId,
          key: input.key,
          kind: input.kind,
          title: input.title,
          severity: input.severity,
          firstRunId: input.firstRunId,
          lastSeenRunId: input.lastSeenRunId,
          lastSeenCommitSha: input.lastSeenCommitSha,
          createdAt: now(),
        });
        return findingUnscoped(id) as Finding;
      });
    },

    updateFinding(findingId, patch: FindingPatch) {
      return tx(() => {
        const current = findingUnscoped(findingId);
        if (!current) throw new NotFoundError('Finding not found');
        const next = applyPatch(current, patch, FINDING_PATCH_KEYS);
        q.updateFinding.run({
          id: findingId,
          title: next.title,
          severity: next.severity,
          status: next.status,
          lastSeenRunId: next.lastSeenRunId,
          lastSeenCommitSha: next.lastSeenCommitSha,
          resolvedRunId: next.resolvedRunId,
          updatedAt: now(),
        });
        return findingUnscoped(findingId) as Finding;
      });
    },

    addFindingEvent(input: NewFindingEvent) {
      return tx(() => {
        const id = newId('fev');
        q.insertFindingEvent.run({
          id,
          findingId: input.findingId,
          projectId: input.projectId,
          runId: input.runId,
          observationId: input.observationId,
          type: input.type,
          detail: input.detail,
          createdAt: now(),
        });
        return toFindingEvent(q.findingEventById.get(id) as FindingEventRow);
      });
    },

    dismissFinding(findingId, { reason, note }) {
      return tx(() => {
        if (!findingUnscoped(findingId)) throw new NotFoundError('Finding not found');
        return q.dismissFinding.run({ id: findingId, reason, note, createdAt: now() }).changes === 0 ? null : findingUnscoped(findingId);
      });
    },

    restoreFinding(findingId) {
      q.restoreFinding.run(now(), findingId);
    },

    listFindingEventsForRun(userId, runId) {
      return (q.eventsForRunOwned.all(runId, userId) as FindingEventRow[]).map(toFindingEvent);
    },

    // ---- commit relations -------------------------------------------------------------
    getCommitRelation(projectId, baseSha, headSha) {
      if (baseSha === headSha) return 'identical';
      const direct = q.commitRelation.get(projectId, baseSha, headSha) as { relation: CommitRelation } | undefined;
      if (direct) return direct.relation;
      const inverse = q.commitRelation.get(projectId, headSha, baseSha) as { relation: CommitRelation } | undefined;
      return inverse ? INVERSE_RELATION[inverse.relation] : 'unknown';
    },

    putCommitRelation: (projectId, baseSha, headSha, relation) => putRelation(projectId, baseSha, headSha, relation),

    listCommitRelations(projectId) {
      return q.commitRelationsForProject.all(projectId) as StoredCommitRelation[];
    },

    // ---- evidence for findings ---------------------------------------------------------
    listCheckResultsForProject(projectId, checkId) {
      const rows = q.checkResultsForProjectCheck.all(projectId, checkId) as Array<
        CheckResultRow & { run_commit_sha: string; run_state: string; run_created_at: string; run_finished_at: string | null; run_checks_requested: string }
      >;
      const withCoverage = coverageReader(projectId);
      return rows.map((row) => ({
        run: {
          id: row.run_id,
          commitSha: row.run_commit_sha,
          state: row.run_state as Run['state'],
          createdAt: row.run_created_at,
          finishedAt: row.run_finished_at,
          checksRequested: JSON.parse(row.run_checks_requested) as Run['checksRequested'],
        },
        result: withCoverage(toCheckResult(row), row.run_commit_sha),
      }));
    },

    listItemObservations(projectId, checkId) {
      const rows = q.itemObservationsForCheck.all(projectId, checkId) as Array<Pick<ObservationRow, 'id' | 'check_result_id' | 'key' | 'status'> & { path: string | null; session_check: string | null; test_entries: string | null; flagged: string | null; secret: string | null }>;
      return rows.map((row) => ({
        id: row.id,
        checkResultId: row.check_result_id,
        key: row.key,
        status: row.status as ItemObservation['status'],
        path: typeof row.path === 'string' ? row.path : null,
        sessionCheck: row.session_check === null ? null : (JSON.parse(row.session_check) as JsonValue),
        testEntries: row.test_entries === null ? [] : (JSON.parse(row.test_entries) as ItemObservation['testEntries']),
        flagged: flaggedLine(row.flagged === null ? null : (JSON.parse(row.flagged) as Record<string, unknown>)),
        secret: secretPlace(row.secret === null ? null : (JSON.parse(row.secret) as Record<string, unknown>)),
      }));
    },

    listProjectsWithFindings(options) {
      const rows = q.projectsWithFindings.all({ userId: options?.userId ?? null, rule: options?.notSettledUnder ?? null }) as Array<Pick<ProjectRow, 'id' | 'user_id' | 'mode'>>;
      return rows.map((row) => ({ id: row.id, userId: row.user_id, mode: row.mode as Project['mode'] }));
    },

    markFindingsSettled(projectId, rule) {
      q.markFindingsSettled.run(projectId, rule);
    },

    listArchiveFiles: archiveFiles,

    putArchiveFile(projectId, file) {
      q.putArchiveFile.run(projectId, file.commitSha, file.path, file.state, now());
    },

    // ---- assistant --------------------------------------------------------------------
    addAssistantMessage(input) {
      return tx(() => {
        requireOwnedProject(input.userId, input.projectId);
        const chatId = input.chatId ?? null;
        if (chatId !== null) requireChat(input.userId, chatId, input.projectId);
        const id = newId('msg');
        const createdAt = now();
        q.insertMessage.run({
          id,
          userId: input.userId,
          projectId: input.projectId,
          role: input.role,
          content: input.content,
          citations: toJson(input.citations),
          source: input.source,
          createdAt,
          turnId: input.turnId ?? null,
          chatId,
        });
        if (chatId !== null) q.touchChat.run(createdAt, chatId);
        return toAssistantMessage(q.messageById.get(id) as AssistantMessageRow);
      });
    },

    listAssistantMessages(userId, projectId, options) {
      const limit = listLimit(options?.limit);
      const rows = options?.chatId === undefined ? q.listMessages.all(userId, projectId, limit) : q.listMessagesInChat.all(userId, projectId, options.chatId, limit);
      return (rows as AssistantMessageRow[]).map(toAssistantMessage);
    },

    getAssistantMessages: (userId, projectId, ids) =>
      (q.messagesOwned.all({ userId, projectId, ids: JSON.stringify(ids) }) as AssistantMessageRow[]).map(toAssistantMessage),

    addProjectNote(input) {
      return tx(() => {
        requireOwnedProject(input.userId, input.projectId);
        const id = newId('note');
        q.insertNote.run({
          id,
          userId: input.userId,
          projectId: input.projectId,
          body: input.body,
          author: input.author,
          createdAt: now(),
        });
        return toProjectNote(q.noteById.get(id) as ProjectNoteRow);
      });
    },

    listProjectNotes(userId, projectId) {
      return (q.listNotes.all(userId, projectId) as ProjectNoteRow[]).map(toProjectNote);
    },

    deleteProjectNote(userId, noteId) {
      return q.deleteNote.run(noteId, userId).changes > 0;
    },

    // ---- personal agent ---------------------------------------------------------------
    addPersonalAgentMessage(input) {
      return tx(() => {
        if (!store.getUser(input.userId)) throw new NotFoundError('User not found');
        const chatId = input.chatId ?? null;
        if (chatId !== null) requireChat(input.userId, chatId, null);
        const id = newId('msg');
        const createdAt = now();
        q.insertPersonalMessage.run({
          id,
          userId: input.userId,
          role: input.role,
          content: input.content,
          citations: toJson(input.citations),
          source: input.source,
          createdAt,
          turnId: input.turnId ?? null,
          chatId,
        });
        if (chatId !== null) q.touchChat.run(createdAt, chatId);
        return toPersonalAgentMessage(q.personalMessageById.get(id) as PersonalAgentMessageRow);
      });
    },

    listPersonalAgentMessages(userId, options) {
      const limit = listLimit(options?.limit);
      const rows = options?.chatId === undefined ? q.listPersonalMessages.all(userId, limit) : q.listPersonalMessagesInChat.all(userId, options.chatId, limit);
      return (rows as PersonalAgentMessageRow[]).map(toPersonalAgentMessage);
    },

    getPersonalAgentMessages: (userId, ids) => (q.personalMessagesOwned.all({ userId, ids: JSON.stringify(ids) }) as PersonalAgentMessageRow[]).map(toPersonalAgentMessage),

    // ---- chats --------------------------------------------------------------------------
    createChat(input) {
      return tx(() => {
        if (input.projectId === null) {
          if (!store.getUser(input.userId)) throw new NotFoundError('User not found');
        } else {
          requireOwnedProject(input.userId, input.projectId);
        }
        const id = newId('chat');
        q.insertChat.run({ id, userId: input.userId, projectId: input.projectId, title: input.title, createdAt: now() });
        return toChat(q.chatOwned.get(id, input.userId) as ChatRow);
      });
    },

    getChat(userId, chatId) {
      const row = q.chatOwned.get(chatId, userId) as ChatRow | undefined;
      return row ? toChat(row) : null;
    },

    chatOutline(userId, projectId, chatId) {
      const row = q.chatOwned.get(chatId, userId) as ChatRow | undefined;
      if (!row || (row.project_id ?? null) !== projectId) return null;
      return (projectId === null ? personalOutline : projectOutline)(chatId);
    },

    getEarlierChat(userId, projectId) {
      const row = projectId === null ? q.earlierPersonalChat.get(userId) : q.earlierProjectChat.get(userId, projectId);
      return (row as { chatId: string | null } | undefined) ?? null;
    },

    keepsLateMessages: (userId, chatId) => q.keepsLateMessages.get(userId, chatId) !== undefined,

    listChats(userId, projectId, options) {
      const text = options?.search?.trim().toLowerCase();
      const params = { userId, search: text ? text : null, limit: listLimit(options?.limit) };
      const rows = projectId === null ? q.listPersonalChats.all(params) : q.listProjectChats.all({ ...params, projectId });
      return (rows as ChatRow[]).map(toChatSummary);
    },

    renameChat(userId, chatId, title) {
      return q.renameChat.run(title, chatId, userId).changes > 0;
    },

    deleteChat(userId, chatId) {
      return q.deleteChat.run(chatId, userId).changes > 0;
    },

    // ---- runs on the agent host ---------------------------------------------------------
    beginAgentRun(agentName) {
      const id = randomUUID();
      q.insertAgentRun.run(id, agentName, now(), options.owner ?? null);
      return id;
    },
    setAgentRunId(id, runId) {
      q.setAgentRunId.run(runId, id);
    },
    endAgentRun(id) {
      q.deleteAgentRun.run(id);
    },
    listAgentRuns() {
      return q.listAgentRuns.all() as AgentRun[];
    },
    soleUser() {
      if (inMemory) return true;
      // Every connection to a database in WAL mode keeps a shared lock on the file for as long as
      // it is open, and leaving that mode takes the whole file. So it works only when no other
      // process has it open. It is tried without waiting, and WAL mode is taken up again at once.
      db.pragma('busy_timeout = 0');
      try {
        // Only leaving it is a proof, so this starts in it, also when it could not be taken up again the last time.
        if (db.pragma('journal_mode = WAL', { simple: true }) !== 'wal') return false;
        return db.pragma('journal_mode = DELETE', { simple: true }) === 'delete';
      } catch {
        return false;
      } finally {
        takeUpWal();
      }
    },

    // ---- token use ------------------------------------------------------------------------
    addTokenUse(input) {
      const { counts } = input;
      q.insertTokenUse.run({
        id: randomUUID(),
        userId: input.userId,
        mode: input.mode,
        source: input.source,
        projectId: input.projectId,
        model: input.model,
        inputTokens: counts?.inputTokens ?? null,
        outputTokens: counts?.outputTokens ?? null,
        totalTokens: counts?.totalTokens ?? null,
        createdAt: now(),
      });
    },
    sumTokenUse(userId, mode, since) {
      return q.sumTokenUse.all({ userId, mode, since: since ?? null }) as Array<TokenSum & { source: TokenSource }>;
    },
    firstTokenUseAt(userId, mode) {
      return (q.firstTokenUseAt.get(userId, mode) as { at: string | null }).at;
    },
    listReviewModelUse(userId, mode) {
      const rows = q.listReviewModelUse.all(userId, mode) as Array<Omit<ReviewModelUse, 'checksRequested' | 'started' | 'usage'> & { checksRequested: string; started: number; usage: string | null }>;
      return rows.map((row) => ({
        ...row,
        checksRequested: JSON.parse(row.checksRequested) as CheckRef[],
        started: row.started === 1,
        usage: row.usage === null ? null : (parseModelUsage(row.usage) ?? 'unreadable'),
      }));
    },
  };

  try {
    auditInputResolutions(db, store);
  } catch (err) {
    db.close();
    throw err;
  }
  return store;
}
