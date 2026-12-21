import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { create, WriteEntry } from 'tar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobFailure } from '../../src/lab/ports.ts';
import { extractSnapshot, readSourceFiles } from '../../src/lab/snapshots.ts';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-lab-snapw-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeSnapshot(snapshotDir: string, entries: WriteEntry[]): Promise<string> {
  const tmp = path.join(snapshotDir, 'building.tgz');
  await create({ file: tmp, gzip: true, preservePaths: true }, entries);
  const bytes = readFileSync(tmp);
  const id = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(path.join(snapshotDir, `${id}.tar.gz`), bytes);
  rmSync(tmp);
  return id;
}

/** The prototype every FileHandle shares, so a test can change how writes and reads behave. */
async function fileHandlePrototype(): Promise<FileHandle> {
  const probe = await open(path.join(tempDir(), 'probe'), 'w');
  const proto = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  return proto;
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (e: unknown) => e,
  );
}

const CONTENT = 'abcdefghij'.repeat(100);

describe('extractSnapshot: short writes', () => {
  it('writes the rest of a chunk when the disk takes only part of it', async () => {
    const snapshots = tempDir();
    const id = await makeSnapshot(snapshots, [new WriteEntry({ path: 'top/a.js' }, CONTENT)]);
    const proto = await fileHandlePrototype();
    const original = proto.write as (...args: unknown[]) => Promise<{ bytesWritten: number }>;
    // Every write call takes at most 7 bytes, as a nearly full disk may do.
    vi.spyOn(proto, 'write').mockImplementation(function (this: FileHandle, buffer: unknown, offset?: unknown, length?: unknown) {
      const len = typeof length === 'number' ? length : (buffer as Uint8Array).length;
      return original.call(this, buffer, offset ?? 0, Math.min(len, 7)) as never;
    } as never);
    const dest = path.join(tempDir(), 'out');
    const summary = await extractSnapshot({ snapshotDir: snapshots, snapshotId: id, destDir: dest });
    expect(readFileSync(path.join(dest, 'a.js'), 'utf8')).toBe(CONTENT);
    expect(summary.bytes).toBe(CONTENT.length);
  });

  it('fails with no verdict when a write makes no progress', async () => {
    const snapshots = tempDir();
    const id = await makeSnapshot(snapshots, [new WriteEntry({ path: 'top/a.js' }, CONTENT)]);
    const proto = await fileHandlePrototype();
    vi.spyOn(proto, 'write').mockResolvedValue({ bytesWritten: 0, buffer: Buffer.alloc(0) } as never);
    const err = await failureOf(extractSnapshot({ snapshotDir: snapshots, snapshotId: id, destDir: path.join(tempDir(), 'out') }));
    expect(err).toBeInstanceOf(JobFailure);
    expect((err as JobFailure).code).toBe('internal');
  });

  it('fails when the file on disk is shorter than the archive says', async () => {
    const snapshots = tempDir();
    const id = await makeSnapshot(snapshots, [new WriteEntry({ path: 'top/a.js' }, CONTENT)]);
    const proto = await fileHandlePrototype();
    const original = proto.write as (...args: unknown[]) => Promise<{ bytesWritten: number }>;
    // Claims every byte but writes one fewer: the size check must catch it.
    vi.spyOn(proto, 'write').mockImplementation(async function (this: FileHandle, buffer: unknown, offset?: unknown, length?: unknown) {
      const len = typeof length === 'number' ? length : (buffer as Uint8Array).length;
      await original.call(this, buffer, offset ?? 0, len - 1);
      return { bytesWritten: len, buffer };
    } as never);
    const err = await failureOf(extractSnapshot({ snapshotDir: snapshots, snapshotId: id, destDir: path.join(tempDir(), 'out') }));
    expect(err).toBeInstanceOf(JobFailure);
    expect((err as JobFailure).code).toBe('internal');
  });
});

describe('snapshot I/O follows the job signal', () => {
  it('extractSnapshot rejects promptly when the signal aborts during a stalled read', async () => {
    const snapshots = tempDir();
    const id = await makeSnapshot(snapshots, [new WriteEntry({ path: 'top/a.js' }, CONTENT)]);
    const proto = await fileHandlePrototype();
    // A read that never returns, as on a hung network file system.
    const stalled = vi.spyOn(proto, 'read').mockImplementation(() => new Promise(() => {}) as never);
    const controller = new AbortController();
    const reason = new Error('job timed out');
    setTimeout(() => controller.abort(reason), 50);
    const started = Date.now();
    const err = await failureOf(extractSnapshot({ snapshotDir: snapshots, snapshotId: id, destDir: path.join(tempDir(), 'out'), signal: controller.signal }));
    expect(stalled).toHaveBeenCalled();
    expect(err).toBe(reason);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('extractSnapshot does not start when the signal has already aborted', async () => {
    const snapshots = tempDir();
    const id = await makeSnapshot(snapshots, [new WriteEntry({ path: 'top/a.js' }, CONTENT)]);
    const controller = new AbortController();
    controller.abort(new Error('stopping'));
    const dest = path.join(tempDir(), 'out');
    const err = await failureOf(extractSnapshot({ snapshotDir: snapshots, snapshotId: id, destDir: dest, signal: controller.signal }));
    expect((err as Error).message).toBe('stopping');
  });

  it('readSourceFiles rejects promptly when the signal aborts during a stalled read', async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'a.js'), 'x');
    const proto = await fileHandlePrototype();
    vi.spyOn(proto, 'readFile').mockImplementation(() => new Promise(() => {}) as never);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('job timed out')), 50);
    const err = await failureOf(readSourceFiles(dir, {}, controller.signal));
    expect((err as Error).message).toBe('job timed out');
  });
});
