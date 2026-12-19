import { describe, expect, it } from 'vitest';
import { CHECK_SESSION_COOKIE_HTTPONLY, SCENARIO_SYNTHETIC_SIGN_IN } from '../../src/checks/catalog.ts';
import { parseProbeOutput, sessionCookieResult } from '../../src/lab/checks/session-cookie.ts';
import type { ProbeResult } from '../../src/lab/checks/session-cookie.ts';
import { expectValidResult } from './helpers.ts';

const cookie = (name: string, httpOnly: boolean, valueLength = 43) => ({
  name,
  valueLength,
  attributes: httpOnly ? ['Path=/', 'HttpOnly', 'SameSite=Lax'] : ['Path=/', 'SameSite=Lax'],
  httpOnly,
  secure: false,
  sameSite: 'Lax',
});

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
    const result = map({ reachable: true, signIn: { status: 401, cookies: [cookie('sid', false)] }, error: null });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('did not return a cookie');
  });

  it('no cookie -> error, not pass or fail', () => {
    const result = map({ reachable: true, signIn: { status: 302, cookies: [] }, error: null });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('did not return a cookie');
    expect(result.observations).toEqual([]);
  });

  it('every cookie HttpOnly -> pass with a satisfied observation', () => {
    const result = map({ reachable: true, signIn: { status: 302, cookies: [cookie('sid', true), cookie('csrf', true, 10)] }, error: null });
    expect(result.outcome).toBe('pass');
    expect(result.observations).toHaveLength(1);
    const obs = result.observations[0]!;
    expect(obs.status).toBe('satisfied');
    expect(obs.key).toBe('session-cookie');
    expect(obs.remediation).toBeNull();
    expect(obs.observed).toContain('attribute present');
  });

  it('a cookie without HttpOnly -> fail with a violated observation and redacted evidence', () => {
    const result = map({ reachable: true, signIn: { status: 302, cookies: [cookie('sid', false), cookie('csrf', true, 10)] }, error: null });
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
      cookies: [
        { name: 'sid', attributes: ['Path=/', 'SameSite=Lax'], value: '[redacted]' },
        { name: 'csrf', attributes: ['Path=/', 'HttpOnly', 'SameSite=Lax'], value: '[redacted]' },
      ],
    });
    expect(evidence.redactions).toEqual(['cookie "sid" value (43 characters)', 'cookie "csrf" value (10 characters)']);
  });
});

describe('parseProbeOutput', () => {
  it('accepts a valid last line', () => {
    expect(parseProbeOutput('noise\n{"reachable":false,"signIn":null,"error":null}\n')).toEqual({ reachable: false, signIn: null, error: null });
  });

  it.each(['', 'not json', '{"reachable":true}', '[1,2]', '{"reachable":true,"signIn":null,"error":null,"extra":1}', `{"reachable":true,"signIn":{"status":200,"cookies":[{"name":"${'x'.repeat(200)}","valueLength":1,"attributes":[],"httpOnly":true,"secure":false,"sameSite":null}]},"error":null}`])(
    'rejects %#',
    (text) => {
      expect(parseProbeOutput(text)).toBeNull();
    },
  );
});
