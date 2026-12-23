import { spawn } from 'node:child_process';
import fs, { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { breakStaleLock, ownerKeyFor, systemProbe } from '../../src/core/process-lock.ts';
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

describe('worker lock', () => {
  it('lets one worker hold a jobs directory, and refuses a second while the first runs', () => {
    const dir = tempDir();
    const first = acquireWorkerLock(dir, probe(100, { 100: '5000' }));
    expect(first.held()).toBe(true);
    expect(() => acquireWorkerLock(dir, probe(200, { 100: '5000', 200: '6000' }))).toThrow(WorkerLockError);
    expect(() => acquireWorkerLock(dir, probe(200, { 100: '5000', 200: '6000' }))).toThrow(/process 100/);
    expect(first.held()).toBe(true);
    // Nothing but the lock file is left behind by the attempts.
    expect(readdirSync(dir)).toEqual(['worker.lock']);

    first.release();
    expect(readdirSync(dir)).toEqual([]);
    const second = acquireWorkerLock(dir, probe(200, { 200: '6000' }));
    expect(second.held()).toBe(true);
  });

  it('takes over the lock of a worker that crashed', () => {
    const dir = tempDir();
    acquireWorkerLock(dir, probe(100, { 100: '5000' }));
    // Process 100 is gone.
    const next = acquireWorkerLock(dir, probe(200, { 200: '6000' }));
    expect(next.held()).toBe(true);
    expect(JSON.parse(readFileSync(path.join(dir, 'worker.lock'), 'utf8')).pid).toBe(200);
    expect(readdirSync(dir)).toEqual(['worker.lock']);
  });

  it('takes over when the pid was reused by another process, after a reboot, or is our own', () => {
    const dir = tempDir();
    acquireWorkerLock(dir, probe(100, { 100: '5000' }));
    expect(acquireWorkerLock(dir, probe(200, { 100: '9999', 200: '6000' })).held()).toBe(true);

    const rebooted = tempDir();
    acquireWorkerLock(rebooted, probe(100, { 100: '5000' }, 'boot-a'));
    expect(acquireWorkerLock(rebooted, probe(300, { 100: '5000', 300: '1' }, 'boot-b')).held()).toBe(true);

    const container = tempDir();
    acquireWorkerLock(container, probe(1, { 1: '10' }, 'boot-a'));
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

  it('release leaves a lock that another worker has since taken', () => {
    const dir = tempDir();
    const first = acquireWorkerLock(dir, probe(100, { 100: '5000' }));
    const second = acquireWorkerLock(dir, probe(200, { 200: '6000' })); // 100 is considered gone
    expect(first.held()).toBe(false);
    first.release();
    expect(second.held()).toBe(true);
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
    acquireWorkerLock(dir, noProc(100, [100]));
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
    expect(readdirSync(dir).sort()).toEqual([live, unreadableNew, 'worker.lock'].sort());
  });

  it('regression: A takes over a stale lock, B moves it aside on an old reading, C locks in the gap -> A sees it no longer holds the lock', () => {
    const dir = tempDir();
    const lockPath = path.join(dir, 'worker.lock');
    // A stale lock from process 100, which is gone.
    acquireWorkerLock(dir, probe(100, { 100: '5000' }));
    const stale = JSON.parse(readFileSync(lockPath, 'utf8')) as LockRecord;

    // A finds it stale and takes over.
    const a = acquireWorkerLock(dir, probe(200, { 200: '6000' }));
    expect(a.held()).toBe(true);

    // B read the stale lock before A replaced it, and now breaks it. C creates its lock in
    // the gap between B's rename and B's attempt to put A's lock back.
    let c: ReturnType<typeof acquireWorkerLock> | null = null;
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      vi.mocked(fs.renameSync).mockRestore();
      c = acquireWorkerLock(dir, probe(400, { 200: '6000', 300: '7000', 400: '8000' }));
    });
    expect(() => breakStaleLock(lockPath, stale, 'lab worker')).toThrow(WorkerLockError);

    expect(c).not.toBeNull();
    expect(c!.held()).toBe(true);
    // A's lock is gone from disk, and A can tell: the start code stops on this.
    expect(a.held()).toBe(false);
    expect(readdirSync(dir)).toEqual(['worker.lock']);
  });
});
