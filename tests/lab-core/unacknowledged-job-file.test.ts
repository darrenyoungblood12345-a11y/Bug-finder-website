import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLabEngine } from '../../src/lab/engine.ts';
import { UncertainWriteError, createFileJobStore } from '../../src/lab/job-store.ts';
import type { StoredJob } from '../../src/lab/job-store.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import { fixedClock } from '../../src/core/clock.ts';
import { fakeExecutor, makeRequest, quietLogger, tempDir } from './helpers.ts';

const engines: LabEngine[] = [];
afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
  vi.restoreAllMocks();
});

function storedJob(overrides: Partial<StoredJob> = {}): StoredJob {
  const request = makeRequest();
  return {
    job_id: 'job_unacked0001',
    seq: 0,
    request,
    state: 'queued',
    attempt: 1,
    progress: { phase: 'queued', checks_done: 0, checks_total: request.checks.length },
    results: null,
    failure: null,
    accepted_at: '2026-12-19T12:00:00.000Z',
    started_at: null,
    finished_at: null,
    ...overrides,
  };
}

/** Makes the next `times` directory fsyncs fail with EIO; file fsyncs still work. */
function failDirectorySync(times = Number.POSITIVE_INFINITY): void {
  const original = fs.fsyncSync;
  let left = times;
  vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
    if (left > 0 && fs.fstatSync(fd).isDirectory()) {
      left -= 1;
      throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
    }
    original(fd);
  });
}

function engineOn(dir: string, executor = fakeExecutor()): LabEngine {
  const engine = createLabEngine({
    executor,
    jobs: createFileJobStore(dir, { logger: quietLogger }),
    workerId: 'lab-test',
    maxAttempts: 2,
    jobTimeoutMs: 5000,
    clock: fixedClock(),
    logger: quietLogger,
  });
  engines.push(engine);
  return engine;
}

describe('a new job whose save is uncertain', () => {
  it('has its file removed again, so a restart does not run a job nobody was told about', async () => {
    const dir = tempDir();
    const first = engineOn(dir);
    first.start();
    failDirectorySync(1);
    expect(() => first.submit(makeRequest())).toThrow();
    vi.restoreAllMocks();
    await first.stop();

    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.json'))).toEqual([]);
    const executor = fakeExecutor();
    const restarted = engineOn(dir, executor);
    restarted.start();
    expect(restarted.health().queued).toBe(0);
    expect(executor.calls).toHaveLength(0);
  });

  it('warns, naming the job, when the file cannot be removed', () => {
    const dir = tempDir();
    const warnings: string[] = [];
    const store = createFileJobStore(dir, { logger: { warn: (m) => warnings.push(m) } });
    failDirectorySync(1);
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
    });
    expect(() => store.save(storedJob())).toThrow(UncertainWriteError);
    expect(warnings.some((w) => w.includes('job_unacked0001'))).toBe(true);
  });

  it('warns, naming the job, when the removal cannot be synced', () => {
    const dir = tempDir();
    const warnings: string[] = [];
    const store = createFileJobStore(dir, { logger: { warn: (m) => warnings.push(m) } });
    failDirectorySync();
    expect(() => store.save(storedJob())).toThrow(UncertainWriteError);
    expect(fs.existsSync(path.join(dir, 'job_unacked0001.json'))).toBe(false);
    expect(warnings.some((w) => w.includes('job_unacked0001'))).toBe(true);
  });

  it('an uncertain update of a known job keeps its file and the previous record in memory', () => {
    const dir = tempDir();
    const store = createFileJobStore(dir, { logger: quietLogger });
    const job = storedJob();
    store.save(job);
    failDirectorySync(1);
    expect(() => store.save({ ...job, state: 'running', started_at: '2026-12-19T12:00:01.000Z' })).toThrow(UncertainWriteError);
    expect(fs.existsSync(path.join(dir, 'job_unacked0001.json'))).toBe(true);
    expect(store.get(job.job_id)?.state).toBe('queued');
  });
});
