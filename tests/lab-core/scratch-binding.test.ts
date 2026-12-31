import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { adoptScratchBinding, verifyScratchBinding, SCRATCH_BINDING_FILE } from '../../src/lab/scratch-binding.ts';
import { loadWorkerConfig } from '../../src/config.ts';
import { startWorker } from '../../src/lab/worker-startup.ts';
import { stateDocker } from '../lab-checks/docker-fakes.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-binding-')); roots.push(root);
  const jobs = path.join(root, 'jobs'); const work = path.join(root, 'work');
  fs.mkdirSync(jobs); fs.mkdirSync(work);
  return { root, jobs, work };
}
it('requires a separate explicit adoption even for an empty jobs directory', () => {
  const { jobs, work } = fixture();
  expect(() => verifyScratchBinding(jobs, work)).toThrow(/adopt/i);
  adoptScratchBinding(jobs, work);
  expect(() => verifyScratchBinding(jobs, work)).not.toThrow();
});

it('rejects a changed workdir at startup before Docker or job store touches records', async () => {
  const { root, jobs, work } = fixture();
  adoptScratchBinding(jobs, work);
  const other = path.join(root, 'other'); fs.mkdirSync(other);
  const leftover = path.join(jobs, '.job_abcdefgh12.ab12.tmp'); fs.writeFileSync(leftover, 'preserve');
  const docker = stateDocker();
  const config = { ...loadWorkerConfig({ LAB_SHARED_SECRET: 'x'.repeat(40), DATA_DIR: root }), jobsDir: jobs, workDir: other, host: '127.0.0.1', port: 0 };
  await expect(startWorker({ config, logger: { info() {}, warn() {}, error() {} }, sourceReviewer: null, trafficWriters: [], run: docker.run })).rejects.toThrow(/mismatch/i);
  expect(docker.calls).toEqual([]);
  expect(fs.readFileSync(leftover, 'utf8')).toBe('preserve');
});

it('requires durable synchronization on verification even after interrupted adoption', () => {
  const { jobs, work } = fixture(); adoptScratchBinding(jobs, work);
  const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw new Error('sync failed'); });
  try { expect(() => verifyScratchBinding(jobs, work)).toThrow(/scratch binding/i); } finally { sync.mockRestore(); }
});

it('rejects replacement at the same path and a removed binding', () => {
  const { root, jobs, work } = fixture(); adoptScratchBinding(jobs, work);
  fs.renameSync(work, path.join(root, 'original')); fs.mkdirSync(work);
  expect(() => verifyScratchBinding(jobs, work)).toThrow(/mismatch/);
  fs.rmSync(path.join(jobs, SCRATCH_BINDING_FILE));
  expect(() => verifyScratchBinding(jobs, work)).toThrow(/adopt/);
});

it('rejects invalid, non-private and symlink binding records without overwriting', () => {
  const { root, jobs, work } = fixture(); adoptScratchBinding(jobs, work);
  const file = path.join(jobs, SCRATCH_BINDING_FILE);
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, 'invalid');
  expect(() => verifyScratchBinding(jobs, work)).toThrow();
  expect(() => adoptScratchBinding(jobs, work)).toThrow();
  fs.writeFileSync(file, original); fs.chmodSync(file, 0o644);
  expect(() => verifyScratchBinding(jobs, work)).toThrow(/private/);
  fs.rmSync(file); const target = path.join(root, 'target'); fs.writeFileSync(target, original, { mode: 0o600 }); fs.symlinkSync(target, file);
  expect(() => verifyScratchBinding(jobs, work)).toThrow();
  expect(() => adoptScratchBinding(jobs, work)).toThrow();
});

it('accepts canonical aliases but denies absent or relative work directories', () => {
  const { root, jobs, work } = fixture(); const alias = path.join(root, 'alias'); fs.symlinkSync(work, alias);
  adoptScratchBinding(jobs, alias);
  expect(() => verifyScratchBinding(jobs, work)).not.toThrow();
  expect(() => verifyScratchBinding(jobs, 'relative')).toThrow(/absolute/);
  fs.renameSync(work, path.join(root, 'gone'));
  expect(() => verifyScratchBinding(jobs, work)).toThrow();
});

