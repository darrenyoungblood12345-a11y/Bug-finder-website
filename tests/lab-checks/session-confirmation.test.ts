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
    // Sent back to the sign-in page: the sign-in was refused, so there is nothing to ask.
    expect(result.session).toBeUndefined();
    expect(verdict(result).outcome).toBe('error');
  });

  it.each(['/login', '/login/', '/login?failed=1'])('a refused sign-in back to %s is no session, even when that page wants its cookie', async (location) => {
    const baseUrl = await serve((req, res) => {
      if (req.method === 'POST' && req.url === '/login') {
        res.writeHead(302, { Location: location, 'Set-Cookie': 'form=anonymous; Path=/; HttpOnly' });
      } else if (req.url === '/') {
        res.writeHead(200);
      } else {
        // The form needs its own cookie, and sends a visitor without one away to get it.
        res.writeHead(req.headers.cookie ? 200 : 302, { Location: '/start' });
      }
      res.end();
    });
    const result = await probe(baseUrl);
    expect(result.session).toBeUndefined();
    const checked = verdict(result);
    expect(checked.outcome).toBe('error');
    expect(checked.observations).toEqual([]);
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

  it('sends the cookies to the page it checked, never to a host named by a path that starts with "//"', async () => {
    const elsewhere: Array<string | undefined> = [];
    const other = createServer((req, res) => {
      elsewhere.push(req.headers.cookie);
      res.writeHead(req.headers.cookie ? 200 : 401);
      res.end();
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    try {
      const otherHost = `127.0.0.1:${(other.address() as AddressInfo).port}`;
      const here: string[] = [];
      const baseUrl = await serve((req, res) => {
        here.push(`${req.method} ${req.url} ${req.headers.cookie ?? '-'}`);
        if (req.method === 'POST') {
          res.writeHead(302, { Location: `http://${req.headers.host}//${otherHost}/account?x=1`, 'Set-Cookie': 'sid=abc123; Path=/; HttpOnly' });
        } else res.writeHead(200);
        res.end();
      });
      const result = await probe(baseUrl);
      expect(elsewhere).toEqual([]);
      expect(here.slice(-2)).toEqual([`GET //${otherHost}/account?x=1 sid=abc123`, `GET //${otherHost}/account?x=1 -`]);
      expect(verdict(result).outcome).toBe('error');
    } finally {
      other.closeAllConnections();
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  it.each(['http://example.invalid/account', '//example.invalid/account'])('a redirect to another origin (%s) gets no request and no session verdict', async (location) => {
    const paths: string[] = [];
    const baseUrl = await serve((req, res) => {
      paths.push(`${req.method} ${req.url} ${req.headers.cookie ?? '-'}`);
      if (req.method === 'POST' && req.url === '/login') {
        res.writeHead(302, { Location: location, 'Set-Cookie': 'sid=abc123; Path=/; HttpOnly' });
        res.end();
        return;
      }
      res.writeHead(req.headers.cookie ? 200 : 401);
      res.end();
    });
    const result = await probe(baseUrl);
    expect(result.session).toBeUndefined();
    // The one GET is the wait for the app to start; the cookies were sent nowhere.
    expect(paths).toEqual(['GET / -', 'POST /login -']);
    expect(verdict(result).outcome).toBe('error');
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
