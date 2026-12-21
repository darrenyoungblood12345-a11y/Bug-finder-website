import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const X = 'c'.repeat(40);

describe('migration for commit relations and source coverage', () => {
  it('keeps the relations stored on existing runs and leaves old results without coverage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bug-finder-ledger-'));
    dirs.push(dir);
    const path = join(dir, 'store.sqlite');

    // A database as the first schema version left it.
    const raw = new Database(path);
    raw.exec(MIGRATIONS[0]!);
    raw.pragma('user_version = 1');
    const at = '2026-12-01T00:00:00.000Z';
    raw.prepare(`INSERT INTO users VALUES ('usr_old000000000', NULL, 'alex', 'Alex', 1, ?)`).run(at);
    raw.prepare(`INSERT INTO projects VALUES ('prj_old000000000', 'usr_old000000000', 'fixture', 1, 'demo/shop', NULL, 'main', 'ok', NULL, ?)`).run(at);
    const insertRun = raw.prepare(
      `INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, commit_committed_at, checks_requested, idempotency_key,
         snapshot_id, lab_job_id, state, attempt, progress, failure, commit_relations, lab_runner, lab_worker_id, lab_unreachable_since,
         reconciled, created_at, started_at, finished_at)
       VALUES (?, 'prj_old000000000', 'usr_old000000000', 'fixture', ?, 'x', NULL, '[]', ?, 'snap', NULL, 'complete', 1, NULL, NULL, ?,
         NULL, NULL, NULL, 1, ?, NULL, NULL)`,
    );
    insertRun.run('run_old000000001', A, 'key-1', '{}', at);
    insertRun.run('run_old000000002', B, 'key-2', JSON.stringify({ [A]: 'ahead', [X]: 'unknown', [B]: 'identical' }), at);
    raw
      .prepare(
        `INSERT INTO check_results VALUES ('chk_old000000001', 'run_old000000002', 'prj_old000000000', 'cookie-flags-source', '1',
           'source_review', 'nothing_flagged', 'Nothing flagged.', NULL, 1, 0)`,
      )
      .run();
    raw.close();

    const store = openStore({ path });
    expect(store.getCommitRelation('prj_old000000000', A, B)).toBe('ahead');
    expect(store.getCommitRelation('prj_old000000000', B, A)).toBe('behind');
    expect(store.getCommitRelation('prj_old000000000', X, B)).toBe('unknown');
    expect(store.getRunReportUnscoped('run_old000000002')!.checks[0]!.coverage).toBeNull();
    store.close();
  });
});
