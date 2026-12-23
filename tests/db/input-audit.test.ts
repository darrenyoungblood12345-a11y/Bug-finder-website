import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { openStore } from '../../src/db/index.ts';

it('withdraws an unsupported pre-upgrade resolution atomically and only once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'input-audit-'));
  const path = join(dir, 'old.sqlite');
  try {
    const db = new Database(path);
    // Schema as shipped before this upgrade, not the current schema.
    for (const migration of MIGRATIONS.slice(0, 11)) db.exec(migration);
    db.pragma('user_version = 11');
    const at = '2026-01-01T00:00:00.000Z';
    db.prepare("INSERT INTO users VALUES ('u', NULL, 'user', 'User', 1, ?)").run(at);
    db.prepare("INSERT INTO projects VALUES ('p', 'u', 'fixture', 1, 'x/y', NULL, 'main', 'ok', NULL, ?)").run(at);
    db.prepare(`INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, checks_requested, idempotency_key, snapshot_id, state, attempt, commit_relations, reconciled, created_at)
      VALUES ('r', 'p', 'u', 'fixture', ?, 'x', '[]', 'i', 's', 'complete', 1, '{}', 1, ?)`).run('a'.repeat(40), at);
    db.prepare(`INSERT INTO findings VALUES ('f', 'p', 'input-not-logged', 'field', 'failed_assertion', 'Field', 'high', 'verified_fixed', 'r', 'r', ?, 'r', ?, ?)`).run('a'.repeat(40), at, at);
    db.prepare("INSERT INTO finding_events VALUES ('e', 'f', 'p', 'r', NULL, 'verified_fixed', 'old claim', ?)").run(at);
    db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON finding_events WHEN NEW.type = 'verification_withdrawn' BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END");
    db.close();
    expect(() => openStore({ path })).toThrow('injected audit failure');
    const retry = new Database(path);
    expect(retry.prepare("SELECT count(*) AS n FROM finding_events WHERE type = 'verification_withdrawn'").get()).toEqual({ n: 0 });
    expect(retry.prepare('SELECT count(*) AS n FROM audit_versions').get()).toEqual({ n: 0 });
    retry.exec('DROP TRIGGER fail_audit');
    retry.close();
    for (let i = 0; i < 2; i++) {
      const store = openStore({ path });
      const item = store.getFinding('u', 'f')!;
      expect(item.finding.status).toBe('verification_required');
      expect(item.finding.resolvedRunId).toBeNull();
      expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(1);
      expect(item.events.find(e => e.type === 'verified_fixed')?.detail).toBe('old claim');
      store.close();
    }
    const check = new Database(path);
    expect(check.pragma('foreign_key_check')).toEqual([]);
    check.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
