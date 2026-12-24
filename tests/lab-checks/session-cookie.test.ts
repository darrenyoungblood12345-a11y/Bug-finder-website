import { describe, expect, it } from 'vitest';
import { CHECK_SESSION_COOKIE_HTTPONLY, SCENARIO_SYNTHETIC_SIGN_IN } from '../../src/checks/catalog.ts';
import { parseProbeOutput, sessionCookieResult } from '../../src/lab/checks/session-cookie.ts';
import type { ProbeResult } from '../../src/lab/checks/session-cookie.ts';
import { checkResultSchema } from '../../src/lab/contract.ts';
import { expectValidResult } from './helpers.ts';

const cookie = (name: string, httpOnly: boolean, valueLength = 43) => ({
  name,
  valueLength,
  attributes: httpOnly ? ['Path=/', 'HttpOnly', 'SameSite=Lax'] : ['Path=/', 'SameSite=Lax'],
  unknownAttributes: 0,
  httpOnly,
  secure: false,
  sameSite: 'Lax',
});

type TestCookie = ReturnType<typeof cookie>;
/** A sign-in as the probe reports it when every cookie is listed. */
const signIn = (status: number, cookies: TestCookie[]) => ({
  status,
  cookieCount: cookies.length,
  withoutHttpOnly: cookies.filter((c) => !c.httpOnly).length,
  cookies,
});

/** The follow-up the probe makes after a successful sign-in: accepted with the cookies, turned away without. */
const CONFIRMED = { target: 'redirect' as const, withCookies: 200, withoutCookies: 302 };

/** The control sign-in with a wrong password: refused, and the page stays closed. */
const REFUSED = { status: 401, sameCookies: false, page: 302 };
/** The sign-in with the right password after it, which opens the page once more. */
const AGAIN = { status: 302, page: 200 };

function map(probe: ProbeResult, extra: { exitCode?: number | null; logTail?: string | null } = {}) {
  const result = sessionCookieResult({ probe, startupTimeoutMs: 10_000, durationMs: 12, ...extra });
  expectValidResult(result);
  expect(result.check).toEqual(CHECK_SESSION_COOKIE_HTTPONLY);
  expect(result.kind).toBe('assertion');
  return result;
}

describe('sessionCookieResult', () => {
  it('unreachable app -> error naming the startup time and exit code', () => {
    const result = map({ reachable: false, signIn: null, error: 'x' }, { exitCode: 1, logTail: 'Cannot start' });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('did not start within 10 seconds');
    expect(result.reason).toContain('exited with code 1');
    expect(result.reason).toContain('Cannot start');
  });

  it('unreachable app without exit code', () => {
    const result = map({ reachable: false, signIn: null, error: null });
    expect(result.outcome).toBe('error');
    expect(result.reason).not.toContain('exited');
  });

  it('sign-in request failure -> error', () => {
    const result = map({ reachable: true, signIn: null, error: 'sign-in request failed: request timed out' });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('could not be checked');
  });

  it('non-2xx/3xx sign-in -> error, not pass or fail', () => {
    const result = map({ reachable: true, signIn: signIn(401, [cookie('sid', false)]), error: null });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('did not return a cookie');
  });

  it('no cookie -> error, not pass or fail', () => {
    const result = map({ reachable: true, signIn: signIn(302, []), error: null });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('did not return a cookie');
    expect(result.observations).toEqual([]);
  });

  it('every cookie HttpOnly -> pass with a satisfied observation', () => {
    const result = map({ reachable: true, signIn: signIn(302, [cookie('sid', true), cookie('csrf', true, 10)]), session: CONFIRMED, wrongPassword: REFUSED, signedInAgain: AGAIN, error: null });
    expect(result.outcome).toBe('pass');
    expect(result.observations).toHaveLength(1);
    const obs = result.observations[0]!;
    expect(obs.status).toBe('satisfied');
    expect(obs.key).toBe('session-cookie');
    expect(obs.remediation).toBeNull();
    expect(obs.observed).toContain('attribute present');
  });

  it('a cookie without HttpOnly -> fail with a violated observation and redacted evidence', () => {
    const result = map({ reachable: true, signIn: signIn(302, [cookie('sid', false), cookie('csrf', true, 10)]), session: CONFIRMED, wrongPassword: REFUSED, signedInAgain: AGAIN, error: null });
    expect(result.outcome).toBe('fail');
    const obs = result.observations[0]!;
    expect(obs).toMatchObject({
      key: 'session-cookie',
      status: 'violated',
      severity: 'medium',
      location: { type: 'scenario', scenario: SCENARIO_SYNTHETIC_SIGN_IN, step: 'sign-in response' },
    });
    expect(obs.expected).toContain('HttpOnly');
    expect(obs.observed).toContain('"sid": HttpOnly attribute absent');
    expect(obs.observed).toContain('"csrf": HttpOnly attribute present');
    expect(obs.remediation).toContain('Set-Cookie:');
    expect(obs.remediation).toContain('httpOnly: true');
    expect(obs.evidence).toHaveLength(1);
    const evidence = obs.evidence[0]!;
    expect(evidence.type).toBe('response_header');
    expect(evidence.data).toEqual({
      status: 302,
      cookie_count: 2,
      without_httponly: 1,
      cookies: [
        { name: 'sid', attributes: ['Path=/', 'SameSite=Lax'], value: '[redacted]' },
        { name: 'csrf', attributes: ['Path=/', 'HttpOnly', 'SameSite=Lax'], value: '[redacted]' },
      ],
      session_check: { target: 'redirect', with_cookies: 200, without_cookies: 302, after_wrong_password: 302, after_right_password_again: 200 },
    });
    expect(evidence.redactions).toEqual(['cookie "sid" value (43 characters)', 'cookie "csrf" value (10 characters)']);
  });
});

