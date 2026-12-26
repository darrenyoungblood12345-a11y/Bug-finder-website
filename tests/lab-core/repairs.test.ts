import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobStatusSchema, labErrorSchema } from '../../src/lab/contract.ts';
import type { JobStatusV1 } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import type { LabEngineOptions } from '../../src/lab/engine.ts';
import { createFileJobStore, createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { JobStore, StoredJob } from '../../src/lab/job-store.ts';
import { createWorkerServer } from '../../src/lab/worker-server.ts';
import { createHttpLabAdapter, createInProcessLabAdapter } from '../../src/lab/adapters.ts';
import { JobFailure } from '../../src/lab/ports.ts';
import type { JobExecutor, LabEngine } from '../../src/lab/ports.ts';
import { LabRejectedError, LabUnavailableError } from '../../src/core/errors.ts';
import { fixedClock } from '../../src/core/clock.ts';
import { SECRET, deferred, fakeExecutor, makeRequest, quietLogger, tempDir, untilAborted } from './helpers.ts';

const engines: LabEngine[] = [];
afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
  vi.restoreAllMocks();
});

function engineWith(executor: JobExecutor, jobs: JobStore, extra: Partial<LabEngineOptions> = {}): LabEngine {
  const engine = createLabEngine({
    executor,
    jobs,
    workerId: 'lab-test',
    maxAttempts: 2,
    jobTimeoutMs: 5000,
    clock: fixedClock(),
    logger: quietLogger,
    ...extra,
  });
  engines.push(engine);
  return engine;
}

/** A memory store whose save throws whenever `shouldThrow` says so. */
function flakyStore(shouldThrow: (job: StoredJob) => boolean): JobStore & { inner: JobStore } {
  const inner = createMemoryJobStore();
  return {
    inner,
    list: inner.list,
    get: inner.get,
    getByIdempotencyKey: inner.getByIdempotencyKey,
    countQueuedBefore: inner.countQueuedBefore,
    nextSeq: inner.nextSeq,
    save(job) {
      if (shouldThrow(job)) throw new Error('disk full (simulated)');
      inner.save(job);
    },
  };
}

function validStatus(engine: LabEngine, jobId: string): JobStatusV1 {
  const status = engine.status(jobId);
  expect(status).not.toBeNull();
  const parsed = jobStatusSchema.safeParse(status);
  if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
  return parsed.data;
}

function recordingLogger() {
  const lines: string[] = [];
  return {
    lines,
    info() {},
    warn: (m: string) => lines.push(`warn: ${m}`),
    error: (m: string) => lines.push(`error: ${m}`),
  };
}

describe('repair 1: the final state cannot be saved', () => {
  it('keeps showing the durable running state after retries, reports not ready and starts nothing new', async () => {
    const jobs = flakyStore((j) => j.state === 'complete');
    const logger = recordingLogger();
    const engine = engineWith(fakeExecutor(), jobs, { logger });
    engine.start();
    const { job_id } = engine.submit(makeRequest());
    await engine.idle();

    // Never an outcome that a restart would replace: the disk still says running.
    const status = validStatus(engine, job_id);
    expect(status.state).toBe('running');
    expect(status.results).toBeNull();
    expect(jobs.inner.get(job_id)?.state).toBe('running');
    expect(engine.health()).toMatchObject({ ok: false, running: 0 });
    expect(engine.health().detail).toContain('could not save a job result');
    expect(logger.lines.some((l) => l.startsWith('error:') && l.includes('could not record'))).toBe(true);

    // A job accepted now waits instead of running into the same failure.
    const second = engine.submit(makeRequest());
    await engine.idle();
    expect(validStatus(engine, second.job_id).state).toBe('queued');
  });

  it('retries a transient failure and records the real outcome', async () => {
    let failures = 2;
    const jobs = flakyStore((j) => j.state === 'complete' && failures-- > 0);
    const engine = engineWith(fakeExecutor(), jobs);
    engine.start();
    const { job_id } = engine.submit(makeRequest());
    await engine.idle();
    expect(validStatus(engine, job_id).state).toBe('complete');
    expect(jobs.inner.get(job_id)?.state).toBe('complete');
  });

  it('a duplicate submission reports the durable state, not the unsaved one', async () => {
    const jobs = flakyStore((j) => j.state === 'complete');
    const engine = engineWith(fakeExecutor(), jobs);
    engine.start();
    const request = makeRequest();
    engine.submit(request);
    await engine.idle();
    expect(engine.submit(request)).toMatchObject({ state: 'running', duplicate: true });
  });
});

