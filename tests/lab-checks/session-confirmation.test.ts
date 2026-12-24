import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { runSignInProbe, wrongPasswordFor } from '../../lab-probe/probe.mjs';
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

/** A wrong password the app refused, and whose attempt did not open the page. */
const REFUSED = { status: 401, sameCookies: false, page: 302 };
/** The right password after that, which opens the page once more. */
const AGAIN = { status: 302, page: 200 };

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

  it('decides an established session from the status codes only', () => {
    expect(sessionEstablished(undefined, REFUSED, AGAIN)).toBe(false);
    expect(sessionEstablished({ target: 'redirect', withCookies: 200, withoutCookies: 302 }, REFUSED, AGAIN)).toBe(true);
    expect(sessionEstablished({ target: 'root', withCookies: 204, withoutCookies: 401 }, REFUSED, AGAIN)).toBe(true);
    expect(sessionEstablished({ target: 'root', withCookies: 200, withoutCookies: 403 }, REFUSED, AGAIN)).toBe(true);
    expect(sessionEstablished({ target: 'root', withCookies: 200, withoutCookies: 200 }, REFUSED, AGAIN)).toBe(false);
    expect(sessionEstablished({ target: 'root', withCookies: 302, withoutCookies: 302 }, REFUSED, AGAIN)).toBe(false);
    expect(sessionEstablished({ target: 'root', withCookies: 0, withoutCookies: 302 }, REFUSED, AGAIN)).toBe(false);
    expect(sessionEstablished({ target: 'root', withCookies: 200, withoutCookies: 0 }, REFUSED, AGAIN)).toBe(false);
    expect(sessionEstablished({ target: 'root', withCookies: 200, withoutCookies: 500 }, REFUSED, AGAIN)).toBe(false);
  });

  it('needs a control sign-in that was answered and did not open the page', () => {
    const session = { target: 'redirect' as const, withCookies: 200, withoutCookies: 302 };
    const confirmed = (control: Parameters<typeof sessionEstablished>[1]) => sessionEstablished(session, control, AGAIN);
    // A probe older than the control says nothing about it.
    expect(confirmed(undefined)).toBe(false);
    expect(confirmed({ status: 401 })).toBe(false);
    expect(confirmed({ ...REFUSED, page: 200 })).toBe(false);
    expect(confirmed({ ...REFUSED, page: 0 })).toBe(false);
    expect(confirmed({ ...REFUSED, page: 500 })).toBe(false);
    for (const status of [0, 423, 429, 500, 503]) expect(confirmed({ ...REFUSED, status })).toBe(false);
    for (const status of [200, 302, 400, 401, 403, 422]) expect(confirmed({ ...REFUSED, status })).toBe(true);
    // A page of its own that opens only with the same cookies: the attempt behaved like the real one.
    const ownPage = { withCookies: 200, withoutCookies: 302 };
    expect(confirmed({ ...REFUSED, sameCookies: true, ownPage })).toBe(false);
    expect(confirmed({ ...REFUSED, sameCookies: false, ownPage })).toBe(true);
    expect(confirmed({ ...REFUSED, sameCookies: true, ownPage: { withCookies: 200, withoutCookies: 200 } })).toBe(true);
  });

  it('says why when the control is missing or failed', () => {
    const base = { reachable: true, signIn: { status: 302, cookieCount: 1, withoutHttpOnly: 0, cookies: [httpOnlyCookie] }, session: { target: 'redirect' as const, withCookies: 200, withoutCookies: 302 }, error: null };
    expect(verdict(base).reason).toContain('no control sign-in with a wrong password was made');
    expect(verdict({ ...base, wrongPassword: { status: 429 } }).reason).toContain('could not be completed (it got HTTP 429)');
    expect(verdict({ ...base, wrongPassword: { ...REFUSED, page: 200 } }).reason).toContain('HTTP 200 with the cookies of a sign-in with a wrong password');
    expect(verdict({ ...base, wrongPassword: REFUSED }).reason).toContain('no second sign-in with the right password was made');
    expect(verdict({ ...base, wrongPassword: REFUSED, signedInAgain: { status: 423 } }).reason).toContain('the right password was not accepted again after a wrong one (the second sign-in got HTTP 423)');
    expect(verdict({ ...base, wrongPassword: REFUSED, signedInAgain: { status: 302, page: 302 } }).reason).toContain('(that page answered HTTP 302 after it)');
    expect(verdict({ ...base, wrongPassword: REFUSED, signedInAgain: AGAIN }).outcome).toBe('pass');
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
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          if (body.endsWith('&password=wrong')) res.writeHead(302, { Location: '/account', 'Set-Cookie': 'sid=abc123; Path=/; HttpOnly' });
          else res.writeHead(302, { Location: '/login?failed=1', 'Set-Cookie': 'flash=no; Path=/; HttpOnly' });
          res.end();
        });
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
    expect(result.wrongPassword).toEqual({ status: 302, sameCookies: false, page: 302 });
    expect(result.signedInAgain).toEqual({ status: 302, page: 200 });
    expect(seenCookies).toEqual(['sid=abc123', undefined, 'flash=no', 'sid=abc123']);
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
      // The control sign-in gets the same redirect, and its cookies go to the same page only.
      expect(here.slice(-6)).toEqual([
        `GET //${otherHost}/account?x=1 sid=abc123`, `GET //${otherHost}/account?x=1 -`, 'POST /login -', `GET //${otherHost}/account?x=1 sid=abc123`, 'POST /login -', `GET //${otherHost}/account?x=1 sid=abc123`,
      ]);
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

