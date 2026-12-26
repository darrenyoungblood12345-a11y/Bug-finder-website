import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobStatusSchema } from '../../src/lab/contract.ts';
import type { CheckResultV1, JobStatusV1 } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import type { LabEngineOptions } from '../../src/lab/engine.ts';
import { createFileJobStore, createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { JobStore, StoredJob } from '../../src/lab/job-store.ts';
import type { JobExecutor, LabEngine } from '../../src/lab/ports.ts';
import { fixedClock } from '../../src/core/clock.ts';
import { deferred, fakeExecutor, makeRequest, passResult, quietLogger, tempDir } from './helpers.ts';

const engines: LabEngine[] = [];
afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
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

function validStatus(engine: LabEngine, jobId: string): JobStatusV1 {
  const status = engine.status(jobId);
  expect(status).not.toBeNull();
  const parsed = jobStatusSchema.safeParse(status);
  if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
  return parsed.data;
}

/** A store whose save throws while `failing(job)` says so, and counts the attempts. */
function switchableStore(inner: JobStore, failing: (job: StoredJob) => boolean): JobStore & { attempts: number } {
  const store = {
    attempts: 0,
    list: inner.list,
    get: inner.get,
    getByIdempotencyKey: inner.getByIdempotencyKey,
    countQueuedBefore: inner.countQueuedBefore,
    nextSeq: inner.nextSeq,
    save(job: StoredJob) {
      if (job.state === 'complete' || job.state === 'failed') store.attempts++;
      if (failing(job)) throw new Error('disk full (simulated)');
      inner.save(job);
    },
  };
  return store;
}

describe('a timed-out job that does not stop', () => {
  it('makes the worker report not ready and start nothing until the executor settles', async () => {
    const release = deferred<CheckResultV1[]>();
    let call = 0;
    const executor = fakeExecutor((job) => (++call === 1 ? release.promise : Promise.resolve(job.checks.map(passResult))));
    const engine = engineWith(executor, createMemoryJobStore(), { jobTimeoutMs: 30 });
    engine.start();
    const first = engine.submit(makeRequest());
    const second = engine.submit(makeRequest());

    await vi.waitFor(() => expect(engine.status(first.job_id)?.state).toBe('failed'), { timeout: 2000 });
    expect(engine.status(first.job_id)?.failure?.code).toBe('timeout');
    const health = engine.health();
    expect(health.ok).toBe(false);
    expect(health.detail).toContain('has not stopped');
    expect(health).toMatchObject({ running: 1, queued: 1 });
    expect(engine.status(second.job_id)?.state).toBe('queued');
    expect(executor.calls).toHaveLength(1);

    release.resolve([]);
    await engine.idle();
    expect(engine.health()).toMatchObject({ ok: true, detail: null });
    expect(engine.status(second.job_id)?.state).toBe('complete');
    expect(engine.status(first.job_id)?.failure?.code).toBe('timeout');
  });
});

describe('executor readiness', () => {
  it('reports not ready with the reason and holds the queue until the executor is ready again', async () => {
    let ready = false;
    const base = fakeExecutor();
    const executor = Object.assign(base, {
      readiness: () => (ready ? { ok: true, detail: null } : { ok: false, detail: 'A container from an earlier job may still be running.' }),
    });
    const engine = engineWith(executor, createMemoryJobStore(), { readinessPollMs: 10 });
    engine.start();
    expect(engine.health()).toMatchObject({ ok: false, detail: 'A container from an earlier job may still be running.' });

    const { job_id } = engine.submit(makeRequest());
    await engine.idle();
    await new Promise((r) => setTimeout(r, 50));
    expect(validStatus(engine, job_id).state).toBe('queued');
    expect(base.calls).toHaveLength(0);

    ready = true;
    await vi.waitFor(() => expect(engine.status(job_id)?.state).toBe('complete'), { timeout: 2000 });
    expect(engine.health()).toMatchObject({ ok: true, detail: null });
  });

  it('treats a readiness check that throws as not ready', () => {
    const executor = Object.assign(fakeExecutor(), {
      readiness: (): { ok: boolean; detail: string | null } => {
        throw new Error('docker socket gone');
      },
    });
    const engine = engineWith(executor, createMemoryJobStore());
    engine.start();
    const health = engine.health();
    expect(health.ok).toBe(false);
    expect(health.detail).not.toContain('docker socket');
  });
});

describe('a final state is shown only once it is durable', () => {
  it('shows running, not the unsaved complete, while a save is being retried', async () => {
    let failing = true;
    const jobs = switchableStore(createMemoryJobStore(), (j) => failing && j.state === 'complete');
    const engine = engineWith(fakeExecutor(), jobs);
    engine.start();
    const { job_id } = engine.submit(makeRequest());
    await vi.waitFor(() => expect(jobs.attempts).toBeGreaterThan(0), { timeout: 2000 });

    const pending = validStatus(engine, job_id);
    expect(pending.state).toBe('running');
    expect(pending.results).toBeNull();

    failing = false;
    await engine.idle();
    expect(validStatus(engine, job_id).state).toBe('complete');
  });

  it('keeps retrying in the background after the quick retries, then shows the outcome and runs the queue', async () => {
    let failing = true;
    const jobs = switchableStore(createMemoryJobStore(), (j) => failing && j.state === 'complete');
    const engine = engineWith(fakeExecutor(), jobs, { saveRetryIntervalMs: 20 });
    engine.start();
    const first = engine.submit(makeRequest());
    await engine.idle();
    const second = engine.submit(makeRequest());
    await engine.idle();
    expect(validStatus(engine, first.job_id).state).toBe('running');
    expect(validStatus(engine, second.job_id).state).toBe('queued');
    expect(engine.health().ok).toBe(false);

    failing = false;
    await vi.waitFor(() => expect(engine.status(second.job_id)?.state).toBe('complete'), { timeout: 2000 });
    expect(validStatus(engine, first.job_id).state).toBe('complete');
    expect(engine.health()).toMatchObject({ ok: true, detail: null });
  });

  it('after a restart, the website and the worker see the same outcome', async () => {
    const dir = tempDir();
    const request = makeRequest();
    const seen: string[] = [];
    const a = engineWith(fakeExecutor(), switchableStore(createFileJobStore(dir, { logger: quietLogger }), (j) => j.state === 'complete'));
    a.start();
    const { job_id } = a.submit(request);
    await a.idle();
    seen.push(validStatus(a, job_id).state);
    await a.stop();

    const b = engineWith(fakeExecutor(), createFileJobStore(dir, { logger: quietLogger }));
    b.start();
    seen.push(validStatus(b, job_id).state);
    await b.idle();
    const final = validStatus(b, job_id);
    seen.push(final.state);
    // The website only imports a terminal state; the first one it could see is the durable
    // one the worker ends with (here the job ran again on its second attempt).
    expect(seen).toEqual(['running', 'running', 'complete']);
    expect(final.attempt).toBe(2);
  });
});