describe('repair 2: the running state cannot be saved', () => {
  it('fails the job as internal, runs the next one and lets idle() resolve', async () => {
    const bad = makeRequest();
    const jobs = flakyStore((j) => j.request.idempotency_key === bad.idempotency_key && j.state === 'running');
    const engine = engineWith(fakeExecutor(), jobs);
    engine.start();
    const first = engine.submit(bad);
    const second = engine.submit(makeRequest());
    await engine.idle();

    const failed = validStatus(engine, first.job_id);
    expect(failed.state).toBe('failed');
    expect(failed.failure?.code).toBe('internal');
    expect(jobs.inner.get(first.job_id)?.state).toBe('failed');
    expect(validStatus(engine, second.job_id).state).toBe('complete');
  });

  it('keeps showing queued when neither the start nor the failure can be saved', async () => {
    const jobs = flakyStore((j) => j.state !== 'queued' && j.request.idempotency_key !== 'repair2-good-key');
    const engine = engineWith(fakeExecutor(), jobs);
    engine.start();
    const good = engine.submit(makeRequest({ idempotency_key: 'repair2-good-key' }));
    const bad = engine.submit(makeRequest());
    await engine.idle();
    expect(validStatus(engine, good.job_id).state).toBe('complete');
    const status = validStatus(engine, bad.job_id);
    expect(status.state).toBe('queued');
    expect(status.failure).toBeNull();
    expect(jobs.inner.get(bad.job_id)?.state).toBe('queued');
    expect(engine.health()).toMatchObject({ ok: false, queued: 0, running: 0 });
  });
});

describe('repair 3: the grace timer cannot save', () => {
  it('keeps the durable running state without an uncaught exception', async () => {
    const release = deferred<never[]>();
    const executor = fakeExecutor(() => release.promise);
    const jobs = flakyStore((j) => j.state === 'failed');
    const engine = engineWith(executor, jobs, { jobTimeoutMs: 20 });
    engine.start();
    const { job_id } = engine.submit(makeRequest());
    await vi.waitFor(() => expect(engine.health().detail).toContain('has not stopped'), { timeout: 2000 });
    // Let the retries run out.
    await new Promise((r) => setTimeout(r, 500));
    expect(validStatus(engine, job_id).state).toBe('running');
    release.resolve([]);
    await engine.idle();
    const status = validStatus(engine, job_id);
    expect(status.state).toBe('running');
    expect(jobs.inner.get(job_id)?.state).toBe('running');
    expect(engine.health()).toMatchObject({ ok: false, running: 0 });
    expect(engine.health().detail).toContain('could not save a job result');
  });
});

describe('repair 4: stop() is bounded', () => {
  it('resolves even when the executor ignores the abort', async () => {
    const logger = recordingLogger();
    const jobs = createMemoryJobStore();
    const engine = engineWith(fakeExecutor(() => new Promise(() => {})), jobs, { stopTimeoutMs: 50, logger });
    engine.start();
    const { job_id } = engine.submit(makeRequest());
    await vi.waitFor(() => expect(engine.health().running).toBe(1));
    const started = Date.now();
    await engine.stop();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(jobs.get(job_id)?.state).toBe('running');
    expect(logger.lines.some((l) => l.startsWith('warn:') && l.includes('did not stop'))).toBe(true);
    await engine.stop();
  });

  it('still waits for an executor that does honour the abort', async () => {
    const engine = engineWith(fakeExecutor(untilAborted), createMemoryJobStore(), { stopTimeoutMs: 5000 });
    engine.start();
    engine.submit(makeRequest());
    await vi.waitFor(() => expect(engine.health().running).toBe(1));
    await engine.stop();
    expect(engine.health().running).toBe(0);
  });
});

