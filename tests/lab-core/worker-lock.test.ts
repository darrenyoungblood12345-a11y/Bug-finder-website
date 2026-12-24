import { spawn, spawnSync } from 'node:child_process';
import fs, { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { breakStaleLock, holderGone, ownerKeyFor, systemProbe } from '../../src/core/process-lock.ts';
import type { LockProbe, LockRecord } from '../../src/core/process-lock.ts';
import { acquireWorkerLock, WorkerLockError } from '../../src/lab/worker-lock.ts';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-lab-lock-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A machine where the given pids are running, with the given start times. */
function probe(pid: number, running: Record<number, string>, bootId = 'boot-a'): LockProbe {
  return {
    pid,
    bootId: () => bootId,
    procStart: (p) => running[p] ?? null,
    pidExists: (p) => p in running,
  };
}

/** What a process that was killed leaves: the lock file with its name, and a guard nobody holds. */
function leftBy(dir: string, pid: number, procStart: string | null = '5000', bootId: string | null = 'boot-a'): LockRecord {
  const record = { pid, token: String(pid).padStart(32, '0'), bootId, procStart, startedAt: '' };
  writeFileSync(path.join(dir, 'worker.lock'), JSON.stringify(record));
  return record;
}

const FILES = ['worker.lock', 'worker.lock.guard'];

describe('worker lock', () => {
  it('lets one worker hold a jobs directory, and refuses a second while the first runs', () => {
    const dir = tempDir();
    const first = acquireWorkerLock(dir, probe(100, { 100: '5000' }));
    expect(first.held()).toBe(true);
    expect(() => acquireWorkerLock(dir, probe(200, { 100: '5000', 200: '6000' }))).toThrow(WorkerLockError);
    expect(() => acquireWorkerLock(dir, probe(200, { 100: '5000', 200: '6000' }))).toThrow(/process 100/);
    expect(first.held()).toBe(true);
    // Nothing but the lock's two files is left behind by the attempts.
    expect(readdirSync(dir)).toEqual(FILES);

    first.release();
    expect(first.held()).toBe(false);
    expect(readdirSync(dir)).toEqual(['worker.lock.guard']);
    const second = acquireWorkerLock(dir, probe(200, { 200: '6000' }));
    expect(second.held()).toBe(true);
  });

  it('takes over the lock of a worker that crashed', () => {
    const dir = tempDir();
    leftBy(dir, 100);
    const next = acquireWorkerLock(dir, probe(200, { 200: '6000' }));
    expect(next.held()).toBe(true);
    expect(JSON.parse(readFileSync(path.join(dir, 'worker.lock'), 'utf8')).pid).toBe(200);
    expect(readdirSync(dir)).toEqual(FILES);
  });

  it('takes over when the pid was reused by another process, after a reboot, or is our own', () => {
    const dir = tempDir();
    leftBy(dir, 100);
    expect(acquireWorkerLock(dir, probe(200, { 100: '9999', 200: '6000' })).held()).toBe(true);

    const rebooted = tempDir();
    leftBy(rebooted, 100);
    expect(acquireWorkerLock(rebooted, probe(300, { 100: '5000', 300: '1' }, 'boot-b')).held()).toBe(true);

    const container = tempDir();
    leftBy(container, 1, '10');
    expect(acquireWorkerLock(container, probe(1, { 1: '10' }, 'boot-a')).held()).toBe(true);
  });

  it('regression: writes the lock to the disk before it gets its name, so that a power cut leaves no empty one', () => {
    const dir = tempDir();
    const steps: string[] = [];
    const fsync = fs.fsyncSync;
    const link = fs.linkSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((handle) => {
      steps.push(`flushed ${fs.fstatSync(handle).size > 0 ? 'with' : 'without'} its content`);
      fsync(handle);
    });
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      steps.push(`named ${path.basename(String(to))}`);
      link(from, to);
    });
    acquireWorkerLock(dir, probe(100, { 100: '5000' }));
    expect(steps).toEqual(['flushed with its content', 'named worker.lock']);
  });

  it('refuses, rather than guess, when the lock file cannot be read', () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'worker.lock'), 'not json');
    expect(() => acquireWorkerLock(dir, probe(200, { 200: '6000' }))).toThrow(/cannot be read/);
    expect(readFileSync(path.join(dir, 'worker.lock'), 'utf8')).toBe('not json');
  });

  it('regression: says that a lock it may not even open cannot be read, and not that others keep starting', () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, 'worker.lock')); // cannot be read, also by root; in practice it is another account's file
    expect(() => acquireWorkerLock(dir, probe(100, { 100: 'a' }))).toThrow(/exists but cannot be read/);
  });

  it.skipIf(process.platform !== 'linux')('regression: takes over from a killed process that its parent has not collected yet', async () => {
    const dir = tempDir();
    // `sleep` takes the place of the shell and never asks after the shell's child.
    const parent = spawn('sh', ['-c', 'sleep 0.01 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const pid = Number(await new Promise((resolve) => parent.stdout.once('data', (data) => resolve(String(data)))));
      await vi.waitFor(() => expect(readFileSync(`/proc/${pid}/stat`, 'utf8')).toContain(') Z '));
      const left = { pid, token: 'a'.repeat(32), bootId: systemProbe.bootId(), procStart: systemProbe.procStart(pid), startedAt: '' };
      fs.writeFileSync(path.join(dir, 'worker.lock'), JSON.stringify(left));
      const lock = acquireWorkerLock(dir, systemProbe);
      expect(lock.held()).toBe(true);
      lock.release();
    } finally {
      parent.kill();
    }
  });

  it('gives up a lock that names another process since, and leaves that one\'s file', () => {
    const dir = tempDir();
    const first = acquireWorkerLock(dir, probe(100, { 100: '5000' }));
    // A worker of a version that knows the lock file only, started after somebody deleted that file.
    const other = leftBy(dir, 200, '6000');
    expect(first.held()).toBe(false);
    first.release();
    expect(JSON.parse(readFileSync(path.join(dir, 'worker.lock'), 'utf8'))).toEqual(other);
  });

  it('keeps a lock whose file was deleted under it', () => {
    const dir = tempDir();
    const first = acquireWorkerLock(dir, probe(100, { 100: '5000' }));
    rmSync(path.join(dir, 'worker.lock'));
    expect(first.held()).toBe(true);
    expect(() => acquireWorkerLock(dir, probe(200, { 100: '5000', 200: '6000' }))).toThrow(/is starting or running: it keeps .*worker\.lock\.guard locked/);
    expect(first.held()).toBe(true);
  });

  it('works with the real process probe, and derives the same owner key for the same directory', () => {
    const dir = tempDir();
    const lock = acquireWorkerLock(dir, systemProbe);
    expect(() => acquireWorkerLock(dir, { ...systemProbe, pid: process.pid + 1_000_000 })).toThrow(WorkerLockError);
    expect(lock.ownerKey).toBe(ownerKeyFor(dir));
    expect(lock.ownerKey).toMatch(/^[0-9a-f]{16}$/);
    expect(ownerKeyFor(tempDir())).not.toBe(lock.ownerKey);
    lock.release();
  });

  it('regression: without /proc, a reused pid is refused with a message saying the lock file can be deleted', () => {
    const dir = tempDir();
    // No process start times (macOS): only whether the pid exists can be told.
    const noProc = (pid: number, running: number[]): LockProbe => ({ pid, bootId: () => null, procStart: () => null, pidExists: (p) => running.includes(p) });
    leftBy(dir, 100, null, null);
    const lockPath = path.join(dir, 'worker.lock');
    // Process 100 is gone, but another program now has that number.
    const err = (() => {
      try {
        acquireWorkerLock(dir, noProc(200, [100, 200]));
      } catch (e) {
        return e as Error;
      }
      throw new Error('expected a refusal');
    })();
    expect(err).toBeInstanceOf(WorkerLockError);
    expect(err.message).toContain('process 100');
    expect(err.message).toContain(`If no lab worker is running on this jobs directory`);
    expect(err.message).toContain(`delete ${lockPath}`);
  });

  it('regression: removes a temp file a killed start left behind, but not one a live starter may be writing', () => {
    const dir = tempDir();
    const record = (pid: number, token: string) => `${JSON.stringify({ pid, token, bootId: 'boot-a', procStart: '1', startedAt: '' })}\n`;
    const dead = `worker.lock.${'a'.repeat(32)}.tmp`;
    const live = `worker.lock.${'b'.repeat(32)}.tmp`;
    const unreadableOld = `worker.lock.${'c'.repeat(32)}.tmp`;
    const unreadableNew = `worker.lock.${'d'.repeat(32)}.tmp`;
    writeFileSync(path.join(dir, dead), record(300, 'a'.repeat(32)));
    writeFileSync(path.join(dir, live), record(400, 'b'.repeat(32)));
    writeFileSync(path.join(dir, unreadableOld), '');
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(path.join(dir, unreadableOld), old, old);
    writeFileSync(path.join(dir, unreadableNew), '');

    const lock = acquireWorkerLock(dir, probe(200, { 200: '6000', 400: '1' }));
    expect(lock.held()).toBe(true);
    expect(readdirSync(dir).sort()).toEqual([live, unreadableNew, ...FILES].sort());
  });

  it('regression: of several that find the same stale lock, one takes it over and the rest are refused, whatever the order', () => {
    const dir = tempDir();
    const running = { 200: '6000', 300: '7000', 400: '8000' };
    leftBy(dir, 100);
    const others: Array<ReturnType<typeof acquireWorkerLock> | Error> = [];
    const tryToStart = (pid: number) => {
      try {
        others.push(acquireWorkerLock(dir, probe(pid, running)));
      } catch (error) {
        others.push(error as Error);
      }
    };
    // B has read the stale lock and moves it aside. Just before that A starts, and just after it C.
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      vi.mocked(fs.renameSync).mockRestore();
      tryToStart(200);
      rename(from, to);
      tryToStart(400);
    });
    tryToStart(300);

    const locks = others.flatMap((one) => (one instanceof Error ? [] : [one]));
    expect(locks.map((lock) => lock.held())).toEqual([true]);
    for (const refused of others.filter((one) => one instanceof Error)) expect(refused).toBeInstanceOf(WorkerLockError);
    expect(others).toHaveLength(3);
    expect(readdirSync(dir)).toEqual(FILES);
  }, 20_000);

  it('regression: holds among real processes that start at once, and is free again when its holder is killed', { timeout: 60_000 }, async () => {
    const dir = tempDir();
    leftBy(dir, 2 ** 22 + 1, null, null); // more than any process id there is
    const program = `
      import { acquireWorkerLock } from ${JSON.stringify(path.resolve(import.meta.dirname, '../../src/lab/worker-lock.ts'))};
      process.stdout.write('ready ');
      process.stdin.once('data', () => {
        try { const lock = acquireWorkerLock(${JSON.stringify(dir)}); process.stdout.write('held'); setInterval(() => lock.held(), 1000); }
        catch (error) { process.stdout.write('refused: ' + error.name); process.exit(0); }
      });`;
    const start = () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', program], { stdio: ['pipe', 'pipe', 'ignore'] });
      const seen = { child, said: '' };
      child.stdout.on('data', (data) => (seen.said += String(data)));
      return seen;
    };
    const starters = Array.from({ length: 6 }, start);
    try {
      await vi.waitFor(() => expect(starters.every((one) => one.said === 'ready ')).toBe(true), { timeout: 30_000 });
      for (const { child } of starters) child.stdin.write('go');
      await vi.waitFor(() => expect(starters.every((one) => /held|refused/.test(one.said))).toBe(true), { timeout: 20_000 });
      expect(starters.map((one) => one.said.slice(6)).sort()).toEqual(['held', ...Array(5).fill('refused: ProcessLockError')]);

      const holder = starters.find((one) => one.said.endsWith('held'))!;
      const ended = new Promise((resolve) => holder.child.once('exit', resolve));
      holder.child.kill('SIGKILL');
      await ended;
      expect(acquireWorkerLock(dir).held()).toBe(true);
    } finally {
      for (const { child } of starters) child.kill('SIGKILL');
    }
  });

  it('is respected by, and respects, a version that knows the lock file only', () => {
    const dir = tempDir();
    leftBy(dir, 100);
    expect(() => acquireWorkerLock(dir, probe(200, { 100: '5000', 200: '6000' }))).toThrow(/process 100/);
    // The refused start keeps nothing: the next one, with that worker gone, is not held up.
    const next = acquireWorkerLock(dir, probe(300, { 300: '7000' }));
    // Such a version finds a complete lock file that names a process that runs.
    expect(JSON.parse(readFileSync(path.join(dir, 'worker.lock'), 'utf8'))).toMatchObject({ pid: 300, procStart: '7000', bootId: 'boot-a', token: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(next.warning).toBeNull();
  });

  it('a version that knows the lock file only and takes it over in the same moment is noticed', () => {
    const dir = tempDir();
    const lockPath = path.join(dir, 'worker.lock');
    const stale = leftBy(dir, 100);
    const a = acquireWorkerLock(dir, probe(200, { 200: '6000' }));

    // Such a B read the stale file before A replaced it, and now moves A's aside. C, another one, makes
    // its own in the gap between that and B's attempt to put A's back.
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      vi.mocked(fs.renameSync).mockRestore();
      leftBy(dir, 400, '8000');
    });
    expect(() => breakStaleLock(lockPath, stale, 'lab worker')).toThrow(WorkerLockError);

    // A can tell: the start code stops on this.
    expect(a.held()).toBe(false);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(400);
  });

  it('works by the lock file alone, and says so, where files cannot be locked', () => {
    const dir = tempDir();
    const noLocks = (code: string) =>
      vi.spyOn(Database.prototype, 'exec').mockImplementation(() => {
        throw new Database.SqliteError('no locks here', code);
      });
    // Some file systems refuse to lock, some call every file locked.
    for (const code of ['SQLITE_IOERR_LOCK', 'SQLITE_BUSY']) {
      noLocks(code);
      const first = acquireWorkerLock(dir, probe(100, { 100: '5000' }));
      expect(first.warning).toMatch(/cannot be locked .*Never start a second lab worker/);
      expect(first.held()).toBe(true);
      expect(() => acquireWorkerLock(dir, probe(200, { 100: '5000', 200: '6000' }))).toThrow(/process 100/);
      rmSync(path.join(dir, 'worker.lock'));
      expect(first.held()).toBe(false);
      vi.restoreAllMocks();
    }
    expect(readdirSync(dir)).toEqual(['worker.lock.guard']);
  });

  it('refuses with what to do when the guard is not a file it can lock', () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'worker.lock.guard'), 'somebody wrote this');
    expect(() => acquireWorkerLock(dir, probe(100, { 100: '5000' }))).toThrow(/worker\.lock\.guard cannot be locked.*delete it and start again/);
    expect(readdirSync(dir)).toEqual(['worker.lock.guard']);
  });

  it.skipIf(process.platform === 'win32')('regression: does not take a guard it may only read for one it has', () => {
    const dir = tempDir();
    const guard = path.join(dir, 'worker.lock.guard');
    writeFileSync(guard, '', { mode: 0o400 });
    const program = `
      import { acquireWorkerLock } from ${JSON.stringify(path.resolve(import.meta.dirname, '../../src/lab/worker-lock.ts'))};
      try { console.log('held', acquireWorkerLock(${JSON.stringify(dir)}).held()); } catch (error) { console.log(error.name, error.message); }`;
    // Root may write to it all the same, so there it takes a process of another account.
    const account = process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {};
    if (account.uid !== undefined) for (const file of [dir, guard]) fs.chownSync(file, account.uid, account.gid);
    const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', program], { ...account, encoding: 'utf8' });
    expect(stdout, stderr).toMatch(/^ProcessLockError .*worker\.lock\.guard cannot be locked.*delete it and start again/);
    expect(readdirSync(dir)).toEqual(['worker.lock.guard']);
  });

  it('regression: starts as a root that may not give files away', () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(fs, 'chownSync').mockImplementation(() => {
      throw Object.assign(new Error('EPERM: operation not permitted, chown'), { code: 'EPERM' });
    });
    expect(acquireWorkerLock(tempDir(), probe(100, { 100: '5000' })).held()).toBe(true);
  });

  it('knows from its identity whether a holder is gone, and does not guess', () => {
    const { identity } = acquireWorkerLock(tempDir(), probe(100, { 100: '5000' }));
    expect(holderGone(identity, probe(200, { 100: '5000' }))).toBe(false);
    expect(holderGone(identity, probe(200, {}))).toBe(true);
    expect(holderGone(identity, probe(200, { 100: '9999' }))).toBe(true);
    expect(holderGone('not an identity', probe(200, {}))).toBe(false);
  });
});
