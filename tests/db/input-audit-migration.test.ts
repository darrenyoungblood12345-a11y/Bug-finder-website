import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import type { Store } from '../../src/core/ports.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { openStore } from '../../src/db/index.ts';
import { reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { compareReports } from '../../src/reviews/compare.ts';
import { INPUT_EVIDENCE_RULE } from '../../src/checks/input-evidence.ts';
import { dispositionOf } from '../../src/reviews/disposition.ts';
import { collectRunExport, runExportMarkdown } from '../../src/reviews/export.ts';
import { WITHDRAWS_RESOLUTION } from '../../src/reviews/history.ts';

// Actual version-11 files: migration and startup audit both run against persisted history.
function legacy(setup: (db: Database.Database) => void, check: (store: Store) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'input-audit-real-'));
  const path = join(dir, 'legacy.sqlite');
  try {
    const db = new Database(path);
    db.pragma('foreign_keys = ON');
    for (const migration of MIGRATIONS.slice(0, 11)) db.exec(migration);
    db.pragma('user_version = 11');
    db.exec(`INSERT INTO users VALUES ('u', NULL, 'user', 'User', 1, '2026');
      INSERT INTO users VALUES ('other', NULL, 'other', 'Other', 1, '2026');
      INSERT INTO projects VALUES ('p', 'u', 'fixture', 1, 'x/y', NULL, 'main', 'ok', NULL, '2026');`);
    setup(db);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
    for (let i = 0; i < 2; i++) {
      const store = openStore({ path });
      try { check(store); expect(store.getFinding('other', 'f')).toBeNull(); }
      finally { store.close(); }
      if (i === 0) {
        // Simulate upgrading a database that already ran the previous audit.
        const priorAudit = new Database(path);
        priorAudit.prepare("UPDATE audit_versions SET version = ? WHERE name = 'input-resolution'").run(INPUT_EVIDENCE_RULE - 1);
        priorAudit.close();
      }
    }
    const upgraded = new Database(path);
    expect(upgraded.pragma('foreign_key_check')).toEqual([]);
    expect(upgraded.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    upgraded.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
// The item is the sign-in password: the one thing that version 3 of the check still shows.
function run(db: Database.Database, id: string, sha: string, versions: string[]) {
  db.prepare(`INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, checks_requested, idempotency_key, snapshot_id, state, attempt, commit_relations, reconciled, created_at)
    VALUES (?, 'p', 'u', 'fixture', ?, 'x', ?, ?, 's', 'complete', 1, '{}', 1, ?)`).run(id, sha, JSON.stringify(versions.map(version => ({ id: 'input-not-logged', version }))), id, id);
}
function sample(db: Database.Database, runId: string, id: string, version: string, status: 'violated' | 'satisfied') {
  db.prepare(`INSERT INTO check_results (id, run_id, project_id, check_id, check_version, kind, outcome, summary, duration_ms, position)
    VALUES (?, ?, 'p', 'input-not-logged', ?, 'assertion', ?, 'x', 1, 0)`).run(id, runId, version, status === 'violated' ? 'fail' : 'pass');
  db.prepare(`INSERT INTO observations VALUES (?, ?, ?, 'p', 'sign-in-password', 'Field', ?, 'high', 'x', 'x', ?, NULL, 0)`)
    .run('o' + id, id, runId, status, JSON.stringify({ type: 'scenario', step: 'x' }));
  // What the lab stores with an item: what it looked for, one note for each test entry.
  db.prepare(`INSERT INTO evidence (id, observation_id, check_result_id, run_id, project_id, type, summary, data, redactions, position)
    VALUES (?, ?, ?, ?, 'p', 'note', 'x', ?, '[]', 0)`).run('e' + id, 'o' + id, id, runId, JSON.stringify({ text: 'a test entry', text_searched: true, in_logs: status === 'violated' }));
}
function finding(db: Database.Database, status = 'verified_fixed', resolved: string | null = 'fix') {
  db.prepare(`INSERT INTO findings VALUES ('f', 'p', 'input-not-logged', 'sign-in-password', 'failed_assertion', 'Field', 'high', ?, 'base', 'base', ?, ?, '2026', '2026')`)
    .run(status, 'a'.repeat(40), resolved);
}
function event(db: Database.Database, id: string, runId: string, observation: string | null) {
  db.prepare("INSERT INTO finding_events VALUES (?, 'f', 'p', ?, ?, 'verified_fixed', 'original', '2026')").run(id, runId, observation);
}
function base(db: Database.Database, versions: string[] = ['3']) {
  run(db, 'base', 'a'.repeat(40), ['2']); sample(db, 'base', 'problem', '2', 'violated');
  run(db, 'fix', 'b'.repeat(40), versions);
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('a'.repeat(40), 'b'.repeat(40));
}

it('retains a proven v3 resolver across migration and restart', () => legacy(db => {
  base(db); sample(db, 'fix', 'good', '3', 'satisfied'); finding(db); event(db, 'good-event', 'fix', 'ogood');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verified_fixed');
  expect(item.finding.resolvedRunId).toBe('fix');
  expect(item.events.map(e => e.type)).toEqual(['verified_fixed']);
}));

it('withdraws a v3 resolver of a form field: version 3 could count an entry that the app had rejected', () => legacy(db => {
  base(db); sample(db, 'fix', 'old', '3', 'satisfied'); finding(db); event(db, 'old-event', 'fix', 'oold');
  for (const table of ['observations', 'findings']) db.exec(`UPDATE ${table} SET key = 'input:/notes:body'`);
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding).toMatchObject({ status: 'verification_required', resolvedRunId: null });
  expect(item.events.map(e => e.type)).toEqual(['verified_fixed', 'verification_withdrawn']);
}));

it.each(['1', '2'])('withdraws a v%s resolver with stored evidence', version => legacy(db => {
  base(db, [version]); sample(db, 'fix', 'old', version, 'satisfied'); finding(db); event(db, 'old-event', 'fix', 'oold');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verification_required');
  expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(1);
}));

it('corrects superseded history without reopening a valid resolution', () => legacy(db => {
  base(db, ['2']); sample(db, 'fix', 'old', '2', 'satisfied');
  run(db, 'later', 'c'.repeat(40), ['3']); sample(db, 'later', 'good', '3', 'satisfied');
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('a'.repeat(40), 'c'.repeat(40));
  finding(db, 'verified_fixed', 'later'); event(db, 'old-event', 'fix', 'oold'); event(db, 'good-event', 'later', 'ogood');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verified_fixed');
  expect(item.finding.resolvedRunId).toBe('later');
  expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(1);
  expect(item.events.find(e => e.type === 'verification_withdrawn')?.detail).toContain('old-event');
}));

it('corrects historical legacy claims even when the finding is open', () => legacy(db => {
  base(db, ['2']); sample(db, 'fix', 'old', '2', 'satisfied'); finding(db, 'open', null); event(db, 'old-event', 'fix', 'oold');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('open');
  expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(1);
}));

it('separates mixed-version events on one run by observation id', () => legacy(db => {
  base(db, ['2', '3']); sample(db, 'fix', 'old', '2', 'satisfied'); sample(db, 'fix', 'good', '3', 'satisfied');
  finding(db); event(db, 'old-event', 'fix', 'oold'); event(db, 'good-event', 'fix', 'ogood');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verified_fixed');
  const withdrawals = item.events.filter(e => e.type === 'verification_withdrawn');
  expect(withdrawals).toHaveLength(1);
  expect(withdrawals[0]!.detail).toContain('old-event');
}));

it('withdraws history whose specific observation is no longer eligible instead of borrowing another result', () => legacy(db => {
  base(db, ['2', '3']); sample(db, 'fix', 'old', '2', 'satisfied'); sample(db, 'fix', 'good', '3', 'satisfied');
  db.prepare("UPDATE observations SET key = 'different-field' WHERE id = 'oold'").run();
  finding(db); event(db, 'old-event', 'fix', 'oold'); event(db, 'good-event', 'fix', 'ogood');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verified_fixed');
  expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(1);
  expect(item.events.find(e => e.type === 'verification_withdrawn')?.detail).toContain('old-event');
}));

it('rolls back all audit corrections when a later event is ambiguous', () => {
  const dir = mkdtempSync(join(tmpdir(), 'input-audit-rollback-'));
  const path = join(dir, 'legacy.sqlite');
  try {
    const db = new Database(path);
    for (const sql of MIGRATIONS.slice(0, 11)) db.exec(sql);
    db.pragma('user_version = 11');
    db.exec(`INSERT INTO users VALUES ('u', NULL, 'user', 'User', 1, '2026');
      INSERT INTO projects VALUES ('p', 'u', 'fixture', 1, 'x/y', NULL, 'main', 'ok', NULL, '2026');`);
    base(db, ['2']); sample(db, 'fix', 'old', '2', 'satisfied');
    run(db, 'mixed', 'c'.repeat(40), ['2', '3']);
    sample(db, 'mixed', 'mixed-old', '2', 'satisfied'); sample(db, 'mixed', 'mixed-good', '3', 'satisfied');
    finding(db); event(db, 'old-event', 'fix', 'oold'); event(db, 'ambiguous', 'mixed', null);
    const before = db.prepare('SELECT * FROM finding_events ORDER BY rowid').all();
    db.close();
    expect(() => openStore({ path })).toThrow('Cannot identify mixed-version resolution event ambiguous');
    const after = new Database(path);
    try {
      expect(after.prepare('SELECT * FROM finding_events ORDER BY rowid').all()).toEqual(before);
      expect(after.prepare('SELECT status, resolved_run_id FROM findings').get()).toEqual({ status: 'verified_fixed', resolved_run_id: 'fix' });
      expect(after.prepare('SELECT * FROM audit_versions').all()).toEqual([]);
      expect(after.pragma('foreign_key_check')).toEqual([]);
    } finally { after.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('fails startup on an unidentifiable mixed-version event', () => {
  expect(() => legacy(db => {
    base(db, ['2', '3']); sample(db, 'fix', 'old', '2', 'satisfied'); sample(db, 'fix', 'good', '3', 'satisfied');
    finding(db); event(db, 'ambiguous', 'fix', null);
  }, () => { throw new Error('startup should not succeed'); })).toThrow('Cannot identify mixed-version resolution event ambiguous');
});

it('fails closed when an unlinked event shares a run with another version lacking a satisfaction', () => {
  expect(() => legacy(db => {
    base(db, ['2', '3']); sample(db, 'fix', 'old', '2', 'violated'); sample(db, 'fix', 'good', '3', 'satisfied');
    finding(db); event(db, 'ambiguous', 'fix', null);
  }, () => { throw new Error('startup should not succeed'); })).toThrow('Cannot identify mixed-version resolution event ambiguous');
});

it('withdraws a historical event with no remaining evidence while retaining a later v3 fix', () => legacy(db => {
  base(db, ['2']);
  run(db, 'later', 'c'.repeat(40), ['3']); sample(db, 'later', 'good', '3', 'satisfied');
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('a'.repeat(40), 'c'.repeat(40));
  finding(db, 'verified_fixed', 'later'); event(db, 'missing-event', 'fix', null); event(db, 'good-event', 'later', 'ogood');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.resolvedRunId).toBe('later');
  expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(1);
  expect(item.events.find(e => e.type === 'verification_withdrawn')?.detail).toContain('missing-event');
}));

it('withdraws an unsupported current v3 event when a different v3 run supplies the valid resolver', () => legacy(db => {
  base(db); db.exec('DELETE FROM commit_relations'); sample(db, 'fix', 'bad', '3', 'satisfied');
  run(db, 'later', 'c'.repeat(40), ['3']); sample(db, 'later', 'good', '3', 'satisfied');
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('a'.repeat(40), 'c'.repeat(40));
  finding(db); event(db, 'bad-event', 'fix', 'obad');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.resolvedRunId).toBe('later');
  expect(item.events.find(e => e.type === 'verification_withdrawn')?.detail).toContain('bad-event');
  expect(item.events.filter(e => e.type === 'verified_fixed' && e.runId === 'later')).toHaveLength(1);
}));

it('withdraws only an unsupported historical v3 event when a different current v3 event is valid', () => legacy(db => {
  base(db); db.exec('DELETE FROM commit_relations'); sample(db, 'fix', 'bad', '3', 'satisfied');
  run(db, 'later', 'c'.repeat(40), ['3']); sample(db, 'later', 'good', '3', 'satisfied');
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('a'.repeat(40), 'c'.repeat(40));
  finding(db, 'verified_fixed', 'later'); event(db, 'bad-event', 'fix', 'obad'); event(db, 'good-event', 'later', 'ogood');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verified_fixed');
  expect(item.finding.resolvedRunId).toBe('later');
  const withdrawals = item.events.filter(e => e.type === 'verification_withdrawn');
  expect(withdrawals).toHaveLength(1);
  expect(withdrawals[0]!.detail).toContain('bad-event');
  expect(withdrawals[0]!.detail).not.toContain('good-event');
}));

it('preserves a valid historical v3 event after a later recorded regression', () => legacy(db => {
  base(db); sample(db, 'fix', 'first-good', '3', 'satisfied');
  run(db, 'regression', 'c'.repeat(40), ['2']); sample(db, 'regression', 'regression', '2', 'violated');
  run(db, 'later', 'd'.repeat(40), ['3']); sample(db, 'later', 'later-good', '3', 'satisfied');
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('c'.repeat(40), 'd'.repeat(40));
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('a'.repeat(40), 'd'.repeat(40));
  finding(db, 'verified_fixed', 'later');
  db.prepare("UPDATE findings SET last_seen_run_id = 'regression', last_seen_commit_sha = ? WHERE id = 'f'").run('c'.repeat(40));
  event(db, 'first-event', 'fix', 'ofirst-good');
  db.prepare("INSERT INTO finding_events VALUES ('reopened', 'f', 'p', 'regression', 'oregression', 'reopened', 'regression', '2026')").run();
  event(db, 'later-event', 'later', 'olater-good');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verified_fixed');
  expect(item.finding.resolvedRunId).toBe('later');
  expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(0);
}));

it('anchors resolution to the first problem run even when its observation is missing', () => legacy(db => {
  base(db); db.exec("DELETE FROM observations WHERE id = 'oproblem'; DELETE FROM commit_relations");
  run(db, 'middle', 'c'.repeat(40), ['2']); sample(db, 'middle', 'later-problem', '2', 'violated');
  sample(db, 'fix', 'good', '3', 'satisfied');
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('c'.repeat(40), 'b'.repeat(40));
  finding(db); event(db, 'good-event', 'fix', 'ogood');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verification_required');
  expect(item.finding.resolvedRunId).toBeNull();
  expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(1);
  expect(item.events.find(e => e.type === 'verification_withdrawn')?.detail).toContain('good-event');
}));

it('does not reverify an unsupported resolution when the surviving fix is reconciled', () => legacy(db => {
  base(db); db.exec("DELETE FROM observations WHERE id = 'oproblem'; DELETE FROM commit_relations");
  run(db, 'middle', 'c'.repeat(40), ['2']); sample(db, 'middle', 'later-problem', '2', 'violated');
  sample(db, 'fix', 'good', '3', 'satisfied');
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('c'.repeat(40), 'b'.repeat(40));
  finding(db); event(db, 'good-event', 'fix', 'ogood');
}, store => {
  expect(store.getFinding('u', 'f')!.finding.status).toBe('verification_required');
  store.transaction(() => reconcileCompletedRun(store, store.getRunUnscoped('fix')!));
  expect(store.getFinding('u', 'f')!.finding.status).toBe('verification_required');
}));

it('does not call a pairwise pass fixed when a persisted status lacks anchored support', () => legacy(db => {
  base(db); db.exec("DELETE FROM observations WHERE id = 'oproblem'; DELETE FROM commit_relations");
  run(db, 'middle', 'c'.repeat(40), ['3']); sample(db, 'middle', 'middle-problem', '3', 'violated');
  sample(db, 'fix', 'good', '3', 'satisfied');
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('c'.repeat(40), 'b'.repeat(40));
  finding(db); event(db, 'good-event', 'fix', 'ogood');
}, store => {
  store.updateFinding('f', { status: 'verified_fixed', resolvedRunId: 'fix' });
  const cmp = compareReports(store, store.getRunReportUnscoped('middle')!, store.getRunReportUnscoped('fix')!);
  expect(cmp.checks.flatMap(c => c.observations).find(o => o.key === 'sign-in-password')?.change).not.toBe('fixed');
  store.updateFinding('f', { status: 'verification_required', resolvedRunId: null });
}));

it('keeps all anchors across later violations and resolves only when ancestry arrives', () => {
  let first = true;
  legacy(db => {
    base(db); db.exec("DELETE FROM observations WHERE id = 'oproblem'; DELETE FROM commit_relations");
    run(db, 'middle', 'c'.repeat(40), ['3']); sample(db, 'middle', 'middle-problem', '3', 'violated');
    run(db, 'zlate', 'd'.repeat(40), ['2']); sample(db, 'zlate', 'late-problem', '2', 'violated');
    sample(db, 'fix', 'good', '3', 'satisfied');
    db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('c'.repeat(40), 'b'.repeat(40));
    finding(db); event(db, 'good-event', 'fix', 'ogood');
  }, store => {
    if (!first) { expect(store.getFinding('u', 'f')!.finding.status).toBe('verified_fixed'); return; }
    first = false;
    const cmp = compareReports(store, store.getRunReportUnscoped('middle')!, store.getRunReportUnscoped('fix')!);
    expect(cmp.checks.flatMap(c => c.observations).find(o => o.key === 'sign-in-password')?.change).toBe('passed_finding_open');
    store.transaction(() => reconcileCompletedRun(store, store.getRunUnscoped('zlate')!));
    expect(store.getFinding('u', 'f')!.finding.status).toBe('open');
    store.putCommitRelation('p', 'd'.repeat(40), 'b'.repeat(40), 'ahead');
    store.transaction(() => reconcileCompletedRun(store, store.getRunUnscoped('fix')!));
    expect(store.getFinding('u', 'f')!.finding.status).toBe('open');
    store.putCommitRelation('p', 'a'.repeat(40), 'b'.repeat(40), 'ahead');
    store.transaction(() => reconcileCompletedRun(store, store.getRunUnscoped('fix')!));
    expect(store.getFinding('u', 'f')!.finding.status).toBe('verified_fixed');
  });
});

it('retains a v3 resolution with missing first observation when all anchored ancestry is proven', () => legacy(db => {
  base(db); db.exec("DELETE FROM observations WHERE id = 'oproblem'");
  run(db, 'middle', 'c'.repeat(40), ['2']); sample(db, 'middle', 'later-problem', '2', 'violated');
  sample(db, 'fix', 'good', '3', 'satisfied');
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('c'.repeat(40), 'b'.repeat(40));
  finding(db); event(db, 'good-event', 'fix', 'ogood');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verified_fixed');
  expect(item.finding.resolvedRunId).toBe('fix');
  expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(0);
}));

it('retains a proven v3 resolution when every problem observation is missing', () => legacy(db => {
  base(db); db.exec("DELETE FROM observations WHERE id = 'oproblem'");
  sample(db, 'fix', 'good', '3', 'satisfied'); finding(db);
  db.prepare("INSERT INTO finding_events VALUES ('opened', 'f', 'p', 'base', NULL, 'opened', 'original', '2026')").run();
  event(db, 'good-event', 'fix', 'ogood');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verified_fixed');
  expect(item.finding.resolvedRunId).toBe('fix');
  expect(item.events.map(e => e.type)).toEqual(['opened', 'verified_fixed']);
}));

it('preserves historical v3 resolutions across a later regression with missing observations', () => legacy(db => {
  base(db); db.exec("DELETE FROM observations WHERE id = 'oproblem'");
  sample(db, 'fix', 'first-good', '3', 'satisfied');
  run(db, 'regression', 'c'.repeat(40), ['2']);
  run(db, 'later', 'd'.repeat(40), ['3']); sample(db, 'later', 'later-good', '3', 'satisfied');
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('a'.repeat(40), 'd'.repeat(40));
  db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run('c'.repeat(40), 'd'.repeat(40));
  finding(db, 'verified_fixed', 'later');
  db.prepare("UPDATE findings SET last_seen_run_id = 'regression', last_seen_commit_sha = ? WHERE id = 'f'").run('c'.repeat(40));
  db.prepare("INSERT INTO finding_events VALUES ('opened', 'f', 'p', 'base', NULL, 'opened', 'original', '2026')").run();
  event(db, 'first-event', 'fix', 'ofirst-good');
  db.prepare("INSERT INTO finding_events VALUES ('reopened', 'f', 'p', 'regression', NULL, 'reopened', 'regression', '2026')").run();
  event(db, 'later-event', 'later', 'olater-good');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verified_fixed');
  expect(item.finding.resolvedRunId).toBe('later');
  expect(item.events.map(e => e.type)).toEqual(['opened', 'verified_fixed', 'reopened', 'verified_fixed']);
}));

it.each(['unknown ancestry', 'legacy resolver', 'missing resolver observation'])('fails closed with missing problem observations and %s', scenario => legacy(db => {
  base(db, [scenario === 'legacy resolver' ? '2' : '3']);
  db.exec("DELETE FROM observations WHERE id = 'oproblem'");
  if (scenario === 'unknown ancestry') db.exec('DELETE FROM commit_relations');
  if (scenario !== 'missing resolver observation') sample(db, 'fix', 'fix-result', scenario === 'legacy resolver' ? '2' : '3', 'satisfied');
  finding(db);
  db.prepare("INSERT INTO finding_events VALUES ('opened', 'f', 'p', 'base', NULL, 'opened', 'original', '2026')").run();
  event(db, 'fix-event', 'fix', scenario === 'missing resolver observation' ? null : 'ofix-result');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verification_required');
  expect(item.finding.resolvedRunId).toBeNull();
  expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(1);
}));

it('withdraws a v3 claim if its ancestry is unknown', () => legacy(db => {
  base(db); db.exec('DELETE FROM commit_relations'); sample(db, 'fix', 'good', '3', 'satisfied'); finding(db); event(db, 'good-event', 'fix', 'ogood');
}, store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding.status).toBe('verification_required');
  expect(item.events.filter(e => e.type === 'verification_withdrawn')).toHaveLength(1);
}));

/** A database of today's schema whose history the audit of `INPUT_EVIDENCE_RULE` 2 has been through already. Opened twice: the audit changes nothing the second time. */
function audited(setup: (db: Database.Database) => void, check: (store: Store) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'input-audit-second-'));
  const path = join(dir, 'audited.sqlite');
  try {
    openStore({ path }).close();
    const db = new Database(path);
    db.pragma('foreign_keys = ON');
    db.exec(`INSERT INTO users (id, login, display_name, is_fixture, created_at) VALUES ('u', 'user', 'User', 1, '2026');
      INSERT INTO projects (id, user_id, mode, repo_id, repo_full_name, default_branch, access_state, created_at) VALUES ('p', 'u', 'fixture', 1, 'x/y', 'main', 'ok', '2026');`);
    setup(db);
    db.prepare("UPDATE audit_versions SET version = 2 WHERE name = 'input-resolution'").run();
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
    const histories = [1, 2].map(() => {
      const store = openStore({ path });
      try {
        check(store);
        return store.getFinding('u', 'f')!.events;
      } finally { store.close(); }
    });
    expect(histories[1]).toEqual(histories[0]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Fixed by version 3 on 'fix', seen again on 'again'; `middle` is recorded in between. */
function fixedAndReopened(db: Database.Database, key: string, middle: (db: Database.Database) => void = () => undefined) {
  base(db); sample(db, 'fix', 'fixed', '3', 'satisfied');
  run(db, 'again', 'c'.repeat(40), ['4']); sample(db, 'again', 'again', '4', 'violated');
  for (const [from, to] of [['a', 'c'], ['b', 'c']]) db.prepare("INSERT INTO commit_relations VALUES ('p', ?, ?, 'ahead', '2026')").run(from!.repeat(40), to!.repeat(40));
  finding(db, 'open', null);
  db.prepare("UPDATE findings SET last_seen_run_id = 'again', last_seen_commit_sha = ? WHERE id = 'f'").run('c'.repeat(40));
  const add = (id: string, runId: string, observation: string | null, type: string) => db.prepare("INSERT INTO finding_events (id, finding_id, project_id, run_id, observation_id, type, detail, created_at) VALUES (?, 'f', 'p', ?, ?, ?, 'original', '2026')").run(id, runId, observation, type);
  add('opened', 'base', 'oproblem', 'opened');
  add('old-event', 'fix', 'ofixed', 'verified_fixed');
  middle(db);
  add('reopened', 'again', 'oagain', 'reopened');
  db.prepare('UPDATE observations SET key = ?').run(key);
  db.prepare('UPDATE findings SET key = ?').run(key);
}

it('regression: withdraws a fix of a form field by version 3 that a reopening ended, also where the audit ran before', () => audited(db => fixedAndReopened(db, 'input:/notes:body'), store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.finding).toMatchObject({ status: 'open', resolvedRunId: null });
  expect(item.events.map(e => e.type)).toEqual(['opened', 'verified_fixed', 'reopened', 'verification_withdrawn']);
  expect(item.events.at(-1)).toMatchObject({ runId: 'fix', detail: expect.stringContaining('Audit withdrawal of verification event old-event:') });
  expect(dispositionOf(item, 'fix')).toMatchObject({ kind: 'not_settled' });
  const markdown = runExportMarkdown(collectRunExport(store, 'u', 'fix', '2026-12-28T00:00:00.000Z')!, { baseUrl: 'https://example.org' });
  expect(markdown).toContain('## Withdrawn verification history');
  expect(markdown).not.toMatch(/verified fixed (?:then|by this run)/i);
}));

it('keeps what version 3 showed of the sign-in password before a reopening', () => audited(db => fixedAndReopened(db, 'sign-in-password'), store => {
  const item = store.getFinding('u', 'f')!;
  expect(item.events.map(e => e.type)).toEqual(['opened', 'verified_fixed', 'reopened']);
  expect(dispositionOf(item, 'fix')).toMatchObject({ kind: 'settled_before' });
}));

it('does not withdraw a fix twice that was taken back when the findings were brought in line', () => audited(db => fixedAndReopened(db, 'input:/notes:body', inner => {
  inner.prepare("INSERT INTO finding_events (id, finding_id, project_id, run_id, observation_id, type, detail, created_at) VALUES ('taken-back', 'f', 'p', 'fix', NULL, 'verification_withdrawn', ?, '2026')").run(`${WITHDRAWS_RESOLUTION}the evidence on record does not show it.`);
}), store => {
  expect(store.getFinding('u', 'f')!.events.map(e => e.id)).toEqual(['opened', 'old-event', 'taken-back', 'reopened']);
}));
