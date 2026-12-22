import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { fixedClock } from '../../src/core/clock.ts';
import { createHttpLabAdapter } from '../../src/lab/adapters.ts';
import { checkResultSchema, jobStatusSchema } from '../../src/lab/contract.ts';
import type { CheckRef, CheckResultV1, JobRequestV1, SourceCoverageV1 } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import { createWorkerServer } from '../../src/lab/worker-server.ts';
import { CHECK_A, CHECK_B, SECRET, fakeExecutor, makeRequest, passResult, quietLogger } from './helpers.ts';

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
const oldStatusSchema = z.strictObject({ ...jobStatusSchema.shape, results: z.array(oldResultSchema).nullable() });

/** A current worker with one finished job: an assertion and a source review with coverage. */
async function finishedJob() {
  const engine = createLabEngine({
    executor: fakeExecutor(async () => [passResult(CHECK_A), sourceResult(CHECK_B)]),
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
  await engine.idle();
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
