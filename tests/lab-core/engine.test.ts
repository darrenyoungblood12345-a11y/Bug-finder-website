import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { jobStatusSchema } from '../../src/lab/contract.ts';
import type { CheckResultV1, JobStatusV1 } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFileJobStore, createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { JobStore } from '../../src/lab/job-store.ts';
import { JobFailure, LabContractError } from '../../src/lab/ports.ts';
import type { JobExecutor, LabEngine } from '../../src/lab/ports.ts';
import { fixedClock } from '../../src/core/clock.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import {
  CHECK_A,
  CHECK_B,
  CHECK_C,
  deferred,
  fakeExecutor,
  makeRequest,
  passResult,
  quietLogger,
  tempDir,
  untilAborted,
  waitFor,
} from './helpers.ts';

const engines: LabEngine[] = [];

function engineWith(executor: JobExecutor, opts: { jobs?: JobStore; maxAttempts?: number; jobTimeoutMs?: number } = {}): LabEngine {
  const engine = createLabEngine({
    executor,
    jobs: opts.jobs ?? createMemoryJobStore(),
    workerId: 'lab-test',
    maxAttempts: opts.maxAttempts ?? 2,
    jobTimeoutMs: opts.jobTimeoutMs ?? 5000,
    clock: fixedClock(),
    logger: quietLogger,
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

function refusal(fn: () => unknown): LabContractError {
  try {
    fn();
  } catch (err) {
    if (err instanceof LabContractError) return err;
    throw err;
  }
  throw new Error('expected a LabContractError');
}

afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
});

describe('lab engine: happy path', () => {
  it('goes queued -> running -> complete with a schema-valid status in every state', async () => {
    const gate = deferred();
    const executor = fakeExecutor(async (job, ctx) => {
      ctx.onProgress({ phase: 'checking', checks_done: 1, checks_total: 2 });
      await gate.promise;
      return job.checks.map(passResult);
    });
    const engine = engineWith(executor);
    engine.start();
    const accepted = engine.submit(makeRequest());
    expect(accepted).toMatchObject({ contract_version: '1', state: 'queued', duplicate: false });

    const queued = validStatus(engine, accepted.job_id);
    expect(queued.state).toBe('queued');
    expect(queued.progress).toEqual({ phase: 'queued', checks_done: 0, checks_total: 2 });
    expect(queued.results).toBeNull();
    expect(queued.attempt).toBe(1);
    expect(queued.max_attempts).toBe(2);
    expect(queued.lab).toEqual({ worker_id: 'lab-test', runner: 'fixture' });

    await waitFor(() => engine.status(accepted.job_id)?.state === 'running');
    const running = validStatus(engine, accepted.job_id);
    expect(running.started_at).not.toBeNull();
    expect(running.progress).toEqual({ phase: 'checking', checks_done: 1, checks_total: 2 });
    expect(engine.health()).toMatchObject({ ok: true, running: 1, queued: 0 });

    gate.resolve();
    await engine.idle();
    const done = validStatus(engine, accepted.job_id);
    expect(done.state).toBe('complete');
    expect(done.results).toHaveLength(2);
    expect(done.failure).toBeNull();
    expect(done.finished_at).not.toBeNull();
    expect(done.progress).toEqual({ phase: 'complete', checks_done: 2, checks_total: 2 });
  });

  it('returns null for unknown or malformed job ids', () => {
    const engine = engineWith(fakeExecutor());
    engine.start();
    expect(engine.status('job_abcdefghjk')).toBeNull();
    expect(engine.status('../etc/passwd')).toBeNull();
  });

  it('reports health', () => {
    const engine = engineWith(fakeExecutor());
    expect(engine.health().ok).toBe(false);
    engine.start();
    expect(engine.health()).toEqual({
      contract_version: '1',
      ok: true,
      worker_id: 'lab-test',
      runner: 'fixture',
      checks: [CHECK_A, CHECK_B, CHECK_C],
      queued: 0,
      running: 0,
      detail: null,
      request_fields: ['earlier_findings'],
    });
  });
});

describe('lab engine: submission rules', () => {
  it('returns the same job for a duplicate and runs the executor once', async () => {
    const executor = fakeExecutor();
    const engine = engineWith(executor);
    engine.start();
    const request = makeRequest();
    const first = engine.submit(request);
    const again = engine.submit({ ...request, submitted_at: '2026-12-19T13:00:00.000Z' });
    expect(again).toEqual({ ...first, duplicate: true });
    await engine.idle();
    const third = engine.submit(request);
    expect(third).toEqual({ contract_version: '1', job_id: first.job_id, state: 'complete', duplicate: true });
    await engine.idle();
    expect(executor.calls).toHaveLength(1);
  });

  it('refuses the same key with a different body', () => {
    const engine = engineWith(fakeExecutor());
    engine.start();
    const request = makeRequest();
    engine.submit(request);
    const err = refusal(() => engine.submit({ ...request, checks: [CHECK_A] }));
    expect(err.code).toBe('idempotency_conflict');
  });

  it('refuses checks off the allowlist, including a wrong version', () => {
    const engine = engineWith(fakeExecutor());
    engine.start();
    expect(refusal(() => engine.submit(makeRequest({ checks: [{ id: 'unknown-check', version: '1' }] }))).code).toBe('check_not_allowed');
    expect(refusal(() => engine.submit(makeRequest({ checks: [{ id: CHECK_A.id, version: '9' }] }))).code).toBe('check_not_allowed');
  });

  it('refuses the corrected input check when the worker offers only the old version', () => {
    const oldWorker = fakeExecutor();
    oldWorker.supportedChecks = () => [{ id: 'input-not-logged', version: '3' }];
    const engine = engineWith(oldWorker);
    engine.start();
    expect(CHECK_INPUT_NOT_LOGGED.version).toBe('4');
    expect(refusal(() => engine.submit(makeRequest({ checks: [CHECK_INPUT_NOT_LOGGED] }))).code).toBe('check_not_allowed');
    expect(oldWorker.calls).toHaveLength(0);
  });

  it('refuses a mode the executor does not run', () => {
    const engine = engineWith(fakeExecutor());
    engine.start();
    expect(refusal(() => engine.submit(makeRequest({ mode: 'live' }))).code).toBe('mode_not_supported');
  });

  it('refuses a request carrying an extra field such as a command', () => {
    const engine = engineWith(fakeExecutor());
    engine.start();
    const err = refusal(() => engine.submit({ ...makeRequest(), command: 'rm -rf /' }));
    expect(err.code).toBe('invalid_request');
    expect(err.message).toContain('command');
    expect(err.message).not.toContain('rm -rf');
  });

  it('refuses other contract versions and malformed bodies', () => {
    const engine = engineWith(fakeExecutor());
    engine.start();
    expect(refusal(() => engine.submit({ ...makeRequest(), contract_version: '2' })).code).toBe('unsupported_contract_version');
    expect(refusal(() => engine.submit('hello')).code).toBe('invalid_request');
    expect(refusal(() => engine.submit(null)).code).toBe('invalid_request');
    const big = refusal(() => engine.submit({ ...makeRequest(), source: { repository: 'x'.repeat(50_000) } }));
    expect(big.code).toBe('invalid_request');
    expect(big.message.length).toBeLessThan(500);
  });

  it('refuses submissions after stop', async () => {
    const engine = engineWith(fakeExecutor());
    engine.start();
    await engine.stop();
    expect(refusal(() => engine.submit(makeRequest())).code).toBe('internal');
  });
});

describe('lab engine: executor outcomes', () => {
  async function runWith(execute: (job: ReturnType<typeof makeRequest>) => Promise<unknown>, request = makeRequest()) {
    const executor = fakeExecutor((job) => execute(job) as Promise<CheckResultV1[]>);
    const engine = engineWith(executor);
    engine.start();
    const { job_id } = engine.submit(request);
    await engine.idle();
    return validStatus(engine, job_id);
  }

  it('fails a malformed result as internal, never complete', async () => {
    const status = await runWith(async (job) =>
      job.checks.map((c) => ({ ...passResult(c), outcome: 'pass', observations: [] })),
    );
    expect(status.state).toBe('failed');
    expect(status.failure?.code).toBe('internal');
    expect(status.failure?.message).toMatch(/invalid result/);
    expect(status.results).toBeNull();
  });

  it('fails too few results as internal', async () => {
    const status = await runWith(async (job) => [passResult(job.checks[0]!)]);
    expect(status.state).toBe('failed');
    expect(status.failure?.code).toBe('internal');
  });

  it('fails results in the wrong order as internal', async () => {
    const status = await runWith(async (job) => [...job.checks].reverse().map(passResult));
    expect(status.state).toBe('failed');
    expect(status.failure?.code).toBe('internal');
  });

  it('fails a non-array result as internal', async () => {
    const status = await runWith(async () => ({ ok: true }));
    expect(status.failure?.code).toBe('internal');
  });

  it('keeps the JobFailure code and message', async () => {
    const status = await runWith(async () => {
      throw new JobFailure('snapshot_missing', 'The snapshot is not in the lab.');
    });
    expect(status.state).toBe('failed');
    expect(status.failure).toEqual({ code: 'snapshot_missing', message: 'The snapshot is not in the lab.' });
  });

  it('hides the detail of an unexpected error', async () => {
    const status = await runWith(async () => {
      throw new Error('ENOENT /srv/secret/path at foo.ts:12');
    });
    expect(status.failure?.code).toBe('internal');
    expect(status.failure?.message).not.toContain('/srv');
  });

  it('fails a job that exceeds its timeout with code timeout', async () => {
    const executor = fakeExecutor(untilAborted);
    const engine = engineWith(executor, { jobTimeoutMs: 50 });
    engine.start();
    const { job_id } = engine.submit(makeRequest());
    await engine.idle();
    const status = validStatus(engine, job_id);
    expect(status.state).toBe('failed');
    expect(status.failure?.code).toBe('timeout');
  });

  it('records timeout even if the executor ignores the abort, and still runs one job at a time', async () => {
    const release = deferred<CheckResultV1[]>();
    let call = 0;
    const executor = fakeExecutor((job) => (++call === 1 ? release.promise : Promise.resolve(job.checks.map(passResult))));
    const engine = engineWith(executor, { jobTimeoutMs: 30 });
    engine.start();
    const first = engine.submit(makeRequest());
    const second = engine.submit(makeRequest());
    await waitFor(() => engine.status(first.job_id)?.state === 'failed');
    expect(engine.status(first.job_id)?.failure?.code).toBe('timeout');
    expect(engine.status(second.job_id)?.state).toBe('queued');
    expect(executor.calls).toHaveLength(1);
    release.resolve([]);
    await engine.idle();
    expect(engine.status(first.job_id)?.failure?.code).toBe('timeout');
    expect(engine.status(second.job_id)?.state).toBe('complete');
  });

  describe('a job that runs out of time after some of its checks were done', () => {
    const THREE = { checks: [CHECK_A, CHECK_B, CHECK_C] };
    const done = (status: JobStatusV1) => status.results?.map((r) => [r.check.id, r.outcome]);

    it('regression: keeps the results it was handed, and gives the other checks no verdict', async () => {
      const executor = fakeExecutor((job, ctx) => {
        ctx.onResult?.(0, passResult(job.checks[0]!));
        return untilAborted(job, ctx);
      });
      const engine = engineWith(executor, { jobTimeoutMs: 50 });
      engine.start();
      const { job_id } = engine.submit(makeRequest(THREE));
      await engine.idle();
      const status = validStatus(engine, job_id);
      expect(status).toMatchObject({ state: 'complete', failure: null, progress: { checks_done: 3, checks_total: 3 } });
      expect(done(status)).toEqual([['alpha-check', 'pass'], ['beta-check', 'error'], ['gamma-check', 'error']]);
      expect(status.results![1]).toMatchObject({ summary: 'The time for this check ran out, so it has no verdict.', observations: [] });
      expect(status.results![1]!.reason).toContain('time limit of 50 ms');
    });

    it('regression: keeps them also when the executor never settles', async () => {
      const release = deferred<CheckResultV1[]>();
      const executor = fakeExecutor((job, ctx) => {
        // The last one is ready only after the time was up, while the job is still being stopped.
        ctx.signal.addEventListener('abort', () => ctx.onResult?.(2, passResult(job.checks[2]!)));
        ctx.onResult?.(0, passResult(job.checks[0]!));
        return release.promise;
      });
      const engine = engineWith(executor, { jobTimeoutMs: 30 });
      engine.start();
      const { job_id } = engine.submit(makeRequest(THREE));
      await waitFor(() => engine.status(job_id)?.state === 'complete');
      expect(done(validStatus(engine, job_id))).toEqual([['alpha-check', 'pass'], ['beta-check', 'error'], ['gamma-check', 'pass']]);
      expect(engine.health().ok).toBe(false);
      release.resolve([]);
      await engine.idle();
      expect(done(validStatus(engine, job_id))).toEqual([['alpha-check', 'pass'], ['beta-check', 'error'], ['gamma-check', 'pass']]);
    });

    it('takes nothing that is not a valid result of the requested check', async () => {
      const executor = fakeExecutor((job, ctx) => {
        ctx.onResult?.(0, passResult(CHECK_B));
        ctx.onResult?.(1, { outcome: 'pass' } as unknown as CheckResultV1);
        ctx.onResult?.(7, passResult(CHECK_A));
        return untilAborted(job, ctx);
      });
      const engine = engineWith(executor, { jobTimeoutMs: 50 });
      engine.start();
      const { job_id } = engine.submit(makeRequest(THREE));
      await engine.idle();
      expect(validStatus(engine, job_id)).toMatchObject({ state: 'failed', failure: { code: 'timeout' }, results: null });
    });
  });

  it('runs one job at a time in acceptance order', async () => {
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const executor = fakeExecutor(async (job) => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(job.idempotency_key);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return job.checks.map(passResult);
    });
    const engine = engineWith(executor);
    engine.start();
    const keys = [0, 1, 2, 3].map((i) => `ordering-key-000000${i}`);
    for (const key of keys) engine.submit(makeRequest({ idempotency_key: key }));
    expect(engine.health().queued).toBe(4);
    await engine.idle();
    expect(order).toEqual(keys);
    expect(maxActive).toBe(1);
  });
});

