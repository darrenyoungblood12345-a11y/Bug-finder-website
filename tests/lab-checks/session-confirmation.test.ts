import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { runSignInProbe } from '../../lab-probe/probe.mjs';
import { parseProbeOutput, sessionCookieResult, sessionEstablished } from '../../src/lab/checks/session-cookie.ts';
import type { ProbeResult } from '../../src/lab/checks/session-cookie.ts';
import { expectValidResult } from './helpers.ts';

// Regression: a sign-in response with cookies used to be judged on its cookie attributes alone,
// so a failed sign-in that redirects back to the form with an HttpOnly flash cookie passed, and
// a later run could close a session-cookie finding as fixed.

const httpOnlyCookie = {
  name: 'flash',
  valueLength: 12,
  attributes: ['Path=/', 'HttpOnly'],
  unknownAttributes: 0,
  httpOnly: true,
  secure: false,
  sameSite: null,
};
const plainCookie = { ...httpOnlyCookie, name: 'sid', attributes: ['Path=/'], httpOnly: false };

function verdict(probe: ProbeResult) {
  const result = sessionCookieResult({ probe, startupTimeoutMs: 2000, durationMs: 1 });
  expectValidResult(result);
  return result;
}

let server: Server | null = null;

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
});

const probe = (baseUrl: string) => runSignInProbe({ baseUrl, username: 'u', password: 'wrong', startupTimeoutMs: 2000, requestTimeoutMs: 2000 });

describe('session-cookie check needs a confirmed session (regression)', () => {
  it('HttpOnly cookies with no follow-up -> error, never pass', () => {
    const result = verdict({ reachable: true, signIn: { status: 302, cookieCount: 1, withoutHttpOnly: 0, cookies: [httpOnlyCookie] }, error: null });
    expect(result.outcome).toBe('error');
    expect(result.observations).toEqual([]);
    expect(result.reason).toContain('could not confirm that the sign-in succeeded');
  });

  it('a follow-up that answers the same with and without the cookies -> error, never pass', () => {
    const result = verdict({
      reachable: true,
      signIn: { status: 302, cookieCount: 1, withoutHttpOnly: 0, cookies: [httpOnlyCookie] },
      session: { target: 'redirect', withCookies: 200, withoutCookies: 200 },
      error: null,
    });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('HTTP 200 with the cookies the sign-in set and HTTP 200 without them');
  });

  it('an unconfirmed sign-in is not a fail either', () => {
    const result = verdict({
      reachable: true,
      signIn: { status: 302, cookieCount: 1, withoutHttpOnly: 1, cookies: [plainCookie] },
      session: { target: 'root', withCookies: 302, withoutCookies: 302 },
      error: null,
    });
    expect(result.outcome).toBe('error');
  });

  it('decides an established session from the two status codes only', () => {
    expect(sessionEstablished(undefined)).toBe(false);
    expect(sessionEstablished({ target: 'redirect', withCookies: 200, withoutCookies: 302 })).toBe(true);
    expect(sessionEstablished({ target: 'root', withCookies: 204, withoutCookies: 401 })).toBe(true);
    expect(sessionEstablished({ target: 'root', withCookies: 200, withoutCookies: 403 })).toBe(true);
    expect(sessionEstablished({ target: 'root', withCookies: 200, withoutCookies: 200 })).toBe(false);
    expect(sessionEstablished({ target: 'root', withCookies: 302, withoutCookies: 302 })).toBe(false);
    expect(sessionEstablished({ target: 'root', withCookies: 0, withoutCookies: 302 })).toBe(false);
    expect(sessionEstablished({ target: 'root', withCookies: 200, withoutCookies: 0 })).toBe(false);
    expect(sessionEstablished({ target: 'root', withCookies: 200, withoutCookies: 500 })).toBe(false);
  });

  it('parses the follow-up and rejects a malformed one', () => {
    const base = { reachable: true, signIn: { status: 302, cookieCount: 1, withoutHttpOnly: 0, cookies: [httpOnlyCookie] }, error: null };
    const ok = { ...base, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 } };
    expect(parseProbeOutput(JSON.stringify(ok))?.session).toEqual(ok.session);
    expect(parseProbeOutput(JSON.stringify({ ...base, session: { target: 'elsewhere', withCookies: 200, withoutCookies: 302 } }))).toBeNull();
    expect(parseProbeOutput(JSON.stringify({ ...base, session: { target: 'root', withCookies: 200 } }))).toBeNull();
  });
});

describe('runSignInProbe follow-up request', () => {
  it('a failed sign-in that redirects back to the form with an HttpOnly flash cookie -> no verdict', async () => {
    const baseUrl = await serve((req, res) => {
      if (req.method === 'POST' && req.url === '/login') {
        res.writeHead(302, { Location: '/login?failed=1', 'Set-Cookie': 'flash=wrong-password; Path=/; HttpOnly' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<form method="post" action="/login"></form>');
    });
    const result = await probe(baseUrl);
    expect(result.signIn?.status).toBe(302);
    expect(result.session).toEqual({ target: 'redirect', withCookies: 200, withoutCookies: 200 });
    expect(verdict(result).outcome).toBe('error');
  });

  it('a sign-in whose cookie the next page needs -> confirmed, and the verdict stands', async () => {
    const seenCookies: Array<string | undefined> = [];
    const baseUrl = await serve((req, res) => {
      if (req.method === 'POST' && req.url === '/login') {
        res.writeHead(302, { Location: '/account', 'Set-Cookie': 'sid=abc123; Path=/; HttpOnly' });
        res.end();
        return;
      }
      if (req.url === '/account') {
        seenCookies.push(req.headers.cookie);
        res.writeHead(req.headers.cookie === 'sid=abc123' ? 200 : 302, { Location: '/' });
        res.end();
        return;
      }
      res.end('home');
    });
    const result = await probe(baseUrl);
    expect(result.session).toEqual({ target: 'redirect', withCookies: 200, withoutCookies: 302 });
    expect(seenCookies).toEqual(['sid=abc123', undefined]);
    expect(JSON.stringify(result)).not.toContain('abc123');
    const checked = verdict(result);
    expect(checked.outcome).toBe('pass');
    expect(checked.observations[0]?.observed).toContain('The session was confirmed');
  });

  it('never follows a redirect to another origin: the root page is checked instead', async () => {
    const paths: string[] = [];
    const baseUrl = await serve((req, res) => {
      paths.push(`${req.method} ${req.url}`);
      if (req.method === 'POST' && req.url === '/login') {
        res.writeHead(302, { Location: 'http://example.invalid/account', 'Set-Cookie': 'sid=abc123; Path=/; HttpOnly' });
        res.end();
        return;
      }
      res.writeHead(req.headers.cookie ? 200 : 401);
      res.end();
    });
    const result = await probe(baseUrl);
    expect(result.session).toEqual({ target: 'root', withCookies: 200, withoutCookies: 401 });
    expect(paths.filter((p) => p.startsWith('GET')).every((p) => p === 'GET /')).toBe(true);
  });

  it('makes no follow-up when the sign-in set no cookie or was refused', async () => {
    const baseUrl = await serve((req, res) => {
      res.writeHead(req.url === '/login' ? 401 : 200, req.url === '/login' ? { 'Set-Cookie': 'sid=x; HttpOnly' } : {});
      res.end();
    });
    const result = await probe(baseUrl);
    expect(result.session).toBeUndefined();
    expect(verdict(result).outcome).toBe('error');
  });
});
