import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import type { JobRequestV1 } from '../../src/lab/contract.ts';
import { SHA_A, SNAPSHOT, memoryStore, newRunInput } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('runs keep their exact job request', () => {
  it('upgrades a database from before the column without touching its runs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bug-finder-db-'));
    dirs.push(dir);
    const path = join(dir, 'store.sqlite');
    const before = MIGRATIONS.findIndex((sql) => sql.includes('ADD COLUMN lab_request'));
    expect(before).toBeGreaterThan(0);

    const raw = new Database(path);
    for (const sql of MIGRATIONS.slice(0, before)) raw.exec(sql);
    raw.pragma(`user_version = ${before}`);
    raw.exec(`
      INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at)
        VALUES ('usr_old0000000000', NULL, 'old', 'Old', 1, '2026-01-01T00:00:00.000Z');
      INSERT INTO projects (id, user_id, mode, repo_id, repo_full_name, installation_id, default_branch, access_state, access_checked_at, created_at)
        VALUES ('prj_old0000000000', 'usr_old0000000000', 'fixture', 1, 'demo/shop', NULL, 'main', 'ok', NULL, '2026-01-01T00:00:00.000Z');
      INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, commit_committed_at, checks_requested,
          idempotency_key, snapshot_id, lab_job_id, state, attempt, progress, failure, commit_relations, lab_runner,
          lab_worker_id, lab_unreachable_since, reconciled, created_at, started_at, finished_at)
        VALUES ('run_old0000000000', 'prj_old0000000000', 'usr_old0000000000', 'fixture', '${SHA_A}', 'Old run', NULL,
          '[{"id":"session-cookie-httponly","version":"1"}]', 'rv_old', '${SNAPSHOT}', NULL, 'queued', 1, NULL, NULL, '{}', NULL,
          NULL, NULL, 0, '2026-01-01T00:00:00.000Z', NULL, NULL);
    `);
    raw.close();

    const store = openStore({ path });
    const run = store.getRunUnscoped('run_old0000000000');
    expect(run?.idempotencyKey).toBe('rv_old');
    expect(run?.labJobId).toBeNull();
    expect(store.getRunLabRequest('run_old0000000000')).toBeNull();
    store.close();
  });

  it('stores the request with a new run', () => {
    const { store } = memoryStore();
    const user = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
    const project = store.createProject({ userId: user.id, mode: 'fixture', repoId: 1, repoFullName: 'demo/shop', installationId: null, defaultBranch: 'main' });
    const input = newRunInput(project);
    const labRequest: JobRequestV1 = {
      contract_version: '1',
      idempotency_key: input.idempotencyKey,
      mode: 'fixture',
      subject: { user_ref: user.id, project_ref: project.id },
      source: { repository: 'demo/shop', commit_sha: SHA_A, snapshot_id: SNAPSHOT },
      checks: input.checksRequested,
      submitted_at: '2026-12-19T12:00:00.000Z',
    };
    const run = store.createRun({ ...input, labRequest });
    expect(store.getRunLabRequest(run.id)).toEqual(labRequest);
  });
});

describe('a recorded run is never removed', () => {
  /** The statement with which earlier versions removed a run whose first submission the lab turned away, word for word. */
  const EARLIER_DELETE = `DELETE FROM runs WHERE id = ? AND lab_job_id IS NULL AND lab_unreachable_since IS NULL AND state = 'queued' AND reconciled = 0
         AND NOT EXISTS (SELECT 1 FROM check_results c WHERE c.run_id = runs.id)
         AND NOT EXISTS (SELECT 1 FROM finding_events e WHERE e.run_id = runs.id)`;

  it('also not by a site of an earlier version that still runs on the upgraded database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bug-finder-db-'));
    dirs.push(dir);
    const path = join(dir, 'store.sqlite');
    const store = openStore({ path });
    const user = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
    const project = store.createProject({ userId: user.id, mode: 'fixture', repoId: 1, repoFullName: 'demo/shop', installationId: null, defaultBranch: 'main' });
    const run = store.createRun(newRunInput(project));

    const earlier = new Database(path);
    earlier.pragma('foreign_keys = ON');
    // That site takes "nothing removed" for a run another process works on, and keeps it.
    expect(earlier.prepare(EARLIER_DELETE).run(run.id).changes).toBe(0);
    expect(store.getRunUnscoped(run.id)).toEqual(run);

    // Removing a whole account still takes its runs along.
    store.beginSubmission(run.id);
    earlier.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    expect(store.getRunUnscoped(run.id)).toBeNull();
    expect(store.listRunsBeingSubmitted()).toEqual([]);
    earlier.close();
    store.close();
  });

  it('an attempt stays on record until it is ended, and a lost answer marks the others', () => {
    const { store } = memoryStore();
    const user = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
    const project = store.createProject({ userId: user.id, mode: 'fixture', repoId: 1, repoFullName: 'demo/shop', installationId: null, defaultBranch: 'main' });
    const [run, other] = [store.createRun(newRunInput(project)), store.createRun(newRunInput(project))];
    const first = store.beginSubmission(run.id, '2026-12-19T11:59:00.000Z');
    const second = store.beginSubmission(run.id);
    const unrelated = store.beginSubmission(other.id);
    expect(store.listRunsBeingSubmitted().map((r) => r.id)).toEqual([run.id, other.id]);
    expect(store.listSubmissions(run.id).map((s) => [s.id, s.inconclusive])).toEqual([[first, false], [second, false]]);

    store.endSubmission(first, { answerLost: true });
    store.endSubmission(first, { answerLost: true });
    expect(store.listSubmissions(run.id)).toEqual([{ id: second, sentAt: '2026-12-19T12:00:00.000Z', inconclusive: true }]);
    expect(store.listSubmissions(other.id)).toEqual([{ id: unrelated, sentAt: '2026-12-19T12:00:00.000Z', inconclusive: false }]);
    store.endSubmissions(run.id);
    expect(store.listRunsBeingSubmitted().map((r) => r.id)).toEqual([other.id]);
  });
});

describe('the names a repository has had', () => {
  it('are kept when it is renamed, also by a site of an earlier version, and are not those of another repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bug-finder-db-'));
    dirs.push(dir);
    const path = join(dir, 'store.sqlite');
    const store = openStore({ path });
    const user = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
    const shop = { userId: user.id, mode: 'fixture' as const, repoId: 1, installationId: null, defaultBranch: 'main' };
    const project = store.createProject({ ...shop, repoFullName: 'demo/first' });
    store.createProject({ ...shop, repoId: 2, repoFullName: 'demo/unrelated' });
    expect(store.listRepoNames(project.id)).toEqual(['demo/first']);

    store.updateProjectRepo(project.id, { repoFullName: 'demo/second', defaultBranch: 'main', installationId: null });
    const earlier = new Database(path);
    earlier.prepare('UPDATE projects SET repo_full_name = ?, default_branch = ?, installation_id = ? WHERE id = ?').run('demo/third', 'main', null, project.id);
    earlier.close();
    store.createProject({ ...shop, repoFullName: 'demo/fourth' });
    expect(store.listRepoNames(project.id)).toEqual(['demo/third', 'demo/second', 'demo/first', 'demo/fourth']);
    store.close();
  });
});
