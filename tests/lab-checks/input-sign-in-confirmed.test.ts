import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { runInputProbe, type InputAccepted } from '../../lab-probe/probe.mjs';
import { inputLoggingResult, parseInputProbeOutput } from '../../src/lab/checks/input-logging.ts';
import type { InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const USER = 'synthetic-user';
const PASSWORD = 'SyntheticPassword-0123456789abcd';
const SESSION = 'SessionValue-never-reported-0123456789';
const MANIFEST: InputManifest = {
  signIn: { path: '/login', usernameField: 'username', passwordField: 'password' },
  inputs: [{ path: '/notes', label: 'New note', fields: ['title', 'body'] }],
};

interface Request {
  method: string;
  path: string;
  cookie: string;
  form: URLSearchParams;
}

let server: Server | null = null;
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
});

/** A real HTTP app: `answer` sets the status and headers, `log` collects what it "prints". */
async function serve(answer: (req: Request, res: ServerResponse, log: (line: string) => void) => void): Promise<{ baseUrl: string; output: () => string }> {
  const lines: string[] = [];
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      answer({ method: req.method ?? '', path: url.pathname, cookie: req.headers.cookie ?? '', form: new URLSearchParams(body) }, res, (line) => lines.push(line));
      if (!res.writableEnded) res.end();
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, output: () => `${lines.join('\n')}\n` };
}

function redirect(res: ServerResponse, location: string, cookie?: string): void {
  res.statusCode = 302;
  res.setHeader('Location', location);
  if (cookie) res.setHeader('Set-Cookie', cookie);
}

/** Runs the real probe against the app, which answers an entry it takes with `accepted`, then judges what it printed. */
async function check(app: Parameters<typeof serve>[0], accepted: InputAccepted = { status: 201 }) {
  const { baseUrl, output } = await serve(app);
  const { writers } = fakeWriters();
  const written = await writeTraffic(writers, MANIFEST.inputs, new AbortController().signal);
  if (!written.ok) throw new Error(written.reason);
  const submissions = submissionsFrom(written.writings, MANIFEST.inputs.map((input) => ({ ...input, accepted })));
  const probe = await runInputProbe({ baseUrl, username: USER, password: PASSWORD, signIn: MANIFEST.signIn, submissions, startupTimeoutMs: 2000, requestTimeoutMs: 2000 });
  // What the Docker executor would read back from the probe container.
  expect(parseInputProbeOutput(JSON.stringify(probe))).toEqual(probe);
  expect(JSON.stringify(probe)).not.toContain(SESSION);
  const result = inputLoggingResult({
    manifest: MANIFEST,
    writings: written.writings,
    submissions,
    probe,
    output: output(),
    outputComplete: true,
    password: PASSWORD,
    startupTimeoutMs: 2000,
    durationMs: 10,
  });
  expectValidResult(result);
  return { result, probe };
}

const signedIn = (req: Request) => req.cookie.includes(`sid=${SESSION}`);
const correctPassword = (req: Request) => req.form.get('username') === USER && req.form.get('password') === PASSWORD;

