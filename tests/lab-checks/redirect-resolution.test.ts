import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { runInputProbe, runSignInProbe } from '../../lab-probe/probe.mjs';
import { sessionCookieResult } from '../../src/lab/checks/session-cookie.ts';

const servers: Server[] = [];
async function serve(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => handler(req, res, body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});
const signIn = { path: '/auth/login', usernameField: 'user', passwordField: 'pass' };
const submissions = [{ path: '/auth/notes', fields: { body: 'hello' } }];
const run = (baseUrl: string) => runInputProbe({ baseUrl, username: 'u', password: 'right', signIn, submissions, startupTimeoutMs: 2000, requestTimeoutMs: 2000 });

describe('submission redirects use the actual post URL', () => {
  it.each([
    ['login?next=1', true, '/auth/login?next=1'], ['/auth/login///?next=1', true, '/auth/login///?next=1'],
    ['ABSOLUTE', true, '/auth/login/?x=1'], ['https://example.org/auth/login', false, undefined],
    ['/login', false, '/login'], ['login-extra', false, '/auth/[hidden]'],
  ])('classifies %s for control, submission and wrong-password control', async (location, expected, target) => {
    let baseUrl = '';
    baseUrl = await serve((req, res, body) => {
      if (req.method === 'POST' && req.url === '/auth/login') {
        res.writeHead(302, { Location: '/home', 'Set-Cookie': new URLSearchParams(body).get('pass') === 'right' ? 'sid=real; Path=/' : 'sid=wrong; Path=/' });
      } else if (req.method === 'POST') {
        res.writeHead(302, { Location: location === 'ABSOLUTE' ? `${baseUrl}/auth/login/?x=1` : location });
      } else res.writeHead(200);
      res.end();
    });
    const result = await run(baseUrl);
    expect(result.control).toEqual({ status: 302, toSignIn: expected });
    // Where it led is reported for a submission only, never another host, and only in usual words of routes.
    expect(result.submissions).toEqual([{ status: 302, toSignIn: expected, location: target }]);
    expect(result.wrongPassword?.post).toEqual({ status: 302, toSignIn: expected });
  });
});

describe('sign-in follow-up resolves relative to the sign-in request', () => {
  it.each([
    ['dashboard?x=1', '/auth/dashboard?x=1'],
    ['/dashboard?x=1', '/dashboard?x=1'],
    ['ABSOLUTE', '/auth/dashboard?x=1'],
    ['DOUBLE_SLASH_PATH', '//not-a-host/dashboard?x=1'],
  ])('requests the exact checked URL for %s, including the wrong-password own page', async (location, expected) => {
    const seen: Array<[string | undefined, string | undefined]> = [];
    let baseUrl = '';
    baseUrl = await serve((req, res, body) => {
      if (req.method === 'POST' && req.url === '/auth/login') {
        const correct = new URLSearchParams(body).get('pass') === 'right';
        const target = location === 'ABSOLUTE' ? `${baseUrl}/auth/dashboard?x=1` : location === 'DOUBLE_SLASH_PATH' ? `${baseUrl}//not-a-host/dashboard?x=1` : location;
        res.writeHead(302, { Location: correct ? target : 'failed?x=2', 'Set-Cookie': correct ? 'sid=real; Path=/' : 'sid=wrong; Path=/' });
      } else if (req.method === 'GET') {
        seen.push([req.url, req.headers.cookie]);
        res.writeHead(req.headers.cookie ? 200 : 401);
      } else res.writeHead(201);
      res.end();
    });
    const result = await run(baseUrl);
    expect(result.session).toEqual({ target: 'redirect', withCookies: 200, withoutCookies: 401 });
    expect(result.wrongPassword?.ownPage).toEqual({ withCookies: 200, withoutCookies: 401 });
    expect(seen).toContainEqual([expected, 'sid=real']);
    expect(seen).toContainEqual(['/auth/failed?x=2', 'sid=wrong']);
    if (expected !== '/dashboard?x=1') expect(seen).not.toContainEqual(['/dashboard?x=1', 'sid=real']);
  });

  it('never follows cross-origin or changed-protocol redirects with either cookie', async () => {
    const external: string[] = [];
    const other = await serve((req, res) => { external.push(req.headers.cookie ?? ''); res.end(); });
    for (const location of [`${other}/steal`, 'https://example.org/steal']) {
      const seen: string[] = [];
      const base = await serve((req, res, body) => {
        if (req.method === 'POST' && req.url === '/auth/login') {
          const correct = new URLSearchParams(body).get('pass') === 'right';
          res.writeHead(302, { Location: correct ? '/home' : location, 'Set-Cookie': correct ? 'sid=real' : 'sid=wrong' });
        } else if (req.method === 'GET') { seen.push(req.url ?? ''); res.writeHead(req.headers.cookie ? 200 : 401); }
        else res.writeHead(201);
        res.end();
      });
      const result = await run(base);
      expect(result.wrongPassword?.ownPage).toBeUndefined();
      expect(seen).not.toContain('/steal');
    }
    expect(external).toEqual([]);
  });

  it('does not follow a normal cross-origin redirect or send its cookie', async () => {
    const external: string[] = [];
    const other = await serve((req, res) => { external.push(req.headers.cookie ?? ''); res.end(); });
    const base = await serve((req, res) => {
      if (req.method === 'POST' && req.url === '/auth/login') res.writeHead(302, { Location: `${other}/steal`, 'Set-Cookie': 'sid=real' });
      else res.writeHead(200);
      res.end();
    });
    const result = await run(base);
    expect(result.session).toBeUndefined();
    expect(external).toEqual([]);
  });

  it('updates the session-cookie verdict for a relative redirect to the sign-in page', async () => {
    const gets: string[] = [];
    const base = await serve((req, res) => {
      if (req.method === 'POST') res.writeHead(302, { Location: 'login/?failed=1', 'Set-Cookie': 'flash=bad; Path=/; HttpOnly' });
      else { gets.push(req.url ?? ''); res.writeHead(req.headers.cookie ? 200 : 401); }
      res.end();
    });
    const probe = await runSignInProbe({ baseUrl: base, username: 'u', password: 'p', startupTimeoutMs: 2000, requestTimeoutMs: 2000 });
    expect(probe.session).toBeUndefined();
    expect(gets).toEqual(['/']); // readiness only
    expect(sessionCookieResult({ probe, startupTimeoutMs: 2000, durationMs: 1 }).outcome).toBe('error');
  });
});
