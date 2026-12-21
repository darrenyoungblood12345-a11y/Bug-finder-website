import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLabEngine } from '../../src/lab/engine.ts';
import { UncertainWriteError, createFileJobStore } from '../../src/lab/job-store.ts';
import type { StoredJob } from '../../src/lab/job-store.ts';
import { LabContractError } from '../../src/lab/ports.ts';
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
    job_id: 'job_durable0001',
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

/** Makes fsync of a directory fail with `code`; fsync of a file still works. */
function failDirectorySync(code: string): void {
  const original = fs.fsyncSync;
  vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error(`${code}: simulated`), { code });
    original(fd);
  });
}

describe('file job store: directory sync', () => {
  it('fails a save whose directory sync hits an I/O error, and keeps serving the previous record', () => {
    const dir = tempDir();
    const store = createFileJobStore(dir, { logger: quietLogger });
    const job = storedJob();
    store.save(job);

    failDirectorySync('EIO');
    const err = (() => {
      try {
        store.save({ ...job, state: 'running', started_at: '2026-12-19T12:00:01.000Z' });
        return null;
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(UncertainWriteError);
    expect(store.get(job.job_id)?.state).toBe('queued');
  });

  it('accepts a file system that cannot sync directories at all, and says so once', () => {
    const dir = tempDir();
    const warnings: string[] = [];
    const store = createFileJobStore(dir, { logger: { warn: (m) => warnings.push(m) } });
    failDirectorySync('EINVAL');
    store.save(storedJob());
    store.save(storedJob({ job_id: 'job_durable0002', seq: 1, request: makeRequest() }));
    expect(store.list()).toHaveLength(2);
    expect(warnings.filter((w) => w.includes('cannot sync a directory'))).toHaveLength(1);
  });

  it('does not reuse the sequence number of a save that failed', () => {
    const store = createFileJobStore(tempDir(), { logger: quietLogger });
    failDirectorySync('EIO');
    expect(() => store.save(storedJob({ seq: store.nextSeq() }))).toThrow(UncertainWriteError);
    expect(store.nextSeq()).toBe(1);
  });

  it('a new job whose save is uncertain is not acknowledged', () => {
    const dir = tempDir();
    const engine = createLabEngine({
      executor: fakeExecutor(),
      jobs: createFileJobStore(dir, { logger: quietLogger }),
      workerId: 'lab-test',
      maxAttempts: 2,
      jobTimeoutMs: 5000,
      clock: fixedClock(),
      logger: quietLogger,
    });
    engines.push(engine);
    engine.start();
    failDirectorySync('EIO');
    const request = makeRequest();
    let refused: unknown = null;
    try {
      engine.submit(request);
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(LabContractError);
    expect((refused as LabContractError).code).toBe('internal');
  });

  it('after an uncertain save and a resubmission, a restart keeps only the later job for the key', () => {
    const dir = tempDir();
    const request = makeRequest();
    const store = createFileJobStore(dir, { logger: quietLogger });
    // The first save renamed its file but could not sync, so it was not acknowledged, and
    // removing the file again failed too.
    failDirectorySync('EIO');
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
    });
    const first = storedJob({ job_id: 'job_uncertain01', seq: store.nextSeq(), request });
    expect(() => store.save(first)).toThrow(UncertainWriteError);
    vi.restoreAllMocks();
    // The website submitted again with the same key; this one was acknowledged.
    expect(store.getByIdempotencyKey(request.idempotency_key)).toBeNull();
    const second = storedJob({ job_id: 'job_acknowledged1', seq: store.nextSeq(), request });
    store.save(second);
    expect(fs.existsSync(path.join(dir, 'job_uncertain01.json'))).toBe(true);

    const warnings: string[] = [];
    const reloaded = createFileJobStore(dir, { logger: { warn: (m) => warnings.push(m) } });
    expect(reloaded.list().map((j) => j.job_id)).toEqual(['job_acknowledged1']);
    expect(reloaded.getByIdempotencyKey(request.idempotency_key)?.job_id).toBe('job_acknowledged1');
    expect(warnings.some((w) => w.includes('share an idempotency key'))).toBe(true);
  });
});