describe('sessionCookieResult regressions', () => {
  it('decides from the totals: 25 cookies with the last 5 unlisted and without HttpOnly -> fail', () => {
    // The probe lists those without HttpOnly first, but even a listing of only HttpOnly cookies
    // must not pass when the totals say some lack it.
    const listed = Array.from({ length: 20 }, (_, i) => cookie(`c${i}`, true));
    const result = map({ reachable: true, signIn: { status: 302, cookieCount: 25, withoutHttpOnly: 5, cookies: listed }, session: CONFIRMED, wrongPassword: REFUSED, signedInAgain: AGAIN, error: null });
    expect(result.outcome).toBe('fail');
    const obs = result.observations[0]!;
    expect(obs.status).toBe('violated');
    expect(obs.observed).toContain('set 25 cookie(s)');
    expect(obs.observed).toContain('20 of them are listed');
    expect(result.summary).toContain('5 of 25');
    expect(obs.evidence[0]?.summary).toContain('20 of 25 cookies are listed; 5 lack HttpOnly');
    expect(obs.evidence[0]?.data).toMatchObject({ cookie_count: 25, without_httponly: 5 });
  });

  it('20 cookies with 100-character names stay inside the contract limits', () => {
    const cookies = Array.from({ length: 20 }, (_, i) => cookie(`${'n'.repeat(98)}${String(i).padStart(2, '0')}`, false, 999_999));
    for (const extra of [0, 30]) {
      const result = map({ reachable: true, signIn: { status: 302, cookieCount: 20 + extra, withoutHttpOnly: 20 + extra, cookies }, session: CONFIRMED, wrongPassword: REFUSED, signedInAgain: AGAIN, error: null });
      expect(checkResultSchema.safeParse(result).success).toBe(true);
      expect(result.outcome).toBe('fail');
      expect(result.summary.length).toBeLessThanOrEqual(1000);
      expect(result.summary).toContain(`and ${17 + extra} more`);
    }
  });

  it('reports how many unrecognized attributes were removed, never their text', () => {
    const odd = { ...cookie('sid', false), unknownAttributes: 1 };
    const result = map({ reachable: true, signIn: signIn(302, [odd]), session: CONFIRMED, wrongPassword: REFUSED, signedInAgain: AGAIN, error: null });
    expect(result.observations[0]?.evidence[0]?.data.cookies).toEqual([
      { name: 'sid', attributes: ['Path=/', 'SameSite=Lax'], value: '[redacted]', unrecognized_attributes_removed: 1 },
    ]);
  });
});

describe('parseProbeOutput', () => {
  it('accepts a valid last line', () => {
    expect(parseProbeOutput('noise\n{"reachable":false,"signIn":null,"error":null}\n')).toEqual({ reachable: false, signIn: null, error: null });
  });

  it('accepts totals larger than the listing', () => {
    const listed = Array.from({ length: 20 }, (_, i) => ({ ...cookie(`c${i}`, i < 5) }));
    const line = JSON.stringify({ reachable: true, signIn: { status: 302, cookieCount: 25, withoutHttpOnly: 15, cookies: listed }, error: null });
    expect(parseProbeOutput(line)?.signIn?.cookieCount).toBe(25);
  });

  it.each(['', 'not json', '{"reachable":true}', '[1,2]', '{"reachable":true,"signIn":null,"error":null,"extra":1}', `{"reachable":true,"signIn":{"status":200,"cookies":[{"name":"${'x'.repeat(200)}","valueLength":1,"attributes":[],"httpOnly":true,"secure":false,"sameSite":null}]},"error":null}`,
    // Totals that disagree with the listing.
    '{"reachable":true,"signIn":{"status":200,"cookieCount":1,"withoutHttpOnly":0,"cookies":[{"name":"a","valueLength":1,"attributes":[],"unknownAttributes":0,"httpOnly":false,"secure":false,"sameSite":null}]},"error":null}',
    '{"reachable":true,"signIn":{"status":200,"cookieCount":0,"withoutHttpOnly":0,"cookies":[{"name":"a","valueLength":1,"attributes":[],"unknownAttributes":0,"httpOnly":true,"secure":false,"sameSite":null}]},"error":null}',
    '{"reachable":true,"signIn":{"status":200,"cookieCount":1,"withoutHttpOnly":2,"cookies":[{"name":"a","valueLength":1,"attributes":[],"unknownAttributes":0,"httpOnly":false,"secure":false,"sameSite":null}]},"error":null}'])(
    'rejects %#',
    (text) => {
      expect(parseProbeOutput(text)).toBeNull();
    },
  );
});

describe('sessionCookieResult with hostile cookie text (regression)', () => {
  it('shows control and text-direction characters in names and attributes as plain text', () => {
    const hostile = { ...cookie('sid\u202e\u0000x', false), attributes: ['Path=/\u2066a\u0007', 'SameSite=Lax'] };
    const result = map({ reachable: true, signIn: signIn(200, [hostile]), session: CONFIRMED, wrongPassword: REFUSED, signedInAgain: AGAIN, error: null });
    expect(result.outcome).toBe('fail');
    expect(JSON.stringify(result)).not.toMatch(/\\u202e|\\u0000|\\u2066|\\u0007/);
    expect(JSON.stringify(result)).not.toMatch(/[\u0000-\u001f\u202e\u2066]/);
    expect(result.summary).toContain('sid');
  });
});
