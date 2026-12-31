import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { inputPlanProblem, runInputProbe, wrongPasswordFor } from '../../lab-probe/probe.mjs';
import { parseInputProbeOutput } from '../../src/lab/checks/input-logging.ts';

const SESSION = 'SessionValue-never-reported-0123456789';
const SIGN_IN = { path: '/login', usernameField: 'user', passwordField: 'pass' };

let server: Server | null = null;
const temps: string[] = [];

interface Seen {
  method: string;
  url: string;
  cookie: string | null;
  contentType: string | null;
  body: string;
}

async function serve(answer: (seen: Seen, res: ServerResponse) => void): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const entry = { method: req.method ?? '', url: req.url ?? '', cookie: req.headers.cookie ?? null, contentType: req.headers['content-type'] ?? null, body };
      if (entry.method === 'POST') seen.push(entry);
      if (entry.method === 'GET') return void res.end('ok');
      answer(entry, res);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Signs in on /login with the right password, accepts /notes with the session cookie, and answers 404 elsewhere. */
function notesApp(seen: Seen, res: ServerResponse): void {
  if (seen.url === '/login') {
    if (!/pass=(synthetic|cli)-pass$/.test(seen.body)) {
      res.statusCode = 401;
      return void res.end();
    }
    res.statusCode = 302;
    res.setHeader('Set-Cookie', [`sid=${SESSION}; Path=/; HttpOnly`, 'theme=dark; Path=/']);
    return void res.end();
  }
  if (seen.url === '/notes') {
    res.statusCode = seen.cookie?.includes(`sid=${SESSION}`) ? 303 : 401;
    return void res.end();
  }
  res.statusCode = 404;
  res.end();
}