describe('lab engine: a repeated submission after the worker changed what it offers', () => {
  async function upgraded(change: (executor: JobExecutor) => void) {
    const jobs = createMemoryJobStore();
    const request = makeRequest({ checks: [CHECK_A] });
    const before = engineWith(fakeExecutor(), { jobs });
    before.start();
    const accepted = before.submit(request);
    await before.idle();
    await before.stop();
    const executor = fakeExecutor();
    change(executor);
    const after = engineWith(executor, { jobs });
    after.start();
    return { after, executor, request, accepted };
  }

  it.each<[string, (executor: JobExecutor) => void, string]>([
    ['check version', (executor) => { executor.supportedChecks = () => [{ ...CHECK_A, version: '2' }]; }, 'check_not_allowed'],
    ['mode', (executor) => { Object.assign(executor, { modes: ['live'] }); }, 'mode_not_supported'],
  ])('returns the job it holds although it no longer offers the %s, and still refuses new ones', async (_what, change, code) => {
    const { after, executor, request, accepted } = await upgraded(change);
    expect(after.submit(request)).toMatchObject({ job_id: accepted.job_id, state: 'complete', duplicate: true });
    expect(validStatus(after, accepted.job_id).results).toHaveLength(1);
    expect(refusal(() => after.submit({ ...request, source: { ...request.source, commit_sha: 'c'.repeat(40) } })).code).toBe('idempotency_conflict');
    expect(refusal(() => after.submit(makeRequest({ checks: [CHECK_A] }))).code).toBe(code);
    await after.idle();
    expect((executor as ReturnType<typeof fakeExecutor>).calls).toEqual([]);
  });
});

