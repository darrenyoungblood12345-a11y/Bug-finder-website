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

  it('stores the request with a new run, and only removes a run the lab never took', () => {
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

    const linked = store.createRun(newRunInput(project));
    store.updateRun(linked.id, { labJobId: 'job_abcdefgh12345678' });
    expect(store.deleteUnsubmittedRun(linked.id)).toBe(false);
    expect(store.getRunUnscoped(linked.id)).not.toBeNull();

    // Another process has sent it too and does not know whether the lab took it.
    const waiting = store.createRun(newRunInput(project));
    store.updateRun(waiting.id, { labUnreachableSince: '2026-12-19T12:00:00.000Z' });
    expect(store.deleteUnsubmittedRun(waiting.id)).toBe(false);
    expect(store.getRunUnscoped(waiting.id)).not.toBeNull();

    expect(store.deleteUnsubmittedRun(run.id)).toBe(true);
    expect(store.getRunUnscoped(run.id)).toBeNull();
  });
});