describe('input-logging: a sign-in the lab cannot confirm gives no verdict', () => {
  it("the reviewer's app: sign-in always redirects to /login?error=1 without a cookie, posts redirect to /login", async () => {
    const { result, probe } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') return redirect(res, '/login?error=1');
      if (req.method === 'POST') return redirect(res, '/login');
    });
    expect(probe.signIn).toEqual({ status: 302, cookieCount: 0, cookieNames: [] });
    expect(result.outcome).toBe('error');
    expect(result.outcome).not.toBe('pass');
    expect(result.summary).toBe('The declared sign-in set no cookie, so the check did not run.');
    expect(result.reason).toContain('answered HTTP 302 without setting a cookie');
  });

  it('a failed sign-in that sets a flash cookie and redirects back to the form', async () => {
    const { result } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') return redirect(res, '/login?error=1', 'flash=wrong-password; Path=/');
      if (req.method === 'POST') return redirect(res, '/login');
    });
    // A post without the cookie is turned away, but so is every post with it: nothing was processed.
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('with a redirect to the sign-in (/login)');
  });

  it('a sign-in that sets a cookie the app never asks for, on an app that takes posts from anyone', async () => {
    const { result } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') return redirect(res, '/', 'theme=dark; Path=/');
      if (req.method === 'POST') res.statusCode = 200;
    });
    expect(result.outcome).toBe('error');
    expect(result.summary).toBe('The lab could not confirm the declared sign-in, so the check did not run.');
  });

  it('does not pass when every input redirects to the sign-in with a trailing slash', async () => {
    const { result, probe } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') {
        if (!correctPassword(req)) return void (res.statusCode = 401);
        return redirect(res, '/dashboard', `sid=${SESSION}; Path=/`);
      }
      if (req.method === 'GET' && req.path === '/dashboard' && !signedIn(req)) return redirect(res, '/login');
      if (req.method === 'POST' && req.path === '/notes') return redirect(res, '/login/?error=1');
    });
    expect(result.outcome).toBe('error');
    expect(probe.submissions[0]).toEqual({ status: 302, toSignIn: true, accepted: false, location: '/login/?error=1' });
  });

  it('a working sign-in whose posts are still sent back to the sign-in page', async () => {
    const { result } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') return correctPassword(req) ? redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`) : redirect(res, '/login?error=1');
      if (req.method === 'POST') return redirect(res, '/login?next=%2Fnotes');
    });
    expect(result.outcome).toBe('error');
    expect(result.summary).toBe('The app did not accept every declared input, so the check has no verdict.');
    expect(result.reason).toContain('answered HTTP 302 with a redirect to the sign-in (/login)');
  });

  it('passes an honest app with a public home page, confirming the session by a post without the cookie', async () => {
    const { result, probe } = await check((req, res, log) => {
      if (req.method === 'POST' && req.path === '/login') {
        if (!correctPassword(req)) return redirect(res, '/login?error=1');
        log(`sign-in ok for ${req.form.get('username')}`);
        return redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`);
      }
      if (req.method === 'POST' && req.path === '/notes') {
        if (!signedIn(req)) return redirect(res, '/login');
        log(`saved note { length: ${req.form.get('body')?.length} }`);
        return redirect(res, '/');
      }
    }, { status: 302, location: '/' });
    expect(probe.session).toEqual({ target: 'redirect', withCookies: 200, withoutCookies: 200 });
    expect(probe.control).toEqual({ status: 302, toSignIn: true });
    expect(result.outcome).toBe('pass');
  });

  it('passes legitimate inputs when the stranger is redirected to the slash variant of sign-in', async () => {
    const { result, probe } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') {
        if (!correctPassword(req)) return void (res.statusCode = 401);
        return redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`);
      }
      if (req.method === 'POST' && req.path === '/notes') {
        if (!signedIn(req)) return redirect(res, 'login/?next=notes');
        res.statusCode = 201;
      }
    });
    expect(probe.control).toEqual({ status: 302, toSignIn: true });
    expect(probe.submissions.length).toBeGreaterThan(0);
    for (const submission of probe.submissions) expect(submission).toEqual({ status: 201, toSignIn: false, accepted: true });
    expect(result.outcome).toBe('pass');
  });

  it('passes an honest app whose sign-in leads to a page that needs the session', async () => {
    const { result, probe } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') return correctPassword(req) ? redirect(res, '/dashboard', `sid=${SESSION}; Path=/`) : redirect(res, '/login');
      if (req.method === 'GET' && req.path === '/dashboard' && !signedIn(req)) return redirect(res, '/login');
      if (req.method === 'POST' && req.path === '/notes') res.statusCode = 201;
    });
    expect(probe.session).toEqual({ target: 'redirect', withCookies: 200, withoutCookies: 302 });
    expect(result.outcome).toBe('pass');
  });

  it.each([404, 405, 400, 422])('passes an honest app with a public home page that answers a stranger with HTTP %i', async (status) => {
    const { result, probe } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') return correctPassword(req) ? redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`) : redirect(res, '/login?error=1');
      if (req.method === 'POST' && req.path === '/notes') res.statusCode = signedIn(req) ? 201 : status;
    });
    expect(probe.control).toEqual({ status, toSignIn: false });
    expect(result.outcome).toBe('pass');
  });

  it('passes an honest app that sends a stranger to a page other than the declared sign-in, when the signed-in post got a success status', async () => {
    const { result, probe } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') return correctPassword(req) ? redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`) : redirect(res, '/login?error=1');
      if (req.method === 'POST' && req.path === '/notes') {
        if (!signedIn(req)) return redirect(res, '/welcome');
        res.statusCode = 201;
      }
    });
    expect(probe.control).toEqual({ status: 302, toSignIn: false });
    expect(result.outcome).toBe('pass');
  });

  it('gives no verdict when a stranger is rate limited: that says nothing about the session', async () => {
    const { result } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') return redirect(res, '/', 'theme=dark; Path=/');
      if (req.method === 'POST') res.statusCode = req.cookie ? 200 : 429;
    });
    expect(result.outcome).toBe('error');
    expect(result.summary).toBe('The lab could not confirm the declared sign-in, so the check did not run.');
  });

  it('reports the names of the cookies the sign-in set, and never a value', async () => {
    const { probe } = await check((req, res) => {
      if (req.method === 'POST' && req.path === '/login') return redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`);
      if (req.method === 'POST' && req.path === '/notes') res.statusCode = signedIn(req) ? 201 : 401;
    });
    expect(probe.signIn).toEqual({ status: 302, cookieCount: 1, cookieNames: ['sid'] });
  });

  it('fails an app with a confirmed session that logs the body', async () => {
    const { result } = await check((req, res, log) => {
      if (req.method === 'POST' && req.path === '/login') return correctPassword(req) ? redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`) : redirect(res, '/login');
      if (req.method === 'POST' && req.path === '/notes') {
        if (!signedIn(req)) return void (res.statusCode = 401);
        log(`note ${req.form.get('title')} / ${req.form.get('body')}`);
        return redirect(res, '/');
      }
    });
    expect(result.outcome).toBe('fail');
  });
});