it('rejects scratch directories that cannot be accessed', () => {
  const { jobs, work } = fixture(); adoptScratchBinding(jobs, work);
  const access = vi.spyOn(fs, 'accessSync').mockImplementation(() => { throw new Error('access denied'); });
  try { expect(() => verifyScratchBinding(jobs, work)).toThrow(/scratch binding/i); } finally { access.mockRestore(); }
});

it('starts only after explicit adoption and stops on missing binding without Docker', async () => {
  const { root, jobs, work } = fixture();
  const docker = stateDocker();
  const config = { ...loadWorkerConfig({ LAB_SHARED_SECRET: 'x'.repeat(40), DATA_DIR: root }), jobsDir: jobs, workDir: work, host: '127.0.0.1', port: 0 };
  const options = { config, logger: { info() {}, warn() {}, error() {} }, sourceReviewer: null, trafficWriters: [], run: docker.run };
  await expect(startWorker(options)).rejects.toThrow(/adopt/);
  expect(docker.calls).toEqual([]);
  adoptScratchBinding(jobs, work);
  const worker = await startWorker(options);
  try { expect(worker.engine.health().ok).toBe(true); } finally { await worker.stop(); }
  fs.unlinkSync(path.join(jobs, SCRATCH_BINDING_FILE));
  docker.calls.length = 0;
  await expect(startWorker(options)).rejects.toThrow(/adopt/);
  expect(docker.calls).toEqual([]);
});

it('exposes an offline adoption command which refuses a second adoption', () => {
  const { jobs, work } = fixture();
  const cli = path.resolve('src/lab/scratch-binding.ts');
  const run = () => spawnSync(process.execPath, [cli, 'adopt', jobs, work], { encoding: 'utf8' });
  expect(run().status).toBe(0);
  expect(() => verifyScratchBinding(jobs, work)).not.toThrow();
  expect(run().status).not.toBe(0);
});

it('rejects FIFO binding promptly without a writer', () => {
  const { jobs, work } = fixture();
  expect(spawnSync('mkfifo', [path.join(jobs, SCRATCH_BINDING_FILE)]).status).toBe(0);
  const cli = path.resolve('src/lab/scratch-binding.ts');
  const check = `import { verifyScratchBinding } from ${JSON.stringify(new URL(`file://${cli}`).href)}; try { verifyScratchBinding(process.argv[1], process.argv[2]); process.exit(2); } catch { process.exit(0); }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', check, jobs, work], { timeout: 2000 });
  expect(result.status).toBe(0);
});

it('bounds reads even when the file grows immediately after fstat', () => {
  const { jobs, work } = fixture(); adoptScratchBinding(jobs, work);
  const file = path.join(jobs, SCRATCH_BINDING_FILE);
  const fstat = fs.fstatSync.bind(fs); let grown = false;
  const spy = vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
    const stat = fstat(fd);
    if (!grown && stat.isFile() && stat.size > 0) { grown = true; fs.appendFileSync(file, 'x'.repeat(100_000)); }
    return stat;
  }) as typeof fs.fstatSync);
  const readAll = vi.spyOn(fs, 'readFileSync');
  try {
    expect(() => verifyScratchBinding(jobs, work)).toThrow();
    expect(grown).toBe(true);
    expect(readAll).not.toHaveBeenCalledWith(expect.any(Number), 'utf8');
  } finally { spy.mockRestore(); readAll.mockRestore(); }
});

