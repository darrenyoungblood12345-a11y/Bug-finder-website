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
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);
const E = 'e'.repeat(40);
const PROJECT = 'prj_old000000000';

describe('commit relations backfill with malformed stored relations', () => {
  it('opens, and backfills only the well-formed relations of commit ids', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bug-finder-ledger-'));
    dirs.push(dir);
    const path = join(dir, 'store.sqlite');

    // A database at the schema version just before the commit relations table.
    const version = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE commit_relations'));
    expect(version).toBeGreaterThan(0);
    const raw = new Database(path);
    for (const sql of MIGRATIONS.slice(0, version)) raw.exec(sql);
    raw.pragma(`user_version = ${version}`);
    const at = '2026-12-01T00:00:00.000Z';
    raw.prepare(`INSERT INTO users VALUES ('usr_old000000000', NULL, 'alex', 'Alex', 1, ?)`).run(at);
    raw.prepare(`INSERT INTO projects VALUES (?, 'usr_old000000000', 'fixture', 1, 'demo/shop', NULL, 'main', 'ok', NULL, ?)`).run(PROJECT, at);
    const insertRun = raw.prepare(
      `INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, commit_committed_at, checks_requested, idempotency_key,
         snapshot_id, lab_job_id, state, attempt, progress, failure, commit_relations, lab_runner, lab_worker_id, lab_unreachable_since,
         reconciled, created_at, started_at, finished_at)
       VALUES (?, ?, 'usr_old000000000', 'fixture', ?, 'x', NULL, '[]', ?, 'snap', NULL, 'complete', 1, NULL, NULL, ?,
         NULL, NULL, NULL, 1, ?, NULL, NULL)`,
    );
    insertRun.run('run_old000000001', PROJECT, B, 'key-1', 'not json', at);
    insertRun.run('run_old000000002', PROJECT, C, 'key-2', '', at);
    insertRun.run('run_old000000003', PROJECT, D, 'key-3', JSON.stringify([A, 'ahead']), at);
    insertRun.run('run_old000000004', PROJECT, E, 'key-4', JSON.stringify({ [A]: 'ahead', 'not-a-commit': 'ahead', [C.toUpperCase()]: 'behind' }), at);
    raw.close();

    const store = openStore({ path });
    expect(store.listCommitRelations(PROJECT)).toEqual([[A, E, 'ahead']]);
    store.close();
  });
});