describe('lab engine: restart recovery with the file store', () => {
  function fileEngine(dir: string, executor: JobExecutor, maxAttempts = 2) {
    return engineWith(executor, { jobs: createFileJobStore(dir, { logger: quietLogger }), maxAttempts });
  }

  it('re-queues an interrupted job with attempt 2 and completes it', async () => {
    const dir = tempDir();
    const a = fileEngine(dir, fakeExecutor(untilAborted));
    a.start();
    const { job_id } = a.submit(makeRequest());
    await waitFor(() => a.status(job_id)?.state === 'running');
    await a.stop();

    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, `${job_id}.json`), 'utf8'));
    expect(onDisk.state).toBe('running');

    const executorB = fakeExecutor();
    const b = fileEngine(dir, executorB);
    b.start();
    const requeued = validStatus(b, job_id);
    expect(requeued.attempt).toBe(2);
    await b.idle();
    const done = validStatus(b, job_id);
    expect(done.state).toBe('complete');
    expect(done.attempt).toBe(2);
    expect(executorB.calls).toHaveLength(1);
  });

  it('fails an interrupted job as worker_interrupted after max attempts', async () => {
    const dir = tempDir();
    const a = fileEngine(dir, fakeExecutor(untilAborted), 1);
    a.start();
    const { job_id } = a.submit(makeRequest());
    await waitFor(() => a.status(job_id)?.state === 'running');
    await a.stop();

    const executorB = fakeExecutor();
    const b = fileEngine(dir, executorB, 1);
    b.start();
    await b.idle();
    const status = validStatus(b, job_id);
    expect(status.state).toBe('failed');
    expect(status.failure?.code).toBe('worker_interrupted');
    expect(status.results).toBeNull();
    expect(executorB.calls).toHaveLength(0);
  });

  it('keeps the interrupted job ahead of jobs accepted after it', async () => {
    const dir = tempDir();
    const a = fileEngine(dir, fakeExecutor(untilAborted));
    a.start();
    const first = a.submit(makeRequest({ idempotency_key: 'restart-order-first' }));
    await waitFor(() => a.status(first.job_id)?.state === 'running');
    a.submit(makeRequest({ idempotency_key: 'restart-order-second' }));
    await a.stop();

    const executorB = fakeExecutor();
    const b = fileEngine(dir, executorB);
    b.start();
    await b.idle();
    expect(executorB.calls.map((c) => c.idempotency_key)).toEqual(['restart-order-first', 'restart-order-second']);
  });

  it('keeps a completed job readable and unchanged after restart, and still detects duplicates', async () => {
    const dir = tempDir();
    const a = fileEngine(dir, fakeExecutor());
    a.start();
    const request = makeRequest();
    const { job_id } = a.submit(request);
    await a.idle();
    const before = validStatus(a, job_id);
    await a.stop();

    const executorB = fakeExecutor();
    const b = fileEngine(dir, executorB);
    b.start();
    expect(validStatus(b, job_id)).toEqual(before);
    expect(b.submit(request)).toEqual({ contract_version: '1', job_id, state: 'complete', duplicate: true });
    await b.idle();
    expect(executorB.calls).toHaveLength(0);
  });

  it('skips corrupt and unexpected files when loading', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'job_abcdefghjk.json'), '{not json');
    fs.writeFileSync(path.join(dir, 'job_bbbbbbbbbb.json'), JSON.stringify({ format: 1, job_id: 'job_bbbbbbbbbb' }));
    fs.writeFileSync(path.join(dir, 'notes.json'), '{}');
    const warnings: string[] = [];
    const store = createFileJobStore(dir, { logger: { warn: (m) => warnings.push(m) } });
    expect(store.list()).toEqual([]);
    expect(warnings).toHaveLength(3);
  });

  it('writes one file per job and leaves no temp files', async () => {
    const dir = tempDir();
    const a = fileEngine(dir, fakeExecutor());
    a.start();
    const { job_id } = a.submit(makeRequest());
    await a.idle();
    expect(fs.readdirSync(dir)).toEqual([`${job_id}.json`]);
  });
});
