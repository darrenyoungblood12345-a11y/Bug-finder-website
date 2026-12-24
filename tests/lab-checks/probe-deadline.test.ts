import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { probeRequests, probeTimeMs, runInputProbe, runSignInProbe, stepTimeMs } from '../../lab-probe/probe.mjs';
import type { InputProbeResult } from '../../lab-probe/probe.mjs';
import { inputLoggingResult, parseInputProbeOutput } from '../../src/lab/checks/input-logging.ts';
import type { InputLoggingInput } from '../../src/lab/checks/input-logging.ts';
import type { InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { parseProbeOutput, sessionCookieResult, sessionEstablished } from '../../src/lab/checks/session-cookie.ts';
import { submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const PASSWORD = 'Right-Password-0123456789';
const SIGN_IN = { path: '/login', usernameField: 'username', passwordField: 'password' };
const SUBMISSIONS = [1, 2, 3].map((n) => ({ path: '/notes', fields: { body: `note ${n}` } }));
const REQUEST_MS = 5000;

let server: Server | null = null;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

/**
 * An app that makes a probe ask everything it can: the refused sign-in sets the same cookie and
 * leads to a page of its own. `answers` decides per request whether it is answered at all.
 */
async function serve(answers: (request: string, count: number) => boolean = () => true) {
  const seen: string[] = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url === '/') return void res.end('up');
      const right = req.method === 'POST' && req.url === '/login' ? body.includes(PASSWORD) : (req.headers.cookie ?? '').includes('sid=right');
      const request = `${req.method} ${req.url} ${right ? 'right' : 'other'}`;
      seen.push(request);
      if (!answers(request, seen.length)) return;
      if (req.url === '/login') res.writeHead(302, { Location: right ? '/home' : '/failed/1', 'Set-Cookie': `sid=${right ? 'right' : 'wrong'}; HttpOnly` });
      else if (req.url === '/home') res.writeHead(right ? 200 : 302, right ? {} : { Location: '/login' });
      else if (req.url === '/notes') res.writeHead(right ? 303 : 401, right ? { Location: '/home' } : {});
      res.end();
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const options = (baseUrl: string, endsInMs?: number) => ({
  baseUrl, username: 'u', password: PASSWORD, startupTimeoutMs: 2000, requestTimeoutMs: REQUEST_MS, ...(endsInMs === undefined ? {} : { endsAt: Date.now() + endsInMs }),
});
const refusedSignIn = (request: string) => request === 'POST /login other';

describe('how long a probe may take', () => {
  it('counts every request the probes make, controls included', async () => {
    const cookie = await serve();
    expect((await runSignInProbe(options(cookie.baseUrl))).wrongPassword?.ownPage).toBeDefined();
    expect(cookie.seen).toHaveLength(probeRequests(null));
    server!.close();
    const input = await serve();
    expect((await runInputProbe({ ...options(input.baseUrl), signIn: SIGN_IN, submissions: SUBMISSIONS })).wrongPassword?.post).toBeDefined();
    expect(input.seen).toHaveLength(probeRequests({ signIn: SIGN_IN, submissions: SUBMISSIONS }));
    server!.close();
    const open = await serve();
    await runInputProbe({ ...options(open.baseUrl), signIn: null, submissions: SUBMISSIONS });
    expect(open.seen).toHaveLength(probeRequests({ signIn: null, submissions: SUBMISSIONS }));
  });

  it('has room for the start of the app and for every request at its longest', () => {
    const limits = { startupTimeoutMs: 20_000, requestTimeoutMs: 5000 };
    expect(probeTimeMs({ ...limits, inputs: null })).toBeGreaterThan(20_000 + 9 * 5000);
    expect(probeTimeMs({ ...limits, inputs: { signIn: SIGN_IN, submissions: SUBMISSIONS } })).toBeGreaterThan(20_000 + 16 * 5000);
  });

  it('gives a step its own limit while the steps after it still fit, and half of what is left otherwise', () => {
    expect(stepTimeMs(5000, 30_000, 20_000)).toBe(5000);
    expect(stepTimeMs(5000, 23_000, 20_000)).toBe(5000);
    expect(stepTimeMs(5000, 4000, 20_000)).toBe(2000);
    expect(stepTimeMs(5000, 0, 20_000)).toBe(0);
    expect(stepTimeMs(5000, Number.POSITIVE_INFINITY, 20_000)).toBe(5000);
  });
});

describe('a probe that has to be done by a given time', () => {
  it('regression: reports the real sign-in and says so when the control gets no answer in time', async () => {
    const { baseUrl } = await serve((request) => !refusedSignIn(request));
    const started = performance.now();
    const result = await runSignInProbe(options(baseUrl, 800));
    expect(performance.now() - started).toBeLessThan(3000);
    expect(result).toMatchObject({ reachable: true, signIn: { status: 302 }, session: { withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 0 }, outOfTime: true });
    expect(parseProbeOutput(JSON.stringify(result))).toEqual(result);

    const checked = sessionCookieResult({ probe: result, startupTimeoutMs: 2000, durationMs: 1 });
    expectValidResult(checked);
    expect(checked.outcome).toBe('error');
    expect(checked.reason).toContain('The time for this check ran out before every request that confirms it was made and answered.');
  });

  it('regression: keeps the answers to the submissions when the controls after them get none in time', async () => {
    const { baseUrl } = await serve((request) => !refusedSignIn(request));
    const started = performance.now();
    const result = await runInputProbe({ ...options(baseUrl, 800), signIn: SIGN_IN, submissions: SUBMISSIONS });
    expect(performance.now() - started).toBeLessThan(3000);
    expect(result.submissions.map((s) => s.status)).toEqual([303, 303, 303]);
    expect(result).toMatchObject({ wrongPassword: { status: 0 }, outOfTime: true });
    expect(parseInputProbeOutput(JSON.stringify(result))).toEqual(result);
  });

  it('makes no request that has no time left, and lists only the submissions it made', async () => {
    const { baseUrl, seen } = await serve((request) => request !== 'POST /notes right');
    const many = Array.from({ length: 30 }, () => SUBMISSIONS[0]!);
    const result = await runInputProbe({ ...options(baseUrl, 700), signIn: SIGN_IN, submissions: many });
    expect(result.outOfTime).toBe(true);
    expect(result.submissions.length).toBe(seen.filter((request) => request === 'POST /notes right').length);
    expect(result.submissions.length).toBeLessThan(many.length);
    expect(result.submissions.every((s) => s.status === 0)).toBe(true);
    expect(result.wrongPassword).toEqual({ status: 0 });
    expect(seen).not.toContain('POST /login other');
  });

  it('says that time ran out when the app had less than its time to start, and not otherwise', async () => {
    const unused = 'http://127.0.0.1:9';
    expect(await runSignInProbe(options(unused, 300))).toMatchObject({ reachable: false, outOfTime: true });
    const full = await runSignInProbe({ ...options(unused), startupTimeoutMs: 300 });
    expect(full).toMatchObject({ reachable: false });
    expect(full.outOfTime).toBeUndefined();
  });

  it('takes the time from LAB_PROBE_ENDS_AT when it runs alone, and prints its line before that', async () => {
    const { baseUrl } = await serve((request) => !refusedSignIn(request));
    const script = fileURLToPath(new URL('../../lab-probe/probe.mjs', import.meta.url));
    const env = { PATH: process.env.PATH ?? '', LAB_SYNTHETIC_USER: 'u', LAB_SYNTHETIC_PASSWORD: PASSWORD, LAB_PROBE_REQUEST_TIMEOUT_MS: '60000', LAB_PROBE_ENDS_AT: String(Date.now() + 2500) };
    const stdout = await new Promise<string>((resolve) => execFile(process.execPath, [script, baseUrl], { env, timeout: 15_000 }, (_error, out) => resolve(String(out))));
    expect(parseProbeOutput(stdout)).toMatchObject({ signIn: { status: 302 }, outOfTime: true });
  }, 20_000);
});

describe('what the lab makes of a probe that did not get to everything', () => {
  const MANIFEST: InputManifest = { signIn: SIGN_IN, inputs: [{ path: '/notes', label: 'New note', fields: ['title', 'body'] }] };
  const CONFIRMED = { signIn: { status: 302, cookieCount: 1 }, session: { target: 'redirect' as const, withCookies: 200, withoutCookies: 302 } };
  const REFUSED = { status: 401, sameCookies: false, page: 302 };
  const AGAIN = { status: 302, page: 200 };

  async function check(probe: InputProbeResult | null, output: (plan: { value: string }[]) => string, over: Partial<InputLoggingInput> = {}, manifest = MANIFEST) {
    const written = await writeTraffic(fakeWriters().writers, manifest.inputs, new AbortController().signal);
    if (!written.ok) throw new Error(written.reason);
    const result = inputLoggingResult({
      manifest, writings: written.writings, submissions: submissionsFrom(written.writings, manifest.inputs), probe, output: output(written.writings), outputComplete: true,
      password: PASSWORD, startupTimeoutMs: 2000, durationMs: 1, ...over,
    });
    expectValidResult(result);
    return result;
  }
  const posts = (count: number) => Array.from({ length: count }, () => ({ status: 303, toSignIn: false, accepted: true }));

  it('never passes without the control, and still fails on a marker in the output', async () => {
    const probe: InputProbeResult = { reachable: true, ...CONFIRMED, wrongPassword: { status: 0 }, submissions: posts(4), error: null, outOfTime: true };
    const quiet = await check(probe, () => 'listening\n');
    expect(quiet).toMatchObject({ outcome: 'error', observations: [], summary: 'The time for this check ran out before the lab could confirm the declared sign-in, so it has no verdict.' });
    const leaked = await check(probe, (w) => `saved ${w[0]!.value}\n`);
    expect(leaked.outcome).toBe('fail');
    expect(leaked.observations.map((o) => [o.key, o.status])).toEqual([['input:/notes:title', 'violated']]);
  });

  it('says that the time ran out, not that the app refused, when submissions were not made', async () => {
    const probe: InputProbeResult = { reachable: true, ...CONFIRMED, wrongPassword: REFUSED, signedInAgain: AGAIN, submissions: posts(2), error: null, outOfTime: true };
    const quiet = await check(probe, () => 'listening\n');
    expect(quiet).toMatchObject({ outcome: 'error', summary: 'The time for this check ran out before every declared input was submitted, so it has no verdict.' });
    expect(quiet.reason).toContain('2 submissions of 4 were not made or not answered in the time this check had left: POST /notes was not made');
    const leaked = await check(probe, (w) => `saved ${w[0]!.value}\n`);
    expect(leaked.outcome).toBe('fail');
    // The other field was submitted only twice, so nothing is said about it.
    expect(leaked.observations.map((o) => o.key)).toEqual(['input:/notes:title', 'sign-in-password']);
    expect(leaked.summary).toContain('1 field could not be confirmed because the app did not accept the submission, or the time for the check ran out first.');
  });

  it('keeps what is in the output when the probe did not report at all, and concludes nothing else', async () => {
    for (const manifest of [MANIFEST, { ...MANIFEST, signIn: null }]) {
      const quiet = await check(null, () => 'listening\n', { startupOutput: null }, manifest);
      expect(quiet).toMatchObject({ outcome: 'error', observations: [], summary: 'The input probe did not return a readable result, so the check has no verdict.' });
      const leaked = await check(null, (w) => `saved ${w[0]!.value}\n`, { startupOutput: null }, manifest);
      expect(leaked.outcome).toBe('fail');
      expect(leaked.observations.map((o) => [o.key, o.status])).toEqual([['input:/notes:title', 'violated']]);
      expect(leaked.observations[0]!.evidence.filter((e) => e.type === 'note').map((e) => e.data.in_logs)).toEqual([true, null, null, null]);
    }
  });

  it('does not say where a password in the output came from when it is not known when it was sent', async () => {
    const result = await check(null, () => `config ${PASSWORD}\n`, { startupOutput: null });
    expect(result.outcome).toBe('fail');
    expect(result.summary).toMatch(/^The app printed the synthetic password to its logs\./);
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]).toMatchObject({ key: 'sign-in-password', status: 'violated', title: 'Synthetic password written to the logs', location: { step: 'app start-up or POST /login' } });
    expect(result.observations[0]!.observed).toContain('could not tell which of the two it printed');
  });

  it('does not take an app for one that cannot start when it had less than its time', async () => {
    const probe: InputProbeResult = { reachable: false, signIn: null, submissions: [], error: 'no HTTP response within 300 ms', outOfTime: true };
    const summary = 'The time for this check ran out before the app answered, so it has no verdict.';
    expect(await check(probe, () => '')).toMatchObject({ outcome: 'error', summary });
    expect(await check(probe, () => '', { exitCode: 1 })).toMatchObject({ summary: 'The app could not be started, so the check did not run.' });
    expect(sessionCookieResult({ probe: { reachable: false, signIn: null, error: 'x', outOfTime: true }, startupTimeoutMs: 2000, durationMs: 1 })).toMatchObject({ outcome: 'error', summary });
  });

  it('confirms no session while the page of the refused sign-in has not answered', () => {
    const session = CONFIRMED.session;
    const control = (withCookies: number, withoutCookies: number) => ({ status: 302, sameCookies: true, page: 302, ownPage: { withCookies, withoutCookies } });
    expect(sessionEstablished(session, control(200, 200), AGAIN)).toBe(true);
    expect(sessionEstablished(session, control(404, 0), AGAIN)).toBe(true);
    expect(sessionEstablished(session, control(0, 0), AGAIN)).toBe(false);
    expect(sessionEstablished(session, control(200, 0), AGAIN)).toBe(false);
    expect(sessionEstablished(session, { ...control(0, 0), sameCookies: false }, AGAIN)).toBe(true);
  });
});
