import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { describeSetCookie, runSignInProbe } from '../../lab-probe/probe.mjs';
import { parseProbeOutput, sessionCookieResult } from '../../src/lab/checks/session-cookie.ts';
import { expectValidResult } from './helpers.ts';

const SECRET_VALUE = 'S3cr3tCookieValue-do-not-leak-0123456789';

let server: Server | null = null;

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Answers a sign-in only when it has the right password; a wrong one gets HTTP 401 and no cookie. */
function onRightPassword(req: IncomingMessage, res: ServerResponse, answer: (body: string) => void): void {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (/&password=(?:p|synthetic-pass)$/.test(body)) answer(body);
    else res.writeHead(401).end();
  });
}

/** Pages other than the sign-in turn away a request without cookies, so the sign-in's cookies count as a session. */
function gate(req: IncomingMessage, res: ServerResponse): void {
  if (req.url !== '/login' && !req.headers.cookie) {
    res.statusCode = 302;
    res.setHeader('Location', '/login');
  }
}

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
});

describe('runSignInProbe', () => {
  it('reports several cookies with attributes, and never the value', async () => {
    let seenBody = '';
    const baseUrl = await serve((req, res) => {
      if (req.method === 'POST' && req.url === '/login') {
        onRightPassword(req, res, (body) => {
          seenBody = body;
          res.setHeader('Location', '/account');
          res.statusCode = 302;
          res.setHeader('Set-Cookie', [
            `sid=${SECRET_VALUE}; Path=/; HttpOnly; Secure; SameSite=Strict`,
            `theme=dark; Path=/`,
            `pref=${SECRET_VALUE}x; samesite=lax; httponly`,
          ]);
          res.end('body that is never read');
        });
        return;
      }
      res.end('ok');
    });
    const result = await runSignInProbe({ baseUrl, username: 'synthetic-user', password: 'synthetic-pass', startupTimeoutMs: 2000, requestTimeoutMs: 2000 });
    expect(seenBody).toBe('username=synthetic-user&password=synthetic-pass');
    expect(result.reachable).toBe(true);
    expect(result.error).toBeNull();
    expect(result.signIn?.status).toBe(302);
    expect(result.signIn?.cookieCount).toBe(3);
    expect(result.signIn?.withoutHttpOnly).toBe(1);
    expect(result.signIn?.cookies).toEqual([
      { name: 'sid', valueLength: SECRET_VALUE.length, attributes: ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict'], unknownAttributes: 0, httpOnly: true, secure: true, sameSite: 'Strict' },
      { name: 'theme', valueLength: 4, attributes: ['Path=/'], unknownAttributes: 0, httpOnly: false, secure: false, sameSite: null },
      { name: 'pref', valueLength: SECRET_VALUE.length + 1, attributes: ['samesite=lax', 'httponly'], unknownAttributes: 0, httpOnly: true, secure: false, sameSite: 'lax' },
    ]);
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
  });

  it('returns a sign-in with no cookies when none is set', async () => {
    const baseUrl = await serve((req, res) => {
      res.writeHead(req.url === '/login' ? 401 : 200);
      res.end();
    });
    const result = await runSignInProbe({ baseUrl, username: 'u', password: 'p', startupTimeoutMs: 2000, requestTimeoutMs: 2000 });
    expect(result).toEqual({ reachable: true, signIn: { status: 401, cookieCount: 0, withoutHttpOnly: 0, cookies: [] }, error: null });
  });

  it('bounds names, attributes and the number of cookies', async () => {
    const baseUrl = await serve((req, res) => {
      if (req.url === '/login') {
        const cookies = Array.from({ length: 30 }, (_, i) => `${'n'.repeat(110)}${i}=v; Path=/${'a'.repeat(120)}; ${Array.from({ length: 30 }, () => 'Secure').join('; ')}`);
        return onRightPassword(req, res, () => res.setHeader('Set-Cookie', cookies).end());
      }
      gate(req, res);
      res.end();
    });
    const result = await runSignInProbe({ baseUrl, username: 'u', password: 'p', startupTimeoutMs: 2000, requestTimeoutMs: 2000 });
    expect(result.signIn?.cookies).toHaveLength(20);
    expect(result.signIn?.cookieCount).toBe(30);
    expect(result.signIn?.withoutHttpOnly).toBe(30);
    for (const cookie of result.signIn!.cookies) {
      expect(cookie.name.length).toBeLessThanOrEqual(100);
      expect(cookie.attributes.length).toBeLessThanOrEqual(20);
      for (const attribute of cookie.attributes) expect(attribute.length).toBeLessThanOrEqual(100);
    }
    // The truncated output still parses and gives the verdict.
    const parsed = parseProbeOutput(JSON.stringify(result));
    expect(parsed).not.toBeNull();
    const verdict = sessionCookieResult({ probe: parsed!, startupTimeoutMs: 2000, durationMs: 1 });
    expectValidResult(verdict);
    expect(verdict.outcome).toBe('fail');
    expect(verdict.summary).toContain('30 of 30');
  });

  it('regression: 25 cookies whose last 5 lack HttpOnly -> counted, listed first, and fail', async () => {
    const baseUrl = await serve((req, res) => {
      if (req.url === '/login') {
        const cookies = Array.from({ length: 25 }, (_, i) => `c${i}=${SECRET_VALUE}; Path=/${i < 20 ? '; HttpOnly' : ''}`);
        return onRightPassword(req, res, () => res.writeHead(302, { 'Set-Cookie': cookies }).end());
      }
      gate(req, res);
      res.end();
    });
    const result = await runSignInProbe({ baseUrl, username: 'u', password: 'p', startupTimeoutMs: 2000, requestTimeoutMs: 2000 });
    expect(result.signIn?.cookieCount).toBe(25);
    expect(result.signIn?.withoutHttpOnly).toBe(5);
    const names = result.signIn!.cookies.map((c) => c.name);
    expect(names).toHaveLength(20);
    for (const missing of ['c20', 'c21', 'c22', 'c23', 'c24']) expect(names).toContain(missing);
    // Response order is kept among the listed cookies.
    expect(names).toEqual([...names].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);

    const parsed = parseProbeOutput(JSON.stringify(result));
    expect(parsed).not.toBeNull();
    const verdict = sessionCookieResult({ probe: parsed!, startupTimeoutMs: 2000, durationMs: 1 });
    expectValidResult(verdict);
    expect(verdict.outcome).toBe('fail');
    expect(verdict.summary).toContain('5 of 25');
  });

  it('waits for the app to start listening', async () => {
    const reserve = createServer();
    await new Promise<void>((resolve) => reserve.listen(0, '127.0.0.1', resolve));
    const port = (reserve.address() as AddressInfo).port;
    await new Promise<void>((resolve) => reserve.close(() => resolve()));
    setTimeout(() => {
      server = createServer((req, res) => {
        if (req.url === '/login') res.setHeader('Set-Cookie', 'sid=abc; Path=/');
        res.end();
      });
      server.listen(port, '127.0.0.1');
    }, 500);
    const result = await runSignInProbe({ baseUrl: `http://127.0.0.1:${port}`, username: 'u', password: 'p', startupTimeoutMs: 5000, requestTimeoutMs: 1000 });
    expect(result.reachable).toBe(true);
    expect(result.signIn?.cookies[0]?.httpOnly).toBe(false);
  });

  it('reports unreachable after the startup timeout', async () => {
    const reserve = createServer();
    await new Promise<void>((resolve) => reserve.listen(0, '127.0.0.1', resolve));
    const port = (reserve.address() as AddressInfo).port;
    await new Promise<void>((resolve) => reserve.close(() => resolve()));
    const started = Date.now();
    const result = await runSignInProbe({ baseUrl: `http://127.0.0.1:${port}`, username: 'u', password: 'p', startupTimeoutMs: 600, requestTimeoutMs: 300 });
    expect(result.reachable).toBe(false);
    expect(result.signIn).toBeNull();
    expect(typeof result.error).toBe('string');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('stops waiting when its signal aborts', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    const result = await runSignInProbe({ baseUrl: 'http://127.0.0.1:1', username: 'u', password: 'p', startupTimeoutMs: 10_000, requestTimeoutMs: 1000, signal: controller.signal });
    expect(result.reachable).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('refuses a base URL that is not http', async () => {
    const result = await runSignInProbe({ baseUrl: 'file:///etc/passwd', username: 'u', password: 'p' });
    expect(result).toEqual({ reachable: false, signIn: null, error: 'invalid base URL' });
  });
});

describe('probe.mjs standalone', () => {
  it('prints exactly one JSON line and exits 0', async () => {
    const baseUrl = await serve((req, res) => {
      if (req.url === '/login') res.setHeader('Set-Cookie', `sid=${SECRET_VALUE}; Path=/; HttpOnly`);
      res.end();
    });
    const script = fileURLToPath(new URL('../../lab-probe/probe.mjs', import.meta.url));
    const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile(
        process.execPath,
        [script, baseUrl],
        { env: { PATH: process.env.PATH ?? '', LAB_SYNTHETIC_USER: 'u', LAB_SYNTHETIC_PASSWORD: 'p', LAB_PROBE_STARTUP_TIMEOUT_MS: '3000' } },
        (error, out) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout: String(out) }),
      );
    });
    expect(code).toBe(0);
    const lines = stdout.split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed.reachable).toBe(true);
    expect(parsed.signIn.cookies[0]).toMatchObject({ name: 'sid', httpOnly: true, valueLength: SECRET_VALUE.length });
    expect(stdout).not.toContain(SECRET_VALUE);
  });
});