describe('input-logging: what the app printed counts even when the sign-in failed', () => {
  const RUNS: Array<[string, Parameters<typeof serve>[0], string]> = [
    ['is refused with HTTP 401', (req, res, log) => { if (req.path === '/login') { log(`login ${req.form.get('password')}`); res.statusCode = 401; } }, 'answered HTTP 401'],
    ['redirects without a cookie', (req, res, log) => { if (req.path === '/login') { log(`login ${req.form.get('password')}`); redirect(res, '/login?error=1'); } }, 'without setting a cookie'],
    ['sets a cookie that shows no session', (req, res, log) => { if (req.path === '/login') { log(`login ${req.form.get('password')}`); redirect(res, '/', 'theme=dark; Path=/'); } }, 'nothing showed that it signed the lab in'],
    ['gets no answer', (req, res, log) => { if (req.path === '/login') { log(`login ${req.form.get('password')}`); res.destroy(); } }, 'got no response'],
  ];
  it.each(RUNS)('keeps the logged password, and evaluates no field, when the sign-in %s', async (_name, app, why) => {
    const { result, probe } = await check(app);
    expect(probe.signInSentAt).toEqual(expect.any(Number));
    expect(result.outcome).toBe('fail');
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([['sign-in-password', 'violated']]);
    expect(result.observations[0]!.evidence[0]!.data.lines).toEqual(['login [password]']);
    expect(result.summary).toContain(why);
    expect(result.summary).toContain('No other result is given for the declared inputs');
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });

  it('keeps a logged entry when the session could not be confirmed, and clears nothing else', async () => {
    const { result } = await check((req, res, log) => {
      if (req.path === '/login') return redirect(res, '/', 'theme=dark; Path=/');
      if (req.method === 'POST') log(`title ${req.form.get('title')}`);
    });
    expect(result.outcome).toBe('fail');
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([['input:/notes:title', 'violated']]);
  });
});

