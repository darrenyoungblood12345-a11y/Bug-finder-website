import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import { createWorkerServer } from '../../src/lab/worker-server.ts';
import { createHttpLabAdapter, createInProcessLabAdapter } from '../../src/lab/adapters.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import { LabRejectedError, LabUnavailableError } from '../../src/core/errors.ts';
import { fixedClock } from '../../src/core/clock.ts';
import { CHECK_A, SECRET, fakeExecutor, makeRequest, quietLogger } from './helpers.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function startWorker(): Promise<{ app: FastifyInstance; engine: LabEngine; baseUrl: string }> {
  const engine = createLabEngine({
    executor: fakeExecutor(),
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
  const { port } = app.server.address() as AddressInfo;
  return { app, engine, baseUrl: `http://127.0.0.1:${port}` };
}

async function rejection(p: Promise<unknown>): Promise<LabRejectedError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof LabRejectedError) return err;
    throw err;
  }
  throw new Error('expected LabRejectedError');
}

async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

describe('worker server + HTTP adapter', () => {
  it('submits, deduplicates, reports status and health', async () => {
    const { engine, baseUrl } = await startWorker();
    const lab = createHttpLabAdapter({ baseUrl, sharedSecret: SECRET, timeoutMs: 2000 });
    const request = makeRequest();

    const accepted = await lab.submit(request);
    expect(accepted.duplicate).toBe(false);
    const dup = await lab.submit(request);
    expect(dup).toMatchObject({ job_id: accepted.job_id, duplicate: true });

    await engine.idle();
    const status = await lab.status(accepted.job_id);
    expect(status?.state).toBe('complete');
    expect(status?.results).toHaveLength(2);

    expect(await lab.status('job_abcdefghjk')).toBeNull();

    const health = await lab.health();
    expect(health.online).toBe(true);
    if (health.online) expect(health.health.worker_id).toBe('lab-test');
  });

  it('maps contract errors to rejections with the lab code', async () => {
    const { baseUrl } = await startWorker();
    const lab = createHttpLabAdapter({ baseUrl, sharedSecret: SECRET, timeoutMs: 2000 });
    const request = makeRequest();
    await lab.submit(request);
    expect((await rejection(lab.submit({ ...request, checks: [CHECK_A] }))).labCode).toBe('idempotency_conflict');
    expect((await rejection(lab.submit(makeRequest({ checks: [{ id: 'nope-check', version: '1' }] })))).labCode).toBe('check_not_allowed');
    expect((await rejection(lab.submit(makeRequest({ mode: 'live' })))).labCode).toBe('mode_not_supported');
    expect((await rejection(lab.submit({ ...makeRequest(), command: 'id' } as never))).labCode).toBe('invalid_request');
  });

  it('answers HTTP status codes from the contract', async () => {
    const { app } = await startWorker();
    const auth = { authorization: `Bearer ${SECRET}` };
    const request = makeRequest();
    const first = await app.inject({ method: 'POST', url: '/v1/jobs', headers: auth, payload: request });
    expect(first.statusCode).toBe(202);
    const second = await app.inject({ method: 'POST', url: '/v1/jobs', headers: auth, payload: request });
    expect(second.statusCode).toBe(200);
    const conflict = await app.inject({ method: 'POST', url: '/v1/jobs', headers: auth, payload: { ...request, checks: [CHECK_A] } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ error: { code: 'idempotency_conflict' } });
    const missing = await app.inject({ method: 'GET', url: '/v1/jobs/job_abcdefghjk', headers: auth });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'not_found' } });
    const unknown = await app.inject({ method: 'GET', url: '/v1/elsewhere', headers: auth });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: { code: 'not_found' } });
    const badJson = await app.inject({ method: 'POST', url: '/v1/jobs', headers: { ...auth, 'content-type': 'application/json' }, payload: '{oops' });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json()).toMatchObject({ error: { code: 'invalid_request' } });
    expect(badJson.body).not.toMatch(/at .*\.(ts|js)/);
    const tooBig = await app.inject({
      method: 'POST',
      url: '/v1/jobs',
      headers: { ...auth, 'content-type': 'application/json' },
      payload: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }),
    });
    expect(tooBig.statusCode).toBe(413);
    expect(tooBig.json()).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('requires the bearer secret on every route', async () => {
    const { app, baseUrl } = await startWorker();
    for (const url of ['/v1/health', '/v1/jobs/job_abcdefghjk', '/v1/elsewhere']) {
      const res = await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer wrong' } });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } });
    }
    const none = await app.inject({ method: 'POST', url: '/v1/jobs', payload: makeRequest() });
    expect(none.statusCode).toBe(401);

    const lab = createHttpLabAdapter({ baseUrl, sharedSecret: 'wrong-secret-value', timeoutMs: 2000 });
    expect((await rejection(lab.submit(makeRequest()))).labCode).toBe('unauthorized');
    expect((await rejection(lab.status('job_abcdefghjk'))).labCode).toBe('unauthorized');
    const health = await lab.health();
    expect(health.online).toBe(false);
    if (!health.online) expect(health.detail).not.toContain('wrong-secret-value');
  });

  it('reports a missing worker as unavailable', async () => {
    const port = await unusedPort();
    const lab = createHttpLabAdapter({ baseUrl: `http://127.0.0.1:${port}`, sharedSecret: SECRET, timeoutMs: 1000 });
    await expect(lab.submit(makeRequest())).rejects.toBeInstanceOf(LabUnavailableError);
    await expect(lab.status('job_abcdefghjk')).rejects.toBeInstanceOf(LabUnavailableError);
    const health = await lab.health();
    expect(health.online).toBe(false);
    if (!health.online) expect(health.detail).not.toContain(SECRET);
  });

  it('treats a timeout and 5xx as unavailable', async () => {
    const hanging: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
    const slow = createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 50, fetch: hanging });
    await expect(slow.submit(makeRequest())).rejects.toBeInstanceOf(LabUnavailableError);

    const failing: typeof fetch = async () => new Response('{"error":{"code":"internal","message":"x"}}', { status: 503 });
    const down = createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 50, fetch: failing });
    await expect(down.status('job_abcdefghjk')).rejects.toBeInstanceOf(LabUnavailableError);
    expect((await down.health()).online).toBe(false);
  });

  it('rejects response bodies that do not match the contract', async () => {
    const bogus: typeof fetch = async () =>
      new Response(JSON.stringify({ contract_version: '1', job_id: 'job_abcdefghjk', state: 'complete' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const lab = createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 500, fetch: bogus });
    expect((await rejection(lab.status('job_abcdefghjk'))).labCode).toBe('invalid_response');
    expect((await rejection(lab.submit(makeRequest()))).labCode).toBe('invalid_response');
    const health = await lab.health();
    expect(health.online).toBe(false);

    const html: typeof fetch = async () => new Response('<html>not found</html>', { status: 404 });
    const proxy = createHttpLabAdapter({ baseUrl: 'http://lab.example.com', sharedSecret: SECRET, timeoutMs: 500, fetch: html });
    expect((await rejection(proxy.status('job_abcdefghjk'))).labCode).toBe('invalid_response');
  });

  it('forwards to app.inject through a fetch shim and keeps a base path', async () => {
    const { app } = await startWorker();
    const seen: string[] = [];
    const shim: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      seen.push(url.pathname);
      const res = await app.inject({
        method: (init?.method ?? 'GET') as 'GET' | 'POST',
        url: url.pathname.replace(/^\/lab/, ''),
        headers: init?.headers as Record<string, string>,
        payload: init?.body as string | undefined,
      });
      return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
    };
    const lab = createHttpLabAdapter({ baseUrl: 'http://lab.example.com/lab/', sharedSecret: SECRET, timeoutMs: 500, fetch: shim });
    const accepted = await lab.submit(makeRequest());
    expect(await lab.status(accepted.job_id)).not.toBeNull();
    expect(seen).toEqual(['/lab/v1/jobs', `/lab/v1/jobs/${accepted.job_id}`]);
  });
});

describe('in-process adapter', () => {
  it('wraps the engine and maps contract errors', async () => {
    const engine = createLabEngine({
      executor: fakeExecutor(),
      jobs: createMemoryJobStore(),
      workerId: 'lab-test',
      maxAttempts: 2,
      jobTimeoutMs: 5000,
      logger: quietLogger,
    });
    engine.start();
    cleanups.push(() => engine.stop());
    const lab = createInProcessLabAdapter(engine);
    const request = makeRequest();
    const accepted = await lab.submit(request);
    expect((await lab.submit(request)).duplicate).toBe(true);
    await engine.idle();
    expect((await lab.status(accepted.job_id))?.state).toBe('complete');
    expect(await lab.status('job_abcdefghjk')).toBeNull();
    expect((await lab.health()).online).toBe(true);
    const err = await rejection(lab.submit(makeRequest({ mode: 'live' })));
    expect(err.labCode).toBe('mode_not_supported');
  });
});
