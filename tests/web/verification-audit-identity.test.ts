import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { openStore } from '../../src/db/index.ts';
import { findingRecords } from '../../src/assistant/prompt.ts';
import { eventInvalidated } from '../../src/web/labels.ts';
import { renderFinding } from '../../src/web/views/finding.ts';

it('presents a real audit withdrawal without invalidating a v3 fix of the sign-in password in the same run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-identity-'));
  const path = join(dir, 'old.sqlite');
  try {
    const db = new Database(path);
    for (const migration of MIGRATIONS.slice(0, 11)) db.exec(migration);
    db.pragma('user_version = 11');
    const at = '2026-01-01T00:00:00.000Z';
    const c1 = 'a'.repeat(40), c2 = 'b'.repeat(40);
    db.prepare("INSERT INTO users VALUES ('u', NULL, 'user', 'User', 1, ?)").run(at);
    db.prepare("INSERT INTO projects VALUES ('p', 'u', 'fixture', 1, 'x/y', NULL, 'main', 'ok', NULL, ?)").run(at);
    const addRun = db.prepare(`INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, checks_requested, idempotency_key, snapshot_id, state, attempt, commit_relations, reconciled, created_at)
      VALUES (?, 'p', 'u', 'fixture', ?, 'x', ?, ?, 's', 'complete', 1, '{}', 1, ?)`);
    addRun.run('base', c1, JSON.stringify([{ id: 'input-not-logged', version: '1' }]), 'i1', at);
    addRun.run('mixed', c2, JSON.stringify([{ id: 'input-not-logged', version: '1' }, { id: 'input-not-logged', version: '3' }]), 'i2', at);
    db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', ?)").run(c1, c2, at);
    const result = db.prepare(`INSERT INTO check_results (id, run_id, project_id, check_id, check_version, kind, outcome, summary, duration_ms, position)
      VALUES (?, ?, 'p', 'input-not-logged', ?, 'assertion', ?, 'result', 1, ?)`);
    const observation = db.prepare(`INSERT INTO observations (id, check_result_id, run_id, project_id, key, title, status, severity, expected, observed, location, position)
      VALUES (?, ?, ?, 'p', 'sign-in-password', 'Sign-in password', ?, 'high', 'x', 'x', '{"type":"scenario","scenario":"test"}', 0)`);
    const note = db.prepare(`INSERT INTO evidence (id, observation_id, check_result_id, run_id, project_id, type, summary, data, redactions, position)
      VALUES (?, ?, ?, ?, 'p', 'note', 'x', ?, '[]', 0)`);
    for (const [id, run, version, outcome, status, position] of [
      ['base-result', 'base', '1', 'fail', 'violated', 0],
      ['legacy-result', 'mixed', '1', 'pass', 'satisfied', 0],
      ['v3-result', 'mixed', '3', 'pass', 'satisfied', 1],
    ] as const) {
      result.run(id, run, version, outcome, position);
      observation.run(`${id}-obs`, id, run, status);
      note.run(`${id}-note`, `${id}-obs`, id, run, JSON.stringify({ text: 'a test entry', text_searched: true, in_logs: status === 'violated' }));
    }
    db.prepare("INSERT INTO findings VALUES ('f', 'p', 'input-not-logged', 'sign-in-password', 'failed_assertion', 'Sign-in password', 'high', 'verified_fixed', 'base', 'base', ?, 'mixed', ?, ?)").run(c1, at, at);
    const event = db.prepare("INSERT INTO finding_events VALUES (?, 'f', 'p', 'mixed', ?, 'verified_fixed', ?, ?)");
    event.run('legacy-event', 'legacy-result-obs', 'Legacy verification.', at);
    event.run('v3-event', 'v3-result-obs', 'Reliable verification.', at);
    db.close();

    const store = openStore({ path });
    try {
      const item = store.getFinding('u', 'f')!;
      const legacy = item.events.find(e => e.id === 'legacy-event')!;
      const valid = item.events.find(e => e.id === 'v3-event')!;
      const withdrawal = item.events.find(e => e.type === 'verification_withdrawn')!;
      expect(withdrawal.detail).toContain('verification event legacy-event:');
      expect(item.finding.status).toBe('verified_fixed');
      expect(eventInvalidated(legacy, item.events)).toBe(true);
      expect(eventInvalidated(valid, item.events)).toBe(false);
      const page = renderFinding({ mode: 'fixture', user: null, csrfToken: null }, item);
      expect(page).toContain('Verified fixed (invalidated)');
      expect(page).toContain('Reliable verification.');
      const record = findingRecords(store, 'u', 'p')[0]!;
      expect(record.events.find(e => e.detail.includes('withdrawn and'))).toMatchObject({ invalidated: true });
      expect(record.events.find(e => e.detail === 'Reliable verification.')).not.toHaveProperty('invalidated');
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