describe('input-logging: the control sign-in with a wrong password', () => {
  it('a refused sign-in whose flash cookie opens an error page, and lets posts through to nowhere, gives no verdict', async () => {
    const { result, probe } = await check((req, res) => {
      if (req.path === '/login') return redirect(res, '/login/failed', 'flash=bad; Path=/; HttpOnly');
      // With the flash cookie every request is answered politely; a stranger is sent to the sign-in.
      if (!req.cookie.includes('flash=')) return redirect(res, '/login');
    });
    expect(probe.session).toEqual({ target: 'redirect', withCookies: 200, withoutCookies: 302 });
    expect(probe.wrongPassword).toEqual({ status: 302, sameCookies: true, page: 200, post: { status: 200, toSignIn: false } });
    expect(result.outcome).toBe('error');
    expect(result.summary).toBe('The lab could not confirm the declared sign-in, so the check did not run.');
    expect(result.reason).toContain('one with the cookies of a sign-in with a wrong password');
  });

  it('comes after the submissions, so an app that ends its sessions after a wrong password is still judged', async () => {
    let session = SESSION;
    const { result } = await check((req, res) => {
      if (req.path === '/login') {
        if (correctPassword(req)) return redirect(res, '/', `sid=${session}; Path=/; HttpOnly`);
        session = `${SESSION}-2`;
        res.statusCode = 401;
        return;
      }
      if (req.method === 'POST') res.statusCode = req.cookie === `sid=${session}` ? 201 : 401;
    });
    expect(session).not.toBe(SESSION);
    expect(result.outcome).toBe('pass');
  });

  it('regression: an app that locks the account after a wrong password shows nothing about the first sign-in', async () => {
    let locked = false;
    const { result } = await check((req, res) => {
      if (req.path === '/login') {
        if (correctPassword(req) && !locked) return redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`);
        locked = true;
        res.statusCode = 401;
        return;
      }
      if (req.method === 'POST') res.statusCode = signedIn(req) && !locked ? 201 : 401;
    });
    expect(result.outcome).toBe('error');
    expect(result.summary).toBe('The lab could not confirm the declared sign-in, so the check did not run.');
  });

  // Every sign-in is refused, and the route takes any text that is long enough from anyone: the
  // control posts were refused for their text, which was read as the refusal of a stranger.
  it.each([400, 422])('regression: control posts refused for their text (HTTP %i) confirm nothing', async (status) => {
    const { result, probe } = await check((req, res) => {
      if (req.path === '/login') return redirect(res, '/', 'flash=bad; Path=/; HttpOnly');
      if (req.method === 'POST') res.statusCode = (req.form.get('body') ?? '').startsWith('lab control request') ? status : 201;
    });
    expect(probe.submissions.every((s) => s.status === 201)).toBe(true);
    expect(probe.control).toEqual({ status, toSignIn: false });
    expect(probe.controlSignedIn).toEqual({ status, toSignIn: false });
    expect(result.outcome).toBe('error');
    expect(result.summary).toBe('The lab could not confirm the declared sign-in, so the check did not run.');
  });

  it('still confirms the session of an app that takes the same title only once', async () => {
    const titles = new Set<string>();
    const { result } = await check((req, res) => {
      if (req.path === '/login') return correctPassword(req) ? redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`) : redirect(res, '/login');
      if (req.method !== 'POST') return;
      if (!signedIn(req)) return redirect(res, '/login');
      const title = req.form.get('title') ?? '';
      res.statusCode = titles.has(title) ? 409 : 201;
      titles.add(title);
    });
    expect(result.outcome).toBe('pass');
  });

  it('an app that logs only the refused password is not said to log the sign-in password', async () => {
    const { result } = await check((req, res, log) => {
      if (req.path === '/login') {
        if (correctPassword(req)) return redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`);
        log(`refused password ${req.form.get('password')}`);
        res.statusCode = 401;
        return;
      }
      if (req.method === 'POST') res.statusCode = signedIn(req) ? 201 : 401;
    });
    expect(result.outcome).toBe('pass');
    expect(result.observations.find((o) => o.key === 'sign-in-password')?.status).toBe('satisfied');
  });

  it('masks the refused password in lines kept as evidence', async () => {
    const seen: string[] = [];
    const { result } = await check((req, res, log) => {
      if (req.path === '/login') {
        seen.push(req.form.get('password') ?? '');
        log(`passwords so far: ${seen.join(' then ')}`);
        if (correctPassword(req)) return redirect(res, '/', `sid=${SESSION}; Path=/; HttpOnly`);
        res.statusCode = 401;
        return;
      }
      if (req.method === 'POST') res.statusCode = signedIn(req) ? 201 : 401;
    });
    expect(seen).toHaveLength(3);
    expect(result.outcome).toBe('fail');
    for (const password of seen) expect(JSON.stringify(result)).not.toContain(password);
  });
});
