import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireWorkerLock, ownerKeyFor, systemProbe, WorkerLockError } from '../../src/lab/worker-lock.ts';
import type { LockProbe } from '../../src/lab/worker-lock.ts';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-lab-lock-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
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

  it('refuses, rather than guess, when the lock file cannot be read', () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'worker.lock'), 'not json');
    expect(() => acquireWorkerLock(dir, probe(200, { 200: '6000' }))).toThrow(/cannot be read/);
    expect(readFileSync(path.join(dir, 'worker.lock'), 'utf8')).toBe('not json');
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
});
