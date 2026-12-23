import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SCHEMA_VERSION, openStore } from '../../src/db/index.ts';
import { oldDatabase } from './old-database.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function databaseFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bug-finder-agent-runs-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'app.db');
}

describe('the runs recorded in the database', () => {
  it('say which process recorded them', () => {
    const path = databaseFile();
    const first = openStore({ path, owner: 'the first' });
    const second = openStore({ path, owner: 'the second' });
    const nameless = openStore({ path });
    first.setAgentRunId(first.beginAgentRun('bf-a'), 'run_a');
    second.beginAgentRun('bf-b');
    nameless.beginAgentRun('bf-c');
    expect(first.listAgentRuns().map((run) => [run.agentName, run.runId, run.owner])).toEqual([['bf-a', 'run_a', 'the first'], ['bf-b', null, 'the second'], ['bf-c', null, null]]);
    for (const store of [first, second, nameless]) store.close();
  });

  it('are kept by an upgrade, as those of a process that is not named', () => {
    const path = databaseFile();
    const old = oldDatabase(path, 13);
    old.prepare("INSERT INTO agent_runs (id, agent_name, run_id, started_at) VALUES ('1', 'bf-a', 'run_a', '2026-12-20T10:00:00.000Z')").run();
    old.close();
    const store = openStore({ path, owner: 'this one' });
    expect(store.listAgentRuns()).toEqual([{ id: '1', agentName: 'bf-a', runId: 'run_a', startedAt: '2026-12-20T10:00:00.000Z', owner: null }]);
    store.close();
    const check = new Database(path, { readonly: true });
    expect(check.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    check.close();
  });
});

describe('whether the database has no other user', () => {
  const usable = (path: string, store: ReturnType<typeof openStore>) => {
    store.endAgentRun(store.beginAgentRun('bf-a'));
    const check = new Database(path, { readonly: true });
    expect(check.pragma('journal_mode', { simple: true })).toBe('wal');
    check.close();
  };

  it('is false while another connection is open, however idle, and true once it is closed', () => {
    const path = databaseFile();
    const store = openStore({ path });
    expect(store.soleUser()).toBe(true);
    usable(path, store);
    const other = openStore({ path });
    const asked = performance.now();
    expect(store.soleUser()).toBe(false);
    expect(performance.now() - asked).toBeLessThan(1000); // it does not wait for the other one
    usable(path, store);
    usable(path, other);
    other.close();
    expect(store.soleUser()).toBe(true);
    usable(path, store);
    store.close();
  });

  it('is false while another process has it open, and true once that was killed', async () => {
    const path = databaseFile();
    const store = openStore({ path });
    const script = `const db = new (require(${JSON.stringify(createRequire(import.meta.url).resolve('better-sqlite3'))}))(${JSON.stringify(path)}); db.pragma('journal_mode = WAL'); db.prepare('SELECT count(*) FROM agent_runs').get(); console.log('open'); setInterval(() => {}, 1000);`;
    const other = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    cleanups.push(() => other.kill('SIGKILL'));
    await new Promise((resolve) => other.stdout.once('data', resolve));
    expect(store.soleUser()).toBe(false);
    const gone = new Promise((resolve) => other.once('exit', resolve));
    other.kill('SIGKILL');
    await gone;
    expect(store.soleUser()).toBe(true);
    usable(path, store);
    store.close();
  });

  it('regression: does not wait for somebody who begins to read just then, and does not leave the database changed', async () => {
    const path = databaseFile();
    const store = openStore({ path });
    store.beginAgentRun('bf-a');
    const reader = new Database(path, { readonly: true });
    const pragma = Database.prototype.pragma;
    vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (this: Database.Database, ...args) {
      const answer = pragma.apply(this, args);
      if (args[0] !== 'journal_mode = DELETE') return answer;
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM agent_runs').get();
      return answer;
    });
    const asked = performance.now();
    expect(store.soleUser()).toBe(true); // nobody had it open in the moment before
    vi.restoreAllMocks();
    expect(performance.now() - asked).toBeLessThan(1000);
    expect(store.soleUser()).toBe(false);

    reader.exec('COMMIT');
    reader.close();
    await vi.waitFor(() => usable(path, store), { timeout: 4000, interval: 50 });
    store.close();
  });

  it('is true for one that is only in memory', () => {
    const store = openStore({ path: ':memory:' });
    expect(store.soleUser()).toBe(true);
    store.close();
  });
});
