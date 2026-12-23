import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MIGRATIONS, migrate } from '../../src/db/schema.ts';

/** The version before the migration that rebuilds the findings table, and so that migration's index. */
const BEFORE_REBUILD = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE findings_new'));

function legacy(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  for (const sql of MIGRATIONS.slice(0, BEFORE_REBUILD)) db.exec(sql);
  db.pragma(`user_version = ${BEFORE_REBUILD}`);
  return db;
}

describe('findings migration', () => {
  it('upgrades the interim version 12 without losing audit history', () => {
    const db = new Database(':memory:');
    try {
      for (const sql of MIGRATIONS.slice(0, 11)) db.exec(sql);
      db.exec(MIGRATIONS[BEFORE_REBUILD]!);
      db.exec(`INSERT INTO users VALUES ('u', NULL, 'user', 'User', 1, '2026');
        INSERT INTO projects VALUES ('p', 'u', 'fixture', 1, 'x/y', NULL, 'main', 'ok', NULL, '2026');
        INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, checks_requested, idempotency_key, snapshot_id, state, attempt, commit_relations, reconciled, created_at)
          VALUES ('r', 'p', 'u', 'fixture', 'sha', 'x', '[]', 'r', 's', 'complete', 1, '{}', 1, '2026');
        INSERT INTO findings (rowid, id, project_id, check_id, key, kind, title, severity, status, first_run_id, last_seen_run_id, last_seen_commit_sha, created_at, updated_at)
          VALUES (42, 'f', 'p', 'c', 'k', 'failed_assertion', 'title', 'high', 'verification_required', 'r', 'r', 'sha', '2026', '2026');
        INSERT INTO audit_versions VALUES ('input-resolution', 1)`);
      const findings = db.prepare('SELECT rowid, * FROM findings').all();
      db.pragma('user_version = 12');
      db.pragma('foreign_keys = ON');
      migrate(db);
      expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
      expect(db.prepare('SELECT * FROM audit_versions').all()).toEqual([{ name: 'input-resolution', version: 1 }]);
      expect(db.prepare('SELECT rowid, * FROM findings').all()).toEqual(findings);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'earlier_chats'").get()).toBeTruthy();
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'assistant_messages_without_chat'").get()).toBeTruthy();
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally { db.close(); }
  });
  it('refuses an unrecognized version 12 before applying chat migrations', () => {
    const db = new Database(':memory:');
    try {
      for (const sql of MIGRATIONS.slice(0, 11)) db.exec(sql);
      db.exec('CREATE TABLE audit_versions (name TEXT PRIMARY KEY, version INTEGER NOT NULL)');
      db.pragma('user_version = 12');
      const before = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
      expect(() => migrate(db)).toThrow(/Unsupported version 12 schema/);
      expect(db.pragma('user_version', { simple: true })).toBe(12);
      expect(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all()).toEqual(before);
    } finally { db.close(); }
  });
  it('rejects migration within an existing transaction before rebuilding', () => {
    const db = legacy();
    try {
      const before = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
      db.transaction(() => {
        expect(() => migrate(db)).toThrow(/transaction/i);
        expect(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all()).toEqual(before);
        expect(db.pragma('user_version', { simple: true })).toBe(BEFORE_REBUILD);
      })();
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally { db.close(); }
  });

  it('rejects temporary schema objects without changing either schema', () => {
    const db = legacy();
    try {
      db.exec('CREATE TEMP VIEW temp_findings AS SELECT * FROM main.findings');
      const before = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
      expect(() => migrate(db)).toThrow(/temporary schema/i);
      expect(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all()).toEqual(before);
      expect(db.prepare('SELECT * FROM temp_findings').all()).toEqual([]);
      expect(db.pragma('user_version', { simple: true })).toBe(BEFORE_REBUILD);
    } finally { db.close(); }
  });
  it('rejects custom findings columns before changing schema or data', () => {
    const db = legacy();
    try {
      db.exec("ALTER TABLE findings ADD COLUMN custom TEXT CHECK (custom <> 'bad')");
      const before = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
      expect(() => migrate(db)).toThrow(/unsupported.*findings.*schema/i);
      expect(db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all()).toEqual(before);
      expect(db.pragma('user_version', { simple: true })).toBe(BEFORE_REBUILD);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally { db.close(); }
  });

  it.each([
    ['CHECK', ', CHECK (length(title) > 0)'],
    ['foreign key', ', FOREIGN KEY (check_id) REFERENCES users (id)'],
  ])('rejects custom %s constraints without modifying the database', (_name, constraint) => {
    const db = new Database(':memory:');
    try {
      const initial = MIGRATIONS[0]!.replace('    UNIQUE (project_id, check_id, key),', `    UNIQUE (project_id, check_id, key)${constraint},`);
      db.exec(initial);
      for (const sql of MIGRATIONS.slice(1, BEFORE_REBUILD)) db.exec(sql);
      db.pragma(`user_version = ${BEFORE_REBUILD}`);
      const before = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
      expect(() => migrate(db)).toThrow(/unsupported.*findings.*schema/i);
      expect(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all()).toEqual(before);
      expect(db.pragma('user_version', { simple: true })).toBe(BEFORE_REBUILD);
    } finally { db.close(); }
  });

  it('preserves findings rowids and row contents', () => {
    const db = legacy();
    try {
      db.exec(`INSERT INTO users VALUES ('u', NULL, 'user', 'User', 1, '2026');
        INSERT INTO projects VALUES ('p', 'u', 'fixture', 1, 'x/y', NULL, 'main', 'ok', NULL, '2026');
        INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, checks_requested, idempotency_key, snapshot_id, state, attempt, commit_relations, reconciled, created_at)
          VALUES ('r', 'p', 'u', 'fixture', 'sha', 'x', '[]', 'r', 's', 'complete', 1, '{}', 1, '2026');
        INSERT INTO findings (rowid, id, project_id, check_id, key, kind, title, severity, status, first_run_id, last_seen_run_id, last_seen_commit_sha, created_at, updated_at)
          VALUES (42, 'f', 'p', 'c', 'k', 'failed_assertion', 'title', 'high', 'open', 'r', 'r', 'sha', '2026', '2026');`);
      const before = db.prepare('SELECT rowid, * FROM findings').all();
      migrate(db);
      expect(db.prepare('SELECT rowid, * FROM findings').all()).toEqual(before);
    } finally { db.close(); }
  });

  it('preserves dependent views and triggers on other tables', () => {
    const db = legacy();
    try {
      db.exec(`CREATE TABLE log (message TEXT);
        CREATE VIEW finding_view AS SELECT id, title FROM findings;
        CREATE VIEW nested_view AS SELECT * FROM finding_view;
        CREATE TRIGGER log_trigger AFTER INSERT ON log BEGIN
          SELECT count(*) FROM findings;
        END;`);
      const before = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name IN ('finding_view', 'nested_view', 'log_trigger') ORDER BY name").all();
      migrate(db);
      expect(db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name IN ('finding_view', 'nested_view', 'log_trigger') ORDER BY name").all()).toEqual(before);
      expect(db.prepare('SELECT * FROM nested_view').all()).toEqual([]);
      db.exec("INSERT INTO log VALUES ('ok')");
    } finally { db.close(); }
  });
  it('rereads the version under the write lock when another connection migrates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'migration-race-'));
    const path = join(dir, 'db.sqlite');
    const db = new Database(path);
    for (const sql of MIGRATIONS.slice(0, 11)) db.exec(sql);
    db.pragma('user_version = 11');
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const schema = pathToFileURL(join(process.cwd(), 'src/db/schema.ts')).href;
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const Database = require('better-sqlite3');
      (async () => {
        const { migrate } = await import(workerData.schema);
        const db = new Database(workerData.path);
        const pragma = db.pragma.bind(db);
        let first = true;
        db.pragma = (...args) => {
          const result = pragma(...args);
          if (args[0] === 'user_version' && first) {
            first = false;
            parentPort.postMessage('read');
            Atomics.wait(new Int32Array(workerData.signal), 0, 0, 10000);
          }
          return result;
        };
        try { migrate(db); parentPort.postMessage('success'); }
        catch (error) { parentPort.postMessage('error: ' + error.message); }
        finally { db.close(); }
      })().catch(error => parentPort.postMessage('error: ' + error.message));
    `, { eval: true, workerData: { path, schema, signal: signal.buffer } });
    try {
      const result = await new Promise<string>((resolve, reject) => {
        worker.on('error', reject);
        worker.on('message', message => {
          if (message === 'read') {
            try { migrate(db); } catch (error) { reject(error); }
            finally { Atomics.store(signal, 0, 1); Atomics.notify(signal, 0); }
          } else resolve(message);
        });
      });
      expect(result).toBe('success');
      expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    } finally {
      Atomics.store(signal, 0, 1); Atomics.notify(signal, 0);
      await worker.terminate();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back the rebuild and retains schema objects if foreign keys are invalid', () => {
    const db = legacy();
    try {
      db.exec('CREATE INDEX custom_findings ON findings (title)');
      db.pragma('foreign_keys = OFF');
      db.exec("INSERT INTO sessions VALUES ('token', 'missing', 'csrf', 'now', 'later')");
      db.pragma('foreign_keys = ON');
      expect(() => migrate(db)).toThrow('Foreign key check failed');
      expect(db.pragma('user_version', { simple: true })).toBe(BEFORE_REBUILD);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'custom_findings'").get()).toEqual({ name: 'custom_findings' });
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'audit_versions'").get()).toBeUndefined();
    } finally { db.close(); }
  });

  it('does not create a standard index that was removed or repurposed', () => {
    const db = legacy();
    try {
      db.exec('DROP INDEX findings_project_status; CREATE INDEX findings_project_status ON users (login)');
      migrate(db);
      expect(db.prepare("SELECT tbl_name FROM sqlite_schema WHERE name = 'findings_project_status'").get()).toEqual({ tbl_name: 'users' });
    } finally { db.close(); }
  });

  it('retains custom indexes and triggers with quoted names and definitions', () => {
    const db = legacy();
    try {
      db.exec(`CREATE TABLE log (message TEXT);
        CREATE INDEX "weird; index" ON findings (lower(title)) WHERE status = 'open';
        CREATE TRIGGER "weird; trigger" AFTER UPDATE ON findings BEGIN
          INSERT INTO log VALUES ('a; value');
        END;`);
      const before = db.prepare("SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'findings' AND sql IS NOT NULL AND type IN ('index', 'trigger') ORDER BY name").all();
      migrate(db);
      const after = db.prepare("SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'findings' AND sql IS NOT NULL AND type IN ('index', 'trigger') ORDER BY name").all();
      expect(after).toEqual(before);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally { db.close(); }
  });
});