it('sanitizes corrupt records and filesystem errors without cause leaks', () => {
  const { jobs, work } = fixture(); adoptScratchBinding(jobs, work);
  const secret = 'SENSITIVE-RECORD-CONTENT';
  fs.writeFileSync(path.join(jobs, SCRATCH_BINDING_FILE), `{"secret":"${secret}`);
  try { verifyScratchBinding(jobs, work); throw new Error('expected failure'); }
  catch (error) {
    expect(String(error)).not.toContain(secret);
    expect(String(error)).not.toContain(jobs);
    expect((error as Error).cause).toBeUndefined();
  }
  fs.unlinkSync(path.join(jobs, SCRATCH_BINDING_FILE));
  try { verifyScratchBinding(jobs, work); throw new Error('expected failure'); }
  catch (error) { expect(String(error)).not.toContain(jobs); expect((error as Error).cause).toBeUndefined(); }
});

it('runs adoption when invoked through a symlink entrypoint', () => {
  const { root, jobs, work } = fixture(); const link = path.join(root, 'adopt.ts');
  fs.symlinkSync(path.resolve('src/lab/scratch-binding.ts'), link);
  const result = spawnSync(process.execPath, [link, 'adopt', jobs, work], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(() => verifyScratchBinding(jobs, work)).not.toThrow();
});

it.each(['unusable', 'busy'] as const)('refuses startup and adoption before mutation when the kernel guard is %s', async (failure) => {
  const { root, jobs, work } = fixture();
  adoptScratchBinding(jobs, work);
  const other = path.join(root, 'other-jobs'); fs.mkdirSync(other);
  const docker = stateDocker();
  const config = { ...loadWorkerConfig({ LAB_SHARED_SECRET: 'x'.repeat(40), DATA_DIR: root }), jobsDir: jobs, workDir: work, host: '127.0.0.1', port: 0 };
  const stale = JSON.stringify({ pid: 99999999, token: 'a'.repeat(32), bootId: null, procStart: null, startedAt: '' });
  for (const dir of [jobs, other]) {
    fs.writeFileSync(path.join(dir, 'worker.lock'), stale);
    fs.writeFileSync(path.join(dir, `worker.lock.${'b'.repeat(32)}.tmp`), 'sentinel');
    fs.utimesSync(path.join(dir, `worker.lock.${'b'.repeat(32)}.tmp`), new Date(0), new Date(0));
  }
  const exec = vi.spyOn(Database.prototype, 'exec').mockImplementation(() => {
    if (failure === 'busy') throw new Database.SqliteError('locked', 'SQLITE_BUSY');
    throw new Error('unavailable');
  });
  try {
    expect(() => adoptScratchBinding(other, work)).toThrow(/exclusive worker guard/i);
    expect(fs.existsSync(path.join(other, SCRATCH_BINDING_FILE))).toBe(false);
    await expect(startWorker({ config, logger: { info() {}, warn() {}, error() {} }, sourceReviewer: null, trafficWriters: [], run: docker.run })).rejects.toThrow(failure === 'busy' ? /locked/i : /exclusive worker guard/i);
    expect(docker.calls).toEqual([]);
    for (const dir of [jobs, other]) {
      expect(fs.readFileSync(path.join(dir, 'worker.lock'), 'utf8')).toBe(stale);
      expect(fs.readFileSync(path.join(dir, `worker.lock.${'b'.repeat(32)}.tmp`), 'utf8')).toBe('sentinel');
    }
  } finally { exec.mockRestore(); }
});

it('marks the running executor unready when its scratch directory is replaced', async () => {
  const { root, jobs, work } = fixture(); adoptScratchBinding(jobs, work);
  const docker = stateDocker();
  const config = { ...loadWorkerConfig({ LAB_SHARED_SECRET: 'x'.repeat(40), DATA_DIR: root }), jobsDir: jobs, workDir: work, host: '127.0.0.1', port: 0 };
  const worker = await startWorker({ config, logger: { info() {}, warn() {}, error() {} }, sourceReviewer: null, trafficWriters: [], run: docker.run });
  try {
    expect(worker.executor.readiness().ok).toBe(true);
    fs.renameSync(work, path.join(root, 'old-work')); fs.mkdirSync(work);
    expect(worker.executor.readiness().ok).toBe(false);
    const before = docker.calls.length;
    await worker.executor.recoverLeftovers();
    expect(docker.calls.length).toBe(before);
  } finally { await worker.stop(); }
});