describe('repair 5: values are checked', () => {
  it('normalises an unknown failure code and clips a long message, and the record survives a restart', async () => {
    const dir = tempDir();
    const executor = fakeExecutor(async () => {
      throw new JobFailure('made_up_code' as never, 'x'.repeat(5000));
    });
    const a = engineWith(executor, createFileJobStore(dir));
    a.start();
    const request = makeRequest();
    const { job_id } = a.submit(request);
    await a.idle();
    const status = validStatus(a, job_id);
    expect(status.failure?.code).toBe('internal');
    expect(status.failure?.message.length).toBeLessThanOrEqual(1000);
    await a.stop();

    const b = engineWith(executor, createFileJobStore(dir, { logger: { warn: () => { throw new Error('record skipped'); } } }));
    b.start();
    expect(validStatus(b, job_id).state).toBe('failed');
    expect(b.submit(request)).toMatchObject({ job_id, duplicate: true, state: 'failed' });
    expect(executor.calls).toHaveLength(1);
  });

  it('refuses bad options when the engine is created', () => {
    const base = { executor: fakeExecutor(), jobs: createMemoryJobStore(), workerId: 'lab-test', maxAttempts: 2, jobTimeoutMs: 1000 };
    expect(() => createLabEngine({ ...base, maxAttempts: 0 })).toThrow(/maxAttempts/);
    expect(() => createLabEngine({ ...base, maxAttempts: 1.5 })).toThrow(/maxAttempts/);
    expect(() => createLabEngine({ ...base, jobTimeoutMs: 0 })).toThrow(/jobTimeoutMs/);
    expect(() => createLabEngine({ ...base, jobTimeoutMs: Number.NaN })).toThrow(/jobTimeoutMs/);
    expect(() => createLabEngine({ ...base, workerId: '' })).toThrow(/workerId/);
    expect(() => createLabEngine({ ...base, workerId: 'w'.repeat(101) })).toThrow(/workerId/);
    expect(() => createLabEngine({ ...base, stopTimeoutMs: -1 })).toThrow(/stopTimeoutMs/);
    expect(() => createLabEngine({ ...base, workerId: 'w'.repeat(100), maxAttempts: 1 })).not.toThrow();
  });
});

describe('repairs 6 and 7: worker server', () => {
  function server() {
    const engine = engineWith(fakeExecutor(), createMemoryJobStore());
    engine.start();
    return createWorkerServer({ engine, sharedSecret: SECRET });
  }
  const auth = { authorization: `Bearer ${SECRET}` };
  const longId = `job_${'a'.repeat(150)}`;

  it('answers router errors with a LabErrorBody, after checking the token, without echoing the URL', async () => {
    const app = server();
    try {
      for (const url of [`/v1/jobs/${longId}`, '/v1/jobs/%E0%A4%A']) {
        const anon = await app.inject({ method: 'GET', url });
        expect(anon.statusCode).toBe(401);
        expect(labErrorSchema.parse(anon.json()).error.code).toBe('unauthorized');
        expect(anon.body).not.toContain('aaaaaaaaaa');
        expect(anon.body).not.toContain('%E0');

        const authed = await app.inject({ method: 'GET', url, headers: auth });
        expect(authed.statusCode).toBeGreaterThanOrEqual(400);
        expect(authed.statusCode).toBeLessThan(500);
        expect(labErrorSchema.parse(authed.json()).error.code).toBe('invalid_request');
        expect(authed.body).not.toContain('aaaaaaaaaa');
        expect(authed.body).not.toContain('%E0');
        expect(authed.body).not.toContain('FST_');
      }
    } finally {
      await app.close();
    }
  });

  it('refuses a shared secret shorter than 32 characters', () => {
    const engine = engineWith(fakeExecutor(), createMemoryJobStore());
    expect(() => createWorkerServer({ engine, sharedSecret: '' })).toThrow(/32/);
    expect(() => createWorkerServer({ engine, sharedSecret: 's'.repeat(31) })).toThrow(/32/);
    expect(() => createWorkerServer({ engine, sharedSecret: 's'.repeat(32) })).not.toThrow();
  });
});

