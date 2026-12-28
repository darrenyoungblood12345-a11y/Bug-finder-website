import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { fixedClock } from '../../src/core/clock.ts';
import { createHttpLabAdapter } from '../../src/lab/adapters.ts';
import { checkResultSchema, jobStatusSchema } from '../../src/lab/contract.ts';
import type { CheckRef, CheckResultV1, JobRequestV1, ModelUsageV1, SourceCoverageV1 } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import { createWorkerServer } from '../../src/lab/worker-server.ts';
import { CHECK_A, CHECK_B, SECRET, deferred, fakeExecutor, makeRequest, passResult, quietLogger, waitFor } from './helpers.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const COVERAGE: SourceCoverageV1 = { complete: false, unreviewed_paths: ['src/big.js'], indeterminate: false };

function sourceResult(check: CheckRef): CheckResultV1 {
  return { check: { ...check }, kind: 'source_review', outcome: 'nothing_flagged', summary: 'Nothing flagged.', reason: null, observations: [], duration_ms: 1, coverage: COVERAGE };
}

/**
 * The status schema of a website from before results carried coverage. The keys are written
 * out, not derived, so any field added to a result later is refused here as well.
 */
const shape = checkResultSchema.shape;
const oldResultSchema = z.strictObject({
  check: shape.check,
  kind: shape.kind,
  outcome: shape.outcome,
  summary: shape.summary,
  reason: shape.reason,
  observations: shape.observations,
  duration_ms: shape.duration_ms,
});
const status = jobStatusSchema.shape;
const oldStatusSchema = z.strictObject({
  contract_version: status.contract_version,
  job_id: status.job_id,
  idempotency_key: status.idempotency_key,
  mode: status.mode,
  state: status.state,
  attempt: status.attempt,
  max_attempts: status.max_attempts,
  source: status.source,
  checks_requested: status.checks_requested,
  progress: status.progress,
  results: z.array(oldResultSchema).nullable(),
  failure: status.failure,
  accepted_at: status.accepted_at,
  started_at: status.started_at,
  finished_at: status.finished_at,
  lab: status.lab,
});

const USAGE: ModelUsageV1 = {
  model: 'local-model',
  context_tokens: 8192,
  calls: 1,
  calls_without_usage: 0,
  input_tokens: 100,
  output_tokens: 20,
  total_tokens: 120,
  cached_input_tokens: null,
  reasoning_tokens: null,
  largest_prompt_tokens: 100,
  in_flight: null,
};
const WAITING: ModelUsageV1 = { ...USAGE, in_flight: { prompt_tokens_estimate: 90, started_at: '2026-12-19T12:00:01.000Z' } };

