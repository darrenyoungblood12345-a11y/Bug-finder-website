import { z } from 'zod';
import { CHECK_SESSION_COOKIE_HTTPONLY, SCENARIO_SYNTHETIC_SIGN_IN } from '../../checks/catalog.ts';
import type { CheckResultV1, EvidenceV1, JsonValue } from '../contract.ts';
import type { ProbeResult } from '../../../lab-probe/probe.mjs';
import { clipText, noVerdictResult } from './common.ts';

export type { ProbeResult, ProbeCookie } from '../../../lab-probe/probe.mjs';

/** Shape of what the probe prints. Anything else coming out of a container is rejected. */
export const probeResultSchema = z.strictObject({
  reachable: z.boolean(),
  signIn: z
    .strictObject({
      status: z.number().int().min(0).max(999),
      cookies: z
        .array(
          z.strictObject({
            name: z.string().max(100),
            valueLength: z.number().int().min(0).max(1_000_000),
            attributes: z.array(z.string().max(100)).max(20),
            httpOnly: z.boolean(),
            secure: z.boolean(),
            sameSite: z.string().max(100).nullable(),
          }),
        )
        .max(20),
    })
    .nullable(),
  error: z.string().max(1000).nullable(),
});

/** Parses probe stdout: the last non-empty line must be one JSON object of the right shape. */
export function parseProbeOutput(stdout: string): ProbeResult | null {
  const lines = stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  const last = lines.at(-1);
  if (!last || last.length > 64 * 1024) return null;
  let value: unknown;
  try {
    value = JSON.parse(last);
  } catch {
    return null;
  }
  const parsed = probeResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export interface SessionCookieInput {
  probe: ProbeResult;
  startupTimeoutMs: number;
  durationMs: number;
  /** Exit code of the app process, when it had exited. */
  exitCode?: number | null;
  /** Last lines the app wrote, already clipped by the caller. */
  logTail?: string | null;
}

const KIND = 'assertion' as const;
const EXPECTED = 'Every cookie set by the sign-in response carries the HttpOnly attribute.';
const REMEDIATION =
  'Set the HttpOnly attribute on the session cookie so page scripts cannot read it. ' +
  'For example: "Set-Cookie: sid=<id>; Path=/; HttpOnly; SameSite=Lax", ' +
  'or with a cookie options object: { httpOnly: true, sameSite: "lax", path: "/" }.';

function quoteNames(names: string[]): string {
  return names.map((name) => `"${name || '(unnamed)'}"`).join(', ');
}

export function sessionCookieResult(input: SessionCookieInput): CheckResultV1 {
  const { probe, durationMs } = input;
  const check = CHECK_SESSION_COOKIE_HTTPONLY;

  if (!probe.reachable) {
    const seconds = Math.round(input.startupTimeoutMs / 100) / 10;
    let reason = `The app did not start within ${seconds} seconds`;
    if (typeof input.exitCode === 'number') reason += ` (it exited with code ${input.exitCode})`;
    reason += '.';
    if (input.logTail) reason += ` Last output: ${clipText(input.logTail, 500)}`;
    return noVerdictResult(check, KIND, 'error', 'The app could not be started, so the check did not run.', reason, durationMs);
  }

  const signIn = probe.signIn;
  if (!signIn) {
    const detail = probe.error ? ` (${clipText(probe.error, 300)})` : '';
    return noVerdictResult(
      check,
      KIND,
      'error',
      'The synthetic sign-in did not complete, so the check did not run.',
      `The synthetic sign-in request did not get a response${detail}, so the cookie attribute could not be checked.`,
      durationMs,
    );
  }

  if (signIn.status < 200 || signIn.status > 399 || signIn.cookies.length === 0) {
    const what = signIn.cookies.length === 0 ? 'set no cookie' : 'was not a success or a redirect';
    return noVerdictResult(
      check,
      KIND,
      'error',
      'The synthetic sign-in did not return a cookie, so the check did not run.',
      `The synthetic sign-in response (HTTP ${signIn.status}) ${what}. The sign-in did not return a cookie, so the HttpOnly attribute could not be checked.`,
      durationMs,
    );
  }

  const missing = signIn.cookies.filter((cookie) => !cookie.httpOnly);
  const present = signIn.cookies.filter((cookie) => cookie.httpOnly);
  const violated = missing.length > 0;

  const parts: string[] = [];
  if (missing.length > 0) {
    parts.push(`${missing.length === 1 ? 'Cookie' : 'Cookies'} ${quoteNames(missing.map((c) => c.name))}: HttpOnly attribute absent.`);
  }
  if (present.length > 0) {
    parts.push(`${present.length === 1 ? 'Cookie' : 'Cookies'} ${quoteNames(present.map((c) => c.name))}: HttpOnly attribute present.`);
  }
  const observed = clipText(`The sign-in response (HTTP ${signIn.status}) set ${signIn.cookies.length} cookie(s). ${parts.join(' ')}`, 1000);

  const cookieData: JsonValue[] = signIn.cookies.map((cookie) => ({
    name: cookie.name,
    attributes: cookie.attributes,
    value: '[redacted]',
  }));
  const evidence: EvidenceV1 = {
    type: 'response_header',
    summary: `Set-Cookie headers of the synthetic sign-in response (HTTP ${signIn.status}), with cookie values removed.`,
    data: { status: signIn.status, cookies: cookieData },
    redactions: signIn.cookies.slice(0, 20).map((cookie) => `cookie "${cookie.name}" value (${cookie.valueLength} characters)`),
  };

  return {
    check: { id: check.id, version: check.version },
    kind: KIND,
    outcome: violated ? 'fail' : 'pass',
    summary: violated
      ? `The sign-in response set ${quoteNames(missing.map((c) => c.name))} without HttpOnly.`
      : 'Every cookie set by the sign-in response carries HttpOnly.',
    reason: null,
    observations: [
      {
        key: 'session-cookie',
        title: violated ? 'Session cookie set without HttpOnly' : 'Session cookie set with HttpOnly',
        status: violated ? 'violated' : 'satisfied',
        severity: 'medium',
        expected: EXPECTED,
        observed,
        location: { type: 'scenario', scenario: SCENARIO_SYNTHETIC_SIGN_IN, step: 'sign-in response' },
        remediation: violated ? REMEDIATION : null,
        evidence: [evidence],
      },
    ],
    duration_ms: Math.max(0, Math.round(durationMs)),
  };
}