describe('repair 8: in-process adapter reports an offline engine as unavailable', () => {
  it('not started and stopping both raise LabUnavailableError', async () => {
    const engine = engineWith(fakeExecutor(), createMemoryJobStore());
    const lab = createInProcessLabAdapter(engine);
    await expect(lab.submit(makeRequest())).rejects.toBeInstanceOf(LabUnavailableError);
    engine.start();
    await engine.stop();
    await expect(lab.submit(makeRequest())).rejects.toBeInstanceOf(LabUnavailableError);
  });

  it('still raises LabRejectedError for refusals', async () => {
    const engine = engineWith(fakeExecutor(), createMemoryJobStore());
    engine.start();
    const lab = createInProcessLabAdapter(engine);
    await expect(lab.submit(makeRequest({ mode: 'live' }))).rejects.toBeInstanceOf(LabRejectedError);
  });
});

describe('repairs 9 and 10: HTTP adapter', () => {
  const CAP = 4 * 1024 * 1024;

  it('stops reading a chunked body at the cap', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    const fetchStub: typeof fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= 50 * 1024 * 1024) return controller.close();
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const lab = createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 5000, fetch: fetchStub });
    const err = await lab.status('job_abcdefghjk').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LabRejectedError);
    expect((err as LabRejectedError).labCode).toBe('invalid_response');
    expect(pulled).toBeLessThan(CAP + 4 * chunk.byteLength);
  });

  it('counts bytes, not characters', async () => {
    // 3 Mi characters, 6 MiB of UTF-8.
    const text = JSON.stringify({ pad: 'é'.repeat(3 * 1024 * 1024) });
    const fetchStub: typeof fetch = async () => new Response(new Blob([text]).stream(), { status: 200 });
    const lab = createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 5000, fetch: fetchStub });
    const err = await lab.status('job_abcdefghjk').catch((e: unknown) => e);
    expect((err as LabRejectedError).labCode).toBe('invalid_response');
  });

  it('returns null for a malformed job id without a request', async () => {
    const fetchStub = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
    const lab = createHttpLabAdapter({ baseUrl: 'http://lab.example.com/lab/', sharedSecret: SECRET, timeoutMs: 500, fetch: fetchStub });
    for (const id of ['..', '../health', 'job_abc/../../x', 'job_ABCDEFGHJK', 'job_short', '']) {
      expect(await lab.status(id)).toBeNull();
    }
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe('repair 11: file job store', () => {
  it('removes leftover temp files when created and leaves other files alone', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, '.job_abcdefghjk.0a1b2c3d4e5f.tmp'), '{"half":');
    fs.writeFileSync(path.join(dir, 'notes.tmp'), 'keep me');
    createFileJobStore(dir);
    expect(fs.readdirSync(dir).sort()).toEqual(['notes.tmp']);
  });

  it('fsyncs the directory after the rename', () => {
    const dir = tempDir();
    const store = createFileJobStore(dir);
    const opened: string[] = [];
    const realOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      opened.push(String(p));
      return (realOpen as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync);
    const fsync = vi.spyOn(fs, 'fsyncSync');
    const job: StoredJob = {
      job_id: 'job_abcdefghjk',
      seq: 0,
      request: makeRequest(),
      state: 'queued',
      attempt: 1,
      progress: { phase: 'queued', checks_done: 0, checks_total: 2 },
      results: null,
      failure: null,
      accepted_at: '2026-12-19T12:00:00.000Z',
      started_at: null,
      finished_at: null,
    };
    store.save(job);
    expect(opened).toContain(dir);
    expect(fsync).toHaveBeenCalledTimes(2);
  });
});