describe('runInputProbe', () => {
  it('signs in with the declared fields, then posts every submission as a form with the session cookie', async () => {
    const { baseUrl, seen } = await serve(notesApp);
    const result = await runInputProbe({
      baseUrl,
      username: 'synthetic-user',
      password: 'synthetic-pass',
      signIn: SIGN_IN,
      submissions: [
        { path: '/notes', fields: { title: 'Lunch & plans', body: 'Café at 12 ref bfm-0123456789abcdef' } },
        { path: '/missing', fields: { body: 'second' } },
      ],
      startupTimeoutMs: 2000,
      requestTimeoutMs: 2000,
    });
    expect(result).toEqual({
      reachable: true,
      signIn: { status: 302, cookieCount: 2, cookieNames: expect.any(Array) },
      signInSentAt: expect.any(Number),
      session: { target: 'root', withCookies: 200, withoutCookies: 200 },
      control: { status: 401, toSignIn: false },
      controlSignedIn: { status: 303, toSignIn: false },
      // Refused without a cookie: what a request without one got is what this attempt gets.
      wrongPassword: { status: 401, sameCookies: false, page: 200, post: { status: 401, toSignIn: false } },
      signedInAgain: { status: 302, page: 200, post: { status: 303, toSignIn: false } },
      submissions: [
        { status: 303, toSignIn: false, redirect: 'outside' },
        { status: 404, toSignIn: false },
      ],
      error: null,
    });
    expect(seen[0]).toMatchObject({ url: '/login', body: 'user=synthetic-user&pass=synthetic-pass', contentType: 'application/x-www-form-urlencoded' });
    // The control post: the first route, without the cookies, with a fixed value and no marker.
    expect(seen[1]).toMatchObject({ url: '/notes', cookie: null, body: 'title=lab+control+request+1&body=lab+control+request+1' });
    expect(seen[2]?.cookie).toBe(`sid=${SESSION}; theme=dark`);
    expect(new URLSearchParams(seen[2]!.body).get('body')).toBe('Café at 12 ref bfm-0123456789abcdef');
    // After the submissions the same post with the cookies, then the sign-in once more with another
    // password and no cookie, and with the right one again.
    expect(seen).toHaveLength(8);
    expect(seen[4]).toMatchObject({ url: '/notes', cookie: `sid=${SESSION}; theme=dark`, body: 'title=lab+control+request+2&body=lab+control+request+2' });
    expect(seen[5]).toMatchObject({ url: '/login', cookie: null, body: `user=synthetic-user&pass=${wrongPasswordFor('synthetic-pass')}` });
    expect(seen[6]).toMatchObject({ url: '/login', cookie: null, body: 'user=synthetic-user&pass=synthetic-pass' });
    expect(seen[7]).toMatchObject({ url: '/notes', cookie: `sid=${SESSION}; theme=dark`, body: 'title=lab+control+request+4&body=lab+control+request+4' });
    expect(JSON.stringify(result)).not.toContain(SESSION);
    expect(JSON.stringify(result)).not.toContain(wrongPasswordFor('synthetic-pass'));
  });

  it('makes no submission when the sign-in is refused', async () => {
    const { baseUrl, seen } = await serve((_, res) => {
      res.statusCode = 401;
      res.end();
    });
    const result = await runInputProbe({ baseUrl, username: 'u', password: 'p', signIn: SIGN_IN, submissions: [{ path: '/notes', fields: { body: 'x' } }], startupTimeoutMs: 2000 });
    expect(result).toEqual({ reachable: true, signIn: { status: 401, cookieCount: 0, cookieNames: [] }, signInSentAt: expect.any(Number), submissions: [], error: null });
    expect(seen).toHaveLength(1);
  });

  it('posts without a cookie when the app declares no sign-in', async () => {
    const { baseUrl, seen } = await serve((_, res) => {
      res.statusCode = 201;
      res.end();
    });
    const result = await runInputProbe({ baseUrl, username: 'u', password: 'p', signIn: null, submissions: [{ path: '/feedback', fields: { message: 'hello' } }], startupTimeoutMs: 2000 });
    expect(result).toEqual({ reachable: true, signIn: null, submissions: [{ status: 201, toSignIn: false }], error: null });
    expect(seen.map((s) => [s.url, s.cookie])).toEqual([['/feedback', null]]);
  });

  it('reports an app that never answers', async () => {
    const result = await runInputProbe({ baseUrl: 'http://127.0.0.1:9', username: 'u', password: 'p', signIn: null, submissions: [{ path: '/a', fields: { b: 'c' } }], startupTimeoutMs: 300, requestTimeoutMs: 100 });
    expect(result).toEqual({ reachable: false, signIn: null, submissions: [], error: 'no HTTP response within 300 ms' });
  });

  it('refuses a plan that could leave the app', async () => {
    for (const plan of [
      { signIn: null, submissions: [{ path: 'http://example.com/x', fields: { a: 'b' } }] },
      { signIn: null, submissions: [{ path: '//example.com/x', fields: { a: 'b' } }] },
      { signIn: null, submissions: [{ path: '/x/../y', fields: { a: 'b' } }] },
      { signIn: null, submissions: [] },
      { signIn: { path: '/login', usernameField: 'a b', passwordField: 'p' }, submissions: [{ path: '/x', fields: { a: 'b' } }] },
      { signIn: null, submissions: [{ path: '/x', fields: { a: 'b'.repeat(2000) } }] },
    ]) {
      expect(inputPlanProblem(plan), JSON.stringify(plan).slice(0, 80)).not.toBeNull();
    }
    expect(inputPlanProblem({ signIn: SIGN_IN, submissions: [{ path: '/notes', fields: { body: 'ok' } }] })).toBeNull();
    const result = await runInputProbe({ baseUrl: 'http://127.0.0.1:9', username: 'u', password: 'p', signIn: null, submissions: [{ path: '//example.com', fields: { a: 'b' } }] });
    expect(result).toMatchObject({ reachable: false, error: 'a submission has an invalid path' });
  });

  it('runs alone with --inputs and prints one line the lab accepts', async () => {
    const { baseUrl, seen } = await serve(notesApp);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-probe-plan-'));
    temps.push(dir);
    const planFile = path.join(dir, 'inputs.json');
    writeFileSync(planFile, JSON.stringify({ signIn: SIGN_IN, submissions: [{ path: '/notes', fields: { title: 'one', body: 'two' } }] }));
    const script = fileURLToPath(new URL('../../lab-probe/probe.mjs', import.meta.url));
    const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile(
        process.execPath,
        [script, baseUrl, '--inputs', planFile],
        { env: { PATH: process.env.PATH ?? '', LAB_SYNTHETIC_USER: 'cli-user', LAB_SYNTHETIC_PASSWORD: 'cli-pass', LAB_PROBE_STARTUP_TIMEOUT_MS: '3000' } },
        (error, out) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout: String(out) }),
      );
    });
    expect(code).toBe(0);
    expect(parseInputProbeOutput(stdout)).toEqual({
      reachable: true,
      signIn: { status: 302, cookieCount: 2, cookieNames: expect.any(Array) },
      signInSentAt: expect.any(Number),
      session: { target: 'root', withCookies: 200, withoutCookies: 200 },
      control: { status: 401, toSignIn: false },
      controlSignedIn: { status: 303, toSignIn: false },
      // Refused without a cookie: what a request without one got is what this attempt gets.
      wrongPassword: { status: 401, sameCookies: false, page: 200, post: { status: 401, toSignIn: false } },
      signedInAgain: { status: 302, page: 200, post: { status: 303, toSignIn: false } },
      submissions: [{ status: 303, toSignIn: false, redirect: 'outside' }],
      error: null,
    });
    expect(seen[0]?.body).toBe('user=cli-user&pass=cli-pass');
    expect(stdout).not.toContain(SESSION);
  });

  it('rejects probe output of the wrong shape', () => {
    expect(parseInputProbeOutput('')).toBeNull();
    expect(parseInputProbeOutput('{"reachable":true}')).toBeNull();
    expect(parseInputProbeOutput('{"reachable":true,"signIn":null,"submissions":[],"error":null,"extra":1}')).toBeNull();
    expect(parseInputProbeOutput('noise\n{"reachable":false,"signIn":null,"submissions":[],"error":"x"}\n')).toEqual({ reachable: false, signIn: null, submissions: [], error: 'x' });
  });
});
