import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const entry = fileURLToPath(new URL('../../src/server.ts', import.meta.url));
const host = '127.0.0.1';
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Result = { code: number | null; signal: NodeJS.Signals | null };
type Running = { child: ChildProcess; exit: Promise<Result>; output: () => string };

function start(port: number, dir: string): Running {
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    env: {
      APP_MODE: 'fixture', HOST: host, PORT: String(port), DATA_DIR: dir,
      PUBLIC_BASE_URL: `http://${host}:${port}`,
      TMPDIR: dir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout!.on('data', (data: Buffer) => { log += data.toString(); });
  child.stderr!.on('data', (data: Buffer) => { log += data.toString(); });
  const exit = new Promise<Result>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, exit, output: () => log };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function stop(process: Running): Promise<Result> {
  if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGTERM');
  try {
    return await withTimeout(process.exit, 5000, `Child did not stop: ${process.output()}`);
  } catch (error) {
    process.child.kill('SIGKILL');
    await withTimeout(process.exit, 5000, 'Child did not exit after SIGKILL');
    throw error;
  }
}

async function reservePort(): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  return { server, port: address.port };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function ready(process: Running): Promise<Result | null> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (process.output().includes('Bug Finder listening on ')) return null;
    const result = await Promise.race([process.exit, delay(50).then(() => null)]);
    if (result) return result;
  }
  throw new Error(`Timed out waiting for server startup: ${process.output()}`);
}

function request(base: string, route: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${base}${route}`, { ...init, redirect: 'manual', signal: AbortSignal.timeout(3000) });
}

function cookie(response: Response, name: string): string {
  const found = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  if (!found) throw new Error(`Missing ${name} cookie`);
  return found.split(';')[0]!;
}

describe('fixture website process', () => {
  it('serves health, signs in with CSRF, serves the authenticated API, and terminates', async () => {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major! < 22 || (major === 22 && minor! < 18)) {
      throw new Error(`This process test requires Node >=22.18 with native TypeScript support; running ${process.version}`);
    }
    const dir = await mkdtemp(path.join(tmpdir(), 'fixture-process-'));
    let running: Running | undefined;
    try {
      let port = 0;
      // Closing a reservation before the child listens has a race. Retry only a confirmed collision.
      for (let attempt = 0; attempt < 5; attempt++) {
        const reservation = await reservePort();
        port = reservation.port;
        await closeServer(reservation.server);
        running = start(port, dir);
        const result = await ready(running);
        if (!result) break;
        if (!running.output().includes('EADDRINUSE') || attempt === 4) {
          throw new Error(`Server exited during startup (${JSON.stringify(result)}): ${running.output()}`);
        }
        running = undefined;
      }
      if (!running) throw new Error('Could not start fixture server');
      const base = `http://${host}:${port}`;
      const health = await request(base, '/healthz');
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true, mode: 'fixture' });
      expect((await request(base, '/api/v1/projects')).status).toBe(401);
      const page = await request(base, '/');
      expect(page.status).toBe(200);
      const html = await page.text();
      const token = html.match(/name="_csrf" value="([^"]+)"/)?.[1];
      expect(token).toBeTruthy();
      const csrfCookie = cookie(page, 'bf_signin_csrf');
      const form = (csrf: string) => new URLSearchParams({ login: 'fixture-alex', _csrf: csrf });
      const rejected = await request(base, '/auth/fixture', {
        method: 'POST', headers: { cookie: csrfCookie }, body: form('incorrect'),
      });
      expect(rejected.status).toBe(403);
      const signedIn = await request(base, '/auth/fixture', {
        method: 'POST', headers: { cookie: csrfCookie }, body: form(token!),
      });
      expect(signedIn.status).toBe(303);
      expect(signedIn.headers.get('location')).toBe('/projects');
      const session = signedIn.headers.getSetCookie().find((value) => /^(?:__Host-)?bf_session=/.test(value));
      expect(session).toBeTruthy();
      const projects = await request(base, '/api/v1/projects', { headers: { cookie: session!.split(';')[0]! } });
      expect(projects.status).toBe(200);
      expect(await projects.json()).toEqual({ projects: [] });
      const exit = await stop(running);
      if (process.platform === 'win32') {
        // Node forcibly terminates children for SIGTERM on Windows; no handler runs.
        expect(exit).toEqual({ code: null, signal: 'SIGTERM' });
      } else {
        expect(exit).toEqual({ code: 0, signal: null });
        expect(running.output()).toContain('Received SIGTERM, shutting down');
      }
      await expect(request(base, '/healthz')).rejects.toThrow();
    } finally {
      try {
        if (running) await stop(running);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }, 40_000);

  it('exits nonzero when its loopback port is already occupied', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'fixture-process-'));
    let reservation: Awaited<ReturnType<typeof reservePort>> | undefined;
    let running: Running | undefined;
    try {
      reservation = await reservePort();
      running = start(reservation.port, dir);
      const result = await withTimeout(running.exit, 10_000, `Occupied-port child did not exit: ${running.output()}`);
      expect(result.signal).toBeNull();
      expect(result.code).not.toBe(0);
      expect(running.output()).toContain('EADDRINUSE');
      expect(running.output()).toContain(`Could not listen on port ${reservation.port}`);
    } finally {
      try {
        if (running) await stop(running);
      } finally {
        try {
          if (reservation) await closeServer(reservation.server);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    }
  }, 20_000);
});