describe('the control sign-in with a wrong password', () => {
  type Answer = { status?: number; location?: string; cookie?: string };

  /** An app whose sign-in answers by password and whose other pages answer by cookie. */
  async function app(signIn: (right: boolean, attempt: number) => Answer | null, page: (path: string, cookie: string) => Answer) {
    const passwords: string[] = [];
    const seen: string[] = [];
    const baseUrl = await serve((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const cookie = req.headers.cookie ?? '';
        seen.push(`${req.method} ${req.url} ${cookie || '-'}`);
        let answer: Answer | null;
        if (req.method === 'POST') {
          const password = new URLSearchParams(body).get('password') ?? '';
          passwords.push(password);
          answer = signIn(password === 'Right-Password-1', passwords.length);
        } else answer = page(req.url ?? '/', cookie);
        if (!answer) return void res.destroy();
        const headers: Record<string, string> = {};
        if (answer.location) headers.Location = answer.location;
        if (answer.cookie) headers['Set-Cookie'] = answer.cookie;
        res.writeHead(answer.status ?? (answer.location ? 302 : 200), headers).end();
      });
    });
    const result = await runSignInProbe({ baseUrl, username: 'u', password: 'Right-Password-1', startupTimeoutMs: 2000, requestTimeoutMs: 500 });
    // What the lab reads back from the probe container.
    expect(parseProbeOutput(JSON.stringify(result))).toEqual(result);
    return { result, checked: verdict(result), passwords, seen };
  }
  const gated = (cookieName: string) => (_path: string, cookie: string): Answer => (cookie.includes(`${cookieName}=`) ? {} : { location: '/login' });

  it.each(['/login/failed', '/auth/error', '/', '/signin'])('refused sign-in sent to %s gives no verdict', async (to) => {
    const { checked } = await app(() => ({ location: to, cookie: 'flash=bad; HttpOnly' }), gated('flash'));
    expect(checked.outcome).toBe('error');
    expect(checked.observations).toEqual([]);
    expect(checked.reason).toContain('does not tell a session from a refused sign-in');
  });

  it('refused sign-ins sent to a page of their own each give no verdict', async () => {
    const { checked, result } = await app(
      (_right, attempt) => ({ location: `/failed/${attempt}`, cookie: `flash=n${attempt}; HttpOnly` }),
      (path, cookie) => (cookie === `flash=n${path.split('/').at(-1)}` ? {} : { location: '/login' }),
    );
    expect(result.wrongPassword).toEqual({ status: 302, sameCookies: true, page: 302, ownPage: { withCookies: 200, withoutCookies: 302 } });
    expect(checked.outcome).toBe('error');
    expect(checked.reason).toContain('led to a page that opens only with them');
  });

  it.each([['pass', 'sid=s1; Path=/; HttpOnly'], ['fail', 'sid=s1; Path=/']])('an app that establishes a session still gets its verdict: %s', async (outcome, cookie) => {
    const { checked, passwords, result } = await app((right) => (right ? { location: '/account', cookie } : { location: '/login/failed', cookie: 'flash=bad; HttpOnly' }), gated('sid'));
    expect(checked.outcome).toBe(outcome);
    expect(checked.observations[0]!.observed).toContain('HTTP 200 with these cookies and HTTP 302 without them, HTTP 302 after a sign-in with a wrong password, and HTTP 200 after another one with the right password.');
    // The real sign-in comes first, so a lockout after a wrong password cannot spoil it.
    expect(passwords).toEqual(['Right-Password-1', wrongPasswordFor('Right-Password-1'), 'Right-Password-1']);
    expect(JSON.stringify([result, checked])).not.toContain(passwords[1]);
    expect(JSON.stringify([result, checked])).not.toContain('Right-Password-1');
  });

  it('an app that gives every visitor the same kind of session cookie still gets its verdict', async () => {
    let id = 0;
    const signedIn = new Set<string>();
    const { checked } = await app(
      (right) => {
        const sid = `sid=s${++id}`;
        if (right) signedIn.add(sid);
        return right ? { location: '/account', cookie: `${sid}; HttpOnly` } : { location: '/login?error=1', cookie: `${sid}; HttpOnly` };
      },
      (_path, cookie) => (signedIn.has(cookie) ? {} : { location: '/login' }),
    );
    expect(checked.outcome).toBe('pass');
  });

  it('an app that sets the same cookie for right and wrong passwords gets no verdict', async () => {
    const { checked } = await app(() => ({ location: '/account', cookie: 'sid=same; HttpOnly' }), gated('sid'));
    expect(checked.outcome).toBe('error');
  });

  it.each([
    ['gets no answer', null],
    ['is rate limited', { status: 429 }],
    ['meets a locked account', { status: 423 }],
    ['breaks the app', { status: 500 }],
  ])('no verdict when the control %s', async (_name, refusal) => {
    const { checked } = await app((right) => (right ? { location: '/account', cookie: 'sid=s1; HttpOnly' } : refusal), gated('sid'));
    expect(checked.outcome).toBe('error');
    expect(checked.reason).toContain('could not be completed');
  });

  it('never follows the control to another origin', async () => {
    const { checked, seen } = await app(
      (right) => (right ? { location: '/account', cookie: 'sid=s1; HttpOnly' } : { location: 'http://example.invalid/failed', cookie: 'flash=bad' }),
      gated('sid'),
    );
    expect(seen).toEqual(['GET / -', 'POST /login -', 'GET /account sid=s1', 'GET /account -', 'POST /login -', 'GET /account flash=bad', 'POST /login -', 'GET /account sid=s1']);
    expect(checked.outcome).toBe('pass');
  });

  // Regression: a refusal of the control was taken for a refusal of its password, whatever caused it.
  it('refused sign-ins that each get a cookie and a page of their own give no verdict', async () => {
    const { checked, result } = await app(
      (_right, attempt) => ({ location: `/failed/${attempt}`, cookie: `flash_${attempt}=x; HttpOnly` }),
      (path, cookie) => (cookie === `flash_${path.split('/').at(-1)}=x` ? {} : { location: '/login' }),
    );
    expect(result.session).toEqual({ target: 'redirect', withCookies: 200, withoutCookies: 302 });
    expect(result.wrongPassword).toMatchObject({ sameCookies: false, page: 302 });
    expect(checked).toMatchObject({ outcome: 'error', observations: [] });
    expect(checked.reason).toContain('the right password was not accepted again after a wrong one');
  });

  it.each([
    ['an app that takes one sign-in and refuses the ones after it', (_right: boolean, attempt: number) => attempt === 1],
    ['an app that locks the account after one wrong password', (right: boolean, attempt: number) => right && attempt === 1],
  ])('%s gives no verdict', async (_, takes) => {
    const { checked } = await app((right, attempt) => (takes(right, attempt) ? { location: '/account', cookie: 'sid=s1; HttpOnly' } : { status: 403 }), gated('sid'));
    expect(checked).toMatchObject({ outcome: 'error', observations: [] });
    expect(checked.reason).toContain('(the second sign-in got HTTP 403), so a locked account or a limit on sign-ins may explain');
  });

  it('a rule about passwords treats the wrong one like the right one, so an unknown account shows itself', async () => {
    const rule = /^(?=.*[A-Z])(?=.*[0-9])(?=.*-).{12,}$/;
    const { checked, passwords } = await app(() => ({ location: '/failed', cookie: 'flash=unknown-account; HttpOnly' }), gated('flash'));
    expect(passwords.map((password) => rule.test(password))).toEqual([true, true, true]);
    expect(checked.outcome).toBe('error');
  });

  it('makes a password that is certainly another one, and never one that holds the real one', () => {
    for (const real of ['p', 'w', 'W', 'wrong', 'x', 'Right-Password-1', 'a'.repeat(200), '\u00e9t\u00e9', '\ud83d\udd11key']) {
      const wrong = wrongPasswordFor(real);
      expect(wrong.toLowerCase()).not.toBe(real.toLowerCase());
      expect(wrong.toLowerCase()).not.toContain(real.toLowerCase());
      expect(wrong[0]!.toLowerCase()).not.toBe(real[0]!.toLowerCase());
      expect(wrong).toHaveLength(real.length);
      expect(wrongPasswordFor(real)).toBe(wrong);
      const kinds = (text: string) => text.slice(1).replace(/[a-z]/g, 'a').replace(/[A-Z]/g, 'A').replace(/[0-9]/g, '0');
      expect(kinds(wrong)).toBe(kinds(real));
    }
    expect(wrongPasswordFor('')).not.toBe('');
  });
});