describe('describeSetCookie', () => {
  it('parses attributes after the first semicolon and keeps only the value length', () => {
    expect(describeSetCookie('a=b=c; Path=/ ;  HttpOnly ;SameSite=None; Secure')).toEqual({
      name: 'a',
      valueLength: 3,
      attributes: ['Path=/', 'HttpOnly', 'SameSite=None', 'Secure'],
      unknownAttributes: 0,
      httpOnly: true,
      secure: true,
      sameSite: 'None',
    });
  });

  it('regression: value text after a stray semicolon never lands in attributes', () => {
    const plain = describeSetCookie('sid=abc;TOPSECRET; HttpOnly');
    expect(plain).toEqual({ name: 'sid', valueLength: 3, attributes: ['HttpOnly'], unknownAttributes: 1, httpOnly: true, secure: false, sameSite: null });
    const quoted = describeSetCookie('sid="ab;TOPSECRET"');
    expect(quoted).toEqual({ name: 'sid', valueLength: 3, attributes: [], unknownAttributes: 1, httpOnly: false, secure: false, sameSite: null });
    for (const result of [plain, quoted]) expect(JSON.stringify(result)).not.toContain('TOPSECRET');
  });

  it('keeps every standard attribute, case-insensitively', () => {
    const result = describeSetCookie('a=1; expires=Thu, 01 Jan 2099 00:00:00 GMT; MAX-AGE=5; Domain=example.com; Path=/; Secure; HttpOnly; SameSite=Lax; Partitioned; Priority=High; Other=x');
    expect(result.attributes).toHaveLength(9);
    expect(result.unknownAttributes).toBe(1);
  });
});
