import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { LabUnavailableError } from '../../src/core/errors.ts';
import { createHttpLabAdapter } from '../../src/lab/adapters.ts';
import { CANCELLED_MESSAGE, jobStatusSchema } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFileJobStore, createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { JobStore } from '../../src/lab/job-store.ts';
import type { JobExecutor, LabEngine } from '../../src/lab/ports.ts';
import { createWorkerServer } from '../../src/lab/worker-server.ts';
import { SECRET, deferred, fakeExecutor, makeRequest, passResult, quietLogger, tempDir, untilAborted, waitFor } from './helpers.ts';

const engines: LabEngine[] = [];
const servers: FastifyInstance[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const engine of engines.splice(0)) await engine.stop();
});

function engineWith(executor: JobExecutor, opts: { jobs?: JobStore; jobTimeoutMs?: number } = {}): LabEngine {
  const engine = createLabEngine({ executor, jobs: opts.jobs ?? createMemoryJobStore(), workerId: 'lab-test', maxAttempts: 2, jobTimeoutMs: opts.jobTimeoutMs ?? 5000, logger: quietLogger });
  engines.push(engine);
  engine.start();
  return engine;
}

async function serve(engine: LabEngine): Promise<string> {
  const app = createWorkerServer({ engine, sharedSecret: SECRET });
  servers.push(app);
  await app.listen({ host: '127.0.0.1', port: 0 });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

const state = (engine: LabEngine, jobId: string) => engine.status(jobId)?.state;

describe('lab engine: cancelling a job', () => {
  it('ends a waiting job at once, never runs it, and lets the others move up', async () => {
    const gate = deferred();
    const executor = fakeExecutor(async (job) => {
      await gate.promise;
      return job.checks.map(passResult);
    });
    const engine = engineWith(executor);
    const [first, second, third] = [1, 2, 3].map(() => engine.submit(makeRequest()).job_id) as [string, string, string];
    await waitFor(() => state(engine, first) === 'running');

    const status = engine.cancel(second);
    expect(jobStatusSchema.safeParse(status).success).toBe(true);
    expect(status).toMatchObject({ state: 'failed', failure: { code: 'cancelled' }, results: null, started_at: null });
    expect(status?.finished_at).not.toBeNull();
    expect(engine.status(third)?.jobs_ahead).toBe(1);
    expect(engine.health()).toMatchObject({ ok: true, queued: 1, running: 1 });

    gate.resolve();
    await engine.idle();
    expect([first, second, third].map((id) => state(engine, id))).toEqual(['complete', 'failed', 'complete']);
    expect(executor.calls).toHaveLength(2);
  });

  it('stops a running job and starts the next only once it has stopped', async () => {
    const cleanup = deferred();
    const aborted = deferred();
    let calls = 0;
    const engine = engineWith(
      fakeExecutor(async (job, ctx) => {
        calls += 1;
        if (calls > 1) return job.checks.map(passResult);
        ctx.onResult?.(0, passResult(job.checks[0]!));
        await untilAborted(job, ctx).catch(() => aborted.resolve());
        await cleanup.promise;
        throw new Error('aborted');
      }),
    );
    const first = engine.submit(makeRequest()).job_id;
    const second = engine.submit(makeRequest()).job_id;
    await waitFor(() => state(engine, first) === 'running');

    expect(engine.cancel(first)?.state).toBe('running');
    await aborted.promise;
    // Safe to repeat while it stops.
    expect(engine.cancel(first)?.state).toBe('running');
    expect(state(engine, second)).toBe('queued');

    cleanup.resolve();
    await engine.idle();
    // Not even the check that was done counts: the user gave the review up.
    expect(engine.status(first)).toMatchObject({ state: 'failed', failure: { code: 'cancelled' }, results: null });
    expect(state(engine, second)).toBe('complete');
  });

  it('stays cancelled when the executor finishes instead of stopping', async () => {
    const gate = deferred();
    const engine = engineWith(
      fakeExecutor(async (job) => {
        await gate.promise;
        return job.checks.map(passResult);
      }),
    );
    const id = engine.submit(makeRequest()).job_id;
    await waitFor(() => state(engine, id) === 'running');
    engine.cancel(id);
    gate.resolve();
    await engine.idle();
    expect(engine.status(id)).toMatchObject({ state: 'failed', failure: { code: 'cancelled' }, results: null });
  });

  it('reports the job cancelled when it does not stop in time, and starts nothing on top of it', async () => {
    const release = deferred();
    const engine = engineWith(
      fakeExecutor(async (job) => {
        await release.promise;
        return job.checks.map(passResult);
      }),
      { jobTimeoutMs: 150 },
    );
    const first = engine.submit(makeRequest()).job_id;
    const second = engine.submit(makeRequest()).job_id;
    await waitFor(() => state(engine, first) === 'running');
    engine.cancel(first);
    await waitFor(() => state(engine, first) === 'failed');
    expect(engine.status(first)?.failure?.code).toBe('cancelled');
    expect(engine.health()).toMatchObject({ ok: false, detail: 'A cancelled job has not stopped; the lab worker needs a restart.' });
    expect(engine.status(second)).toMatchObject({ state: 'queued', jobs_ahead: 1 });
    release.resolve();
    await engine.idle();
    expect(state(engine, second)).toBe('complete');
  });

  it('changes nothing about a job that is over, and knows nothing of other ids', async () => {
    const engine = engineWith(fakeExecutor());
    const id = engine.submit(makeRequest()).job_id;
    await engine.idle();
    const before = engine.status(id);
    expect(engine.cancel(id)).toEqual(before);
    expect(before?.state).toBe('complete');
    expect(engine.cancel('job_abcdefghjk')).toBeNull();
    expect(engine.cancel('../etc/passwd')).toBeNull();
  });

  it('keeps the cancellation of a waiting job over a restart', async () => {
    const dir = tempDir();
    const engine = engineWith(fakeExecutor(untilAborted), { jobs: createFileJobStore(dir) });
    const first = engine.submit(makeRequest()).job_id;
    const second = engine.submit(makeRequest()).job_id;
    await waitFor(() => state(engine, first) === 'running');
    engine.cancel(second);
    await engine.stop();

    const executor = fakeExecutor();
    const next = engineWith(executor, { jobs: createFileJobStore(dir) });
    await next.idle();
    expect(state(next, first)).toBe('complete');
    expect(next.status(second)?.failure?.code).toBe('cancelled');
    expect(executor.calls).toHaveLength(1);
  });

  it.each([['with an attempt left', 2], ['in its last attempt', 1]])('does not run a job again that was being cancelled when the worker stopped, %s', async (_name, maxAttempts) => {
    const dir = tempDir();
    const release = deferred();
    // It does not come to its end before the worker is gone.
    const engine = createLabEngine({ executor: fakeExecutor(async () => { await release.promise; return []; }), jobs: createFileJobStore(dir), workerId: 'lab-test', maxAttempts, jobTimeoutMs: 5000, logger: quietLogger });
    engine.start();
    const id = engine.submit(makeRequest()).job_id;
    await waitFor(() => state(engine, id) === 'running');
    expect(engine.cancel(id)?.state).toBe('running');
    // As it is on disk now, for a worker that starts after a power loss.
    const copy = tempDir();
    fs.cpSync(dir, copy, { recursive: true });
    const executor = fakeExecutor();
    const next = createLabEngine({ executor, jobs: createFileJobStore(copy), workerId: 'lab-test', maxAttempts, jobTimeoutMs: 5000, logger: quietLogger });
    engines.push(next, engine);
    next.start();
    await next.idle();
    release.resolve();
    expect(next.status(id)).toMatchObject({ state: 'failed', attempt: 1, results: null, failure: { code: 'cancelled', message: CANCELLED_MESSAGE } });
    expect(executor.calls).toHaveLength(0);
  });

  it('does not say that a running job is being cancelled when that could not be saved, but stops it', async () => {
    const jobs = createMemoryJobStore();
    let full = false;
    const store: JobStore = {
      ...jobs,
      save(job) {
        if (full) throw new Error('disk full (simulated)');
        jobs.save(job);
      },
    };
    const engine = engineWith(fakeExecutor(untilAborted), { jobs: store });
    const id = engine.submit(makeRequest()).job_id;
    await waitFor(() => state(engine, id) === 'running');
    full = true;
    expect(() => engine.cancel(id)).toThrow('could not record');
    full = false;
    expect(engine.cancel(id)?.job_id).toBe(id);
    await engine.idle();
    expect(engine.status(id)?.failure?.code).toBe('cancelled');
  });

  it('does not say that a job is cancelled when that could not be saved', async () => {
    const jobs = createMemoryJobStore();
    let full = false;
    const store: JobStore = {
      ...jobs,
      save(job) {
        if (full) throw new Error('disk full (simulated)');
        jobs.save(job);
      },
    };
    const engine = engineWith(fakeExecutor(untilAborted), { jobs: store });
    const first = engine.submit(makeRequest()).job_id;
    const second = engine.submit(makeRequest()).job_id;
    await waitFor(() => state(engine, first) === 'running');
    full = true;
    expect(() => engine.cancel(second)).toThrow('could not record');
    expect(state(engine, second)).toBe('queued');
    full = false;
    expect(engine.cancel(second)?.state).toBe('failed');
  });
});

describe('lab engine: place in line', () => {
  it('counts the running job and the waiting ones before it, and only for a waiting job', async () => {
    const gate = deferred();
    const engine = engineWith(
      fakeExecutor(async (job) => {
        await gate.promise;
        return job.checks.map(passResult);
      }),
    );
    const ids = [1, 2, 3].map(() => engine.submit(makeRequest()).job_id);
    await waitFor(() => state(engine, ids[0]!) === 'running');
    expect(ids.map((id) => engine.status(id)?.jobs_ahead)).toEqual([undefined, 1, 2]);
    gate.resolve();
    await engine.idle();
    expect(ids.map((id) => engine.status(id)?.jobs_ahead)).toEqual([undefined, undefined, undefined]);
  });
});

describe('cancelling over HTTP', () => {
  async function waitingJob() {
    const engine = engineWith(fakeExecutor(untilAborted));
    const running = engine.submit(makeRequest()).job_id;
    const waiting = engine.submit(makeRequest()).job_id;
    await waitFor(() => state(engine, running) === 'running');
    const baseUrl = await serve(engine);
    return { engine, running, waiting, baseUrl, lab: createHttpLabAdapter({ baseUrl, sharedSecret: SECRET, timeoutMs: 2000 }) };
  }

  it('reaches the worker, for a waiting and for a running job', async () => {
    const { lab, running, waiting } = await waitingJob();
    expect((await lab.status(waiting))?.jobs_ahead).toBe(1);
    expect((await lab.cancel(waiting))?.failure?.code).toBe('cancelled');
    expect((await lab.cancel(running))?.job_id).toBe(running);
    await expect.poll(async () => (await lab.status(running))?.failure?.code).toBe('cancelled');
    expect(await lab.cancel('job_abcdefghjk')).toBeNull();
  });

  it('needs the shared secret', async () => {
    const { engine, waiting, baseUrl } = await waitingJob();
    expect((await fetch(`${baseUrl}/v1/jobs/${waiting}/cancel`, { method: 'POST' })).status).toBe(401);
    expect(state(engine, waiting)).toBe('queued');
  });

  it('gives a website from before cancelling an answer it can read', async () => {
    const { lab, waiting, baseUrl } = await waitingJob();
    const headers = { authorization: `Bearer ${SECRET}`, 'x-lab-result-fields': 'coverage,model_usage' };
    const read = async () => (await (await fetch(`${baseUrl}/v1/jobs/${waiting}`, { headers })).json()) as { failure: { code: string } };
    expect(await read()).not.toHaveProperty('jobs_ahead');
    await lab.cancel(waiting);
    expect((await read()).failure.code).toBe('internal');
  });

  it('answers null for a worker without the route, and throws when the lab is stopping', async () => {
    const reply = Response.json({ error: { code: 'not_found', message: 'No such route.' } }, { status: 404 });
    const older = createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 500, fetch: async () => reply });
    expect(await older.cancel('job_abcdefghjk')).toBeNull();
    const { engine, lab, waiting } = await waitingJob();
    await engine.stop();
    await expect(lab.cancel(waiting)).rejects.toBeInstanceOf(LabUnavailableError);
  });
});
