import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { createHttpLabAdapter, createInProcessLabAdapter } from '../../src/lab/adapters.ts';
import type { LabModelsV1, ModelState } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { modelStates } from '../../src/lab/executors/common.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { LabEngine, SourceReviewer } from '../../src/lab/ports.ts';
import type { TrafficWriter } from '../../src/lab/traffic.ts';
import { createWorkerServer } from '../../src/lab/worker-server.ts';
import { fakeExecutor, makeRequest, quietLogger, untilAborted, waitFor } from './helpers.ts';

const SECRET = 'example-shared-secret-not-real-0000000000';
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const saying = (state: ModelState): LabModelsV1['checks'] => [{ check: CHECK_MODEL_SOURCE_REVIEW, state }];

function engineWith(executor: ReturnType<typeof fakeExecutor>, at = { ms: 0 }): LabEngine {
  const engine = createLabEngine({ executor, jobs: createMemoryJobStore(), workerId: 'lab-test', maxAttempts: 2, jobTimeoutMs: 60_000, clock: { now: () => new Date(1_766_000_000_000 + at.ms) }, logger: quietLogger });
  cleanups.push(() => engine.stop());
  engine.start();
  return engine;
}

describe('what a lab says of its models', () => {
  it('needs an answer for every writer, and tells a model that is down from none at all', async () => {
    const writer = (up: boolean): TrafficWriter => ({ model: 'm', write: async () => '', available: async () => up });
    const reviewer = Object.assign((async () => Promise.reject(new Error('not used'))) as SourceReviewer, { available: async () => true });
    const input = (state: ModelState) => ({ check: CHECK_INPUT_NOT_LOGGED, state });
    const review = (state: ModelState) => ({ check: CHECK_MODEL_SOURCE_REVIEW, state });
    expect(await modelStates([], null)).toEqual([input('not_configured'), review('not_configured')]);
    expect(await modelStates([writer(true), writer(true)], reviewer)).toEqual([input('available'), review('available')]);
    expect(await modelStates([writer(true), writer(false)], null)).toEqual([input('unavailable'), review('not_configured')]);
    // A writer that cannot say leaves its check out.
    expect(await modelStates([{ model: 'm', write: async () => '' }], null)).toEqual([review('not_configured')]);
  });

  it('asks again only after a while, and says nothing when asking fails', async () => {
    const executor = fakeExecutor();
    let asked = 0;
    executor.modelStates = async () => (++asked === 1 ? saying('available') : Promise.reject(new Error('broken')));
    const at = { ms: 0 };
    const engine = engineWith(executor, at);
    expect((await Promise.all([engine.models(), engine.models()])).map((m) => m.checks)).toEqual([saying('available'), saying('available')]);
    at.ms = 4_000;
    await engine.models();
    expect(asked).toBe(1);
    at.ms = 6_000;
    expect((await engine.models()).checks).toEqual([]);
  });

  it('calls a silent model busy, not down, while a review waits for its reply', async () => {
    const executor = fakeExecutor((job, ctx) => {
      ctx.onModelUsage?.([
        { model: 'm', context_tokens: null, calls: 0, calls_without_usage: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_input_tokens: null, reasoning_tokens: null, largest_prompt_tokens: 0, in_flight: { prompt_tokens_estimate: 5, started_at: '2026-12-25T10:00:00.000Z' } },
      ]);
      return untilAborted(job, ctx);
    });
    executor.modelStates = async () => saying('unavailable');
    const engine = engineWith(executor);
    expect((await engine.models()).checks).toEqual(saying('unavailable'));
    engine.submit(makeRequest());
    await waitFor(() => executor.calls.length === 1);
    expect((await engine.models()).checks).toEqual(saying('busy'));
  });

  it('comes over HTTP with the shared secret, and is null from a worker that has no such route', async () => {
    const executor = fakeExecutor();
    executor.modelStates = async () => saying('available');
    const engine = engineWith(executor);
    const server = createWorkerServer({ engine, sharedSecret: SECRET });
    await server.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(() => server.close());
    const baseUrl = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    const adapter = (sharedSecret: string, doFetch?: typeof fetch) => createHttpLabAdapter({ baseUrl, sharedSecret, timeoutMs: 2000, ...(doFetch ? { fetch: doFetch } : {}) });
    const want = { contract_version: '1', checks: saying('available') };
    expect(await adapter(SECRET).models!()).toEqual(want);
    expect(await createInProcessLabAdapter(engine).models!()).toEqual(want);
    expect(await adapter('wrong-secret-value').models!()).toBeNull();

    const older: typeof fetch = async () => Response.json({ error: { code: 'not_found', message: 'No such route.' } }, { status: 404 });
    expect(await adapter(SECRET, older).models!()).toBeNull();
    const down: typeof fetch = async () => Promise.reject(new Error('down'));
    expect(await adapter(SECRET, down).models!()).toBeNull();
    // Whether it installs packages comes along when the executor says so.
    executor.installsPackages = true;
    expect(await adapter(SECRET).models!()).toEqual({ ...want, installs_packages: true });
    // A later worker may say more than this website knows.
    const later: typeof fetch = async () => Response.json({ ...want, extra: 1, checks: [{ ...want.checks[0], since: 'x' }] });
    expect(await adapter(SECRET, later).models!()).toEqual(want);
  });
});