/** A current worker with one finished job (still running while `hold` is open): an assertion and a source review with coverage. */
async function finishedJob(hold?: Promise<void>) {
  const engine = createLabEngine({
    executor: fakeExecutor(async (_job, ctx) => {
      ctx.onModelUsage?.([WAITING]);
      await hold;
      ctx.onModelUsage?.([USAGE]);
      return [passResult(CHECK_A), sourceResult(CHECK_B)];
    }),
    jobs: createMemoryJobStore(),
    workerId: 'lab-test',
    maxAttempts: 2,
    jobTimeoutMs: 5000,
    clock: fixedClock(),
    logger: quietLogger,
  });
  engine.start();
  const app = createWorkerServer({ engine, sharedSecret: SECRET });
  await app.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(async () => {
    await app.close();
    await engine.stop();
  });
  const request: JobRequestV1 = makeRequest();
  const { job_id: jobId } = engine.submit(request);
  if (hold) await waitFor(() => engine.status(jobId)?.model_usage !== undefined);
  else await engine.idle();
  const get = async (headers: Record<string, string> = {}) => {
    const res = await app.inject({ method: 'GET', url: `/v1/jobs/${jobId}`, headers: { authorization: `Bearer ${SECRET}`, accept: 'application/json', ...headers } });
    expect(res.statusCode).toBe(200);
    return res.json();
  };
  return { engine, jobId, get, baseUrl: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` };
}

describe('website and worker on different releases: source review coverage', () => {
  it('older website, current worker: the status holds only what the older website can read', async () => {
    const { get, engine, jobId } = await finishedJob();
    const body = await get();
    const parsed = oldStatusSchema.safeParse(body);
    expect(parsed.error?.issues ?? []).toEqual([]);
    expect(body.results.map((r: CheckResultV1) => r.outcome)).toEqual(['pass', 'nothing_flagged']);
    // Leaving it out of one answer does not lose it for a website upgraded a moment later.
    expect(engine.status(jobId)?.results?.[1]?.coverage).toEqual(COVERAGE);
    expect((await get({ 'x-lab-result-fields': 'coverage' })).results[1].coverage).toEqual(COVERAGE);
  });

  it('a reader that names only fields this worker does not have gets the original shape', async () => {
    const { get } = await finishedJob();
    expect(oldStatusSchema.safeParse(await get({ 'x-lab-result-fields': 'something-else' })).success).toBe(true);
    expect((await get({ 'x-lab-result-fields': 'something-else, Coverage' })).results[1].coverage).toEqual(COVERAGE);
  });

  it('current website, current worker: coverage arrives', async () => {
    const { baseUrl, jobId } = await finishedJob();
    const lab = createHttpLabAdapter({ baseUrl, sharedSecret: SECRET, timeoutMs: 2000 });
    expect((await lab.status(jobId))?.results?.[1]?.coverage).toEqual(COVERAGE);
  });

  it('current website, older worker: a result without coverage is read, and coverage stays unknown', async () => {
    const { get, jobId } = await finishedJob();
    const older = oldStatusSchema.parse(await get());
    const lab = createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 500, fetch: async () => Response.json(older) });
    const status = await lab.status(jobId);
    expect(status?.state).toBe('complete');
    expect(status?.results?.[1]?.coverage).toBeUndefined();
  });

  it('current website, a worker that sends coverage without being asked: it is read', async () => {
    const { engine, jobId } = await finishedJob();
    const always = engine.status(jobId);
    const lab = createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 500, fetch: async () => Response.json(always) });
    expect((await lab.status(jobId))?.results?.[1]?.coverage).toEqual(COVERAGE);
  });
});

describe('website and worker on different releases: what a request may carry', () => {
  /** The health schema of a website from before the worker named the request fields it can read. */
  const oldHealthSchema = z.strictObject({ contract_version: z.literal('1'), ok: z.boolean(), worker_id: z.string(), runner: z.string(), checks: z.array(z.unknown()), queued: z.number(), running: z.number(), detail: z.string().nullable() });
  const health = async (baseUrl: string, headers: Record<string, string> = {}) => (await fetch(`${baseUrl}/v1/health`, { headers: { authorization: `Bearer ${SECRET}`, ...headers } })).json();

  it('older website, current worker: the health holds only what it can read', async () => {
    const { baseUrl } = await finishedJob();
    for (const fields of ['', 'coverage,model_usage,jobs_ahead']) expect(oldHealthSchema.safeParse(await health(baseUrl, { 'x-lab-result-fields': fields })).error?.issues ?? []).toEqual([]);
  });

  it('current website, current worker: the worker says that it can read earlier findings', async () => {
    const { baseUrl } = await finishedJob();
    const answer = await createHttpLabAdapter({ baseUrl, sharedSecret: SECRET, timeoutMs: 2000 }).health();
    expect(answer).toMatchObject({ online: true, health: { request_fields: ['earlier_findings'] } });
  });

  it('current website, older worker: a health without the names is read, and says nothing of the kind', async () => {
    const { baseUrl } = await finishedJob();
    const older = oldHealthSchema.parse(await health(baseUrl));
    const answer = await createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 500, fetch: async () => Response.json(older) }).health();
    expect(answer.online).toBe(true);
    expect(answer).not.toHaveProperty('health.request_fields');
  });
});

describe('website and worker on different releases: model usage of the job', () => {
  const adapter = (answer: unknown) => createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 500, fetch: async () => Response.json(answer) });

  it('older website, current worker: withheld while the job runs and when it is finished', async () => {
    const hold = deferred();
    const { get, engine } = await finishedJob(hold.promise);
    // Also from a website that knows coverage only: the release just before this field.
    const olderWebsites: Array<Record<string, string>> = [{}, { 'x-lab-result-fields': 'coverage' }];
    for (const headers of olderWebsites) {
      const body = await get(headers);
      expect(body.state).toBe('running');
      expect(oldStatusSchema.safeParse(body).error?.issues ?? []).toEqual([]);
    }
    expect((await get({ 'x-lab-result-fields': 'coverage,model_usage' })).model_usage).toEqual([WAITING]);
    hold.resolve();
    await engine.idle();
    expect(oldStatusSchema.safeParse(await get()).error?.issues ?? []).toEqual([]);
    const known = await get({ 'x-lab-result-fields': 'coverage' });
    expect(known).not.toHaveProperty('model_usage');
    expect(known.results[1].coverage).toEqual(COVERAGE);
  });

  it('current website, current worker: it arrives over HTTP, live and at the end', async () => {
    const hold = deferred();
    const { baseUrl, jobId, engine } = await finishedJob(hold.promise);
    const lab = createHttpLabAdapter({ baseUrl, sharedSecret: SECRET, timeoutMs: 2000 });
    expect((await lab.status(jobId))?.model_usage).toEqual([WAITING]);
    hold.resolve();
    await engine.idle();
    const done = await lab.status(jobId);
    expect(done?.model_usage).toEqual([USAGE]);
    expect(done?.results?.[1]?.coverage).toEqual(COVERAGE);
  });

  it('current website, older worker: a status without it is read, and it stays unreported', async () => {
    const { get, jobId } = await finishedJob();
    const status = await adapter(oldStatusSchema.parse(await get())).status(jobId);
    expect(status?.state).toBe('complete');
    expect(status).not.toHaveProperty('model_usage');
  });
});
