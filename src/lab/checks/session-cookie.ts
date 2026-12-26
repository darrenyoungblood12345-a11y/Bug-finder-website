import { z } from 'zod';
import { CHECK_SESSION_COOKIE_HTTPONLY, SCENARIO_SYNTHETIC_SIGN_IN } from '../../checks/catalog.ts';
import type { CheckResultV1, EvidenceV1, JsonValue } from '../contract.ts';
import type { ProbeResult, ProbeSession, ProbeSignedInAgain, ProbeWrongPassword } from '../../../lab-probe/probe.mjs';
import { scriptsNotRunNote } from '../dependencies.ts';
import { redactText } from '../redact.ts';
import { clipText, noVerdictResult, plainText } from './common.ts';
import { startupDiagnostics, withoutTerminalCodes } from './output-lines.ts';

export type { ProbeResult, ProbeCookie, ProbeSession } from '../../../lab-probe/probe.mjs';

const MAX_LISTED_COOKIES = 20;

const httpStatus = z.number().int().min(0).max(999);

/** The control sign-in with a wrong password, as both probes report it. Optional: an older probe makes none. */
export const wrongPasswordSchema = z
  .strictObject({
    status: httpStatus,
    sameCookies: z.boolean().optional(),
    page: httpStatus.optional(),
    ownPage: z.strictObject({ withCookies: httpStatus, withoutCookies: httpStatus }).optional(),
    post: z.strictObject({ status: httpStatus, toSignIn: z.boolean() }).optional(),
  })
  .optional();

/** The sign-in with the right password after that one, as both probes report it. */
export const signedInAgainSchema = z
  .strictObject({
    status: httpStatus,
    page: httpStatus.optional(),
    post: z.strictObject({ status: httpStatus, toSignIn: z.boolean() }).optional(),
  })
  .optional();

/** Set by a probe that had too little time for all it does. What is missing is then unknown. */
export const outOfTimeSchema = z.literal(true).optional();

/** Shape of what the probe prints. Anything else coming out of a container is rejected. */
export const probeResultSchema = z.strictObject({
  reachable: z.boolean(),
  signIn: z
    .strictObject({
      status: z.number().int().min(0).max(999),
      cookieCount: z.number().int().min(0).max(100_000),
      withoutHttpOnly: z.number().int().min(0).max(100_000),
      cookies: z
        .array(
          z.strictObject({
            name: z.string().max(100),
            valueLength: z.number().int().min(0).max(1_000_000),
            attributes: z.array(z.string().max(100)).max(20),
            unknownAttributes: z.number().int().min(0).max(1_000_000),
            httpOnly: z.boolean(),
            secure: z.boolean(),
            sameSite: z.string().max(100).nullable(),
          }),
        )
        .max(MAX_LISTED_COOKIES),
    })
    // The totals must agree with the listing the probe makes: as many cookies as fit, those
    // without HttpOnly first.
    .refine((s) => s.withoutHttpOnly <= s.cookieCount, 'withoutHttpOnly exceeds cookieCount')
    .refine((s) => s.cookies.length === Math.min(s.cookieCount, MAX_LISTED_COOKIES), 'cookie listing does not match cookieCount')
    .refine(
      (s) => s.cookies.filter((c) => !c.httpOnly).length === Math.min(s.withoutHttpOnly, s.cookies.length),
      'cookie listing does not match withoutHttpOnly',
    )
    .nullable(),
  session: z
    .strictObject({
      target: z.enum(['redirect', 'root']),
      withCookies: z.number().int().min(0).max(999),
      withoutCookies: z.number().int().min(0).max(999),
    })
    .optional(),
  wrongPassword: wrongPasswordSchema,
  signedInAgain: signedInAgainSchema,
  error: z.string().max(1000).nullable(),
  outOfTime: outOfTimeSchema,
});

/** How an app answers a request for a page that needs a session it does not have. */
function turnedAway(status: number): boolean {
  return (status >= 300 && status <= 399) || status === 401 || status === 403;
}

function opened(status: number | undefined): boolean {
  return status !== undefined && status >= 200 && status <= 299;
}

/** A page that opens with an attempt's cookies and not without them. */
function opensOnlyWithCookies(page: { withCookies: number; withoutCookies: number }): boolean {
  return opened(page.withCookies) && turnedAway(page.withoutCookies);
}

/** A page of which that may still be so, because a request that decides it got no answer. */
function mayOpenOnlyWithCookies(page: { withCookies: number; withoutCookies: number }): boolean {
  return page.withCookies === 0 || (opened(page.withCookies) && page.withoutCookies === 0);
}

/**
 * Whether the app gave the wrong password an answer of its own. A server error, a locked account
 * or "too many requests" says nothing about how it treats a refused sign-in, so there is no control.
 */
export function wrongPasswordAnswered(control: ProbeWrongPassword | undefined): control is ProbeWrongPassword {
  return control !== undefined && control.status >= 200 && control.status <= 499 && control.status !== 423 && control.status !== 429;
}

/**
 * A sign-in is taken as successful, and its cookies as carrying the session, only when the page
 * it led to accepts the request with those cookies (2xx) and turns it away without them (a
 * redirect, 401 or 403), and also with the cookies of a sign-in with a wrong password. The last
 * part is what tells a session from the flash cookie of a refused sign-in, which can open an
 * error page. A wrong password that sets the same cookies and opens a page of its own with them
 * is treated like the real sign-in, so nothing tells the two apart, and the same goes when that
 * page did not answer. And the right password has to open the page once more after that: when it
 * does not, a locked account, a limit on sign-ins or an answer that differs every time may explain
 * why the wrong one was turned away. Anything else, including no follow-up or a missing control,
 * establishes nothing.
 */
export function sessionEstablished(session: ProbeSession | undefined, control: ProbeWrongPassword | undefined, again: ProbeSignedInAgain | undefined): boolean {
  if (!session || !opensOnlyWithCookies(session) || !again || !opened(again.page)) return false;
  if (!wrongPasswordAnswered(control) || control.page === undefined || !turnedAway(control.page)) return false;
  if (control.sameCookies === false || control.ownPage === undefined) return true;
  return !opensOnlyWithCookies(control.ownPage) && !mayOpenOnlyWithCookies(control.ownPage);
}

/** Text the app chose, with secret-like values removed, as plain text. */
function safeText(text: string): string {
  return plainText(redactText(text, 'output').text);
}

/**
 * What the output of an app that did not start says about it, without a first line that was cut
 * in two before it got here (its start, perhaps a name that marks a secret, is gone).
 */
function safeLogTail(tail: string): string {
  let text = tail;
  if (text.startsWith('...')) {
    const newline = text.indexOf('\n');
    text = newline === -1 ? '' : text.slice(newline + 1);
  }
  return startupDiagnostics(redactText(withoutTerminalCodes(text), 'output').text);
}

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
  /**
   * Last lines the app wrote, many more than are shown. They are redacted and only then clipped
   * here: clipped first, a secret could lose the start it is recognized by.
   */
  logTail?: string | null;
  /** Packages of the app whose install script the lab did not run. */
  scriptsNotRun?: readonly string[];
}

const KIND = 'assertion' as const;
const EXPECTED = 'Every cookie set by the sign-in response carries the HttpOnly attribute.';
const REMEDIATION =
  'Set the HttpOnly attribute on the session cookie so page scripts cannot read it. ' +
  'For example: "Set-Cookie: sid=<id>; Path=/; HttpOnly; SameSite=Lax", ' +
  'or with a cookie options object: { httpOnly: true, sameSite: "lax", path: "/" }.';

const NAMES_SHOWN = 3;

/** Quotes at most `max` names, then says how many more there are. */
function quoteNames(names: string[], total: number = names.length, max: number = NAMES_SHOWN): string {
  const shown = names.slice(0, max).map((name) => `"${clipText(name || '(unnamed)', 60)}"`);
  const more = total - shown.length;
  if (more <= 0) return shown.join(', ');
  return shown.length > 0 ? `${shown.join(', ')} and ${more} more` : `${more} cookie(s)`;
}

function statusText(status: number): string {
  return status === 0 ? 'nothing' : `HTTP ${status}`;
}

/** Why the control sign-in with a wrong password leaves the session unconfirmed. */
function describeControl(control: ProbeWrongPassword | undefined, again: ProbeSignedInAgain | undefined): string {
  if (control === undefined) return 'no control sign-in with a wrong password was made to compare it with';
  if (!wrongPasswordAnswered(control) || !control.page) return `the control sign-in with a wrong password could not be completed (it got ${statusText(control.status)}${control.page === 0 ? ', and then no answer from that page' : ''})`;
  if (!turnedAway(control.page)) return `it answered ${statusText(control.page)} with the cookies of a sign-in with a wrong password, so it does not tell a session from a refused sign-in`;
  const ownPage = control.sameCookies === false ? undefined : control.ownPage;
  if (ownPage && mayOpenOnlyWithCookies(ownPage)) return 'a sign-in with a wrong password set the same cookies and led to a page that did not answer, so nothing tells a session from a refused sign-in';
  if (ownPage && opensOnlyWithCookies(ownPage)) return 'a sign-in with a wrong password set the same cookies and led to a page that opens only with them, so nothing tells a session from a refused sign-in';
  if (!again) return 'no second sign-in with the right password was made after the one with a wrong password';
  const answer = again.page === undefined ? `the second sign-in got ${statusText(again.status)}` : `that page answered ${statusText(again.page)} after it`;
  return `the right password was not accepted again after a wrong one (${answer}), so a locked account or a limit on sign-ins may explain why the wrong one was refused`;
}

export function sessionCookieResult(input: SessionCookieInput): CheckResultV1 {
  const { durationMs } = input;
  const check = CHECK_SESSION_COOKIE_HTTPONLY;
  // Cookie names and attributes are chosen by the app under test: show them redacted, as plain text.
  const probe: ProbeResult = {
    ...input.probe,
    error: input.probe.error === null ? null : safeText(input.probe.error),
    signIn: input.probe.signIn && {
      ...input.probe.signIn,
      cookies: input.probe.signIn.cookies.map((cookie) => ({
        ...cookie,
        name: safeText(cookie.name),
        attributes: cookie.attributes.map(safeText),
        sameSite: cookie.sameSite === null ? null : safeText(cookie.sameSite),
      })),
    },
  };

  if (!probe.reachable) {
    const seconds = Math.round(input.startupTimeoutMs / 100) / 10;
    // An app that exited did not start, however long the lab would have waited.
    const outOfTime = probe.outOfTime === true && typeof input.exitCode !== 'number';
    let reason = outOfTime ? `The time for this check ran out before the app had the ${seconds} seconds it may take to start` : `The app did not start within ${seconds} seconds`;
    if (typeof input.exitCode === 'number') reason += ` (it exited with code ${input.exitCode})`;
    reason += `.${scriptsNotRunNote(input.scriptsNotRun ?? [])}`;
    if (input.logTail) reason += safeLogTail(input.logTail);
    const summary = outOfTime ? 'The time for this check ran out before the app answered, so it has no verdict.' : 'The app could not be started, so the check did not run.';
    return noVerdictResult(check, KIND, 'error', summary, reason, durationMs);
  }

  const signIn = probe.signIn;
  if (!signIn) {
    const detail = probe.error ? ` (${clipText(probe.error, 300)})` : '';
    return noVerdictResult(
      check,
      KIND,
      'error',
      'The synthetic sign-in did not complete, so the check did not run.',
      `The synthetic sign-in request did not get a response${probe.outOfTime ? ' in the time this check had left' : ''}${detail}, so the cookie attribute could not be checked.`,
      durationMs,
    );
  }

  // Decided from the totals over every Set-Cookie header, not only the listed ones.
  const total = Math.max(signIn.cookieCount, signIn.cookies.length);
  const missingCount = Math.max(signIn.withoutHttpOnly, signIn.cookies.filter((cookie) => !cookie.httpOnly).length);
  const presentCount = total - missingCount;

  if (signIn.status < 200 || signIn.status > 399 || total === 0) {
    const what = total === 0 ? 'set no cookie' : 'was not a success or a redirect';
    return noVerdictResult(
      check,
      KIND,
      'error',
      'The synthetic sign-in did not return a cookie, so the check did not run.',
      `The synthetic sign-in response (HTTP ${signIn.status}) ${what}. The sign-in did not return a cookie, so the HttpOnly attribute could not be checked.`,
      durationMs,
    );
  }

  // Cookie attributes alone say nothing about a session: a failed sign-in can redirect back to
  // the form and set an HttpOnly flash cookie. Without a confirmed session there is no verdict,
  // so a later run can never close a session-cookie finding on such a response.
  const session = input.probe.session;
  const control = input.probe.wrongPassword;
  const again = input.probe.signedInAgain;
  if (!session || !sessionEstablished(session, control, again)) {
    const followUp = session
      ? `The ${session.target === 'redirect' ? 'page the sign-in redirected to' : 'root page'} answered ${statusText(session.withCookies)} with the cookies the sign-in set and ${statusText(session.withoutCookies)} without them, ` +
        (opensOnlyWithCookies(session) ? `but ${describeControl(control, again)}.` : 'so they did not show a signed-in session.')
      : 'No follow-up request was made with the cookies it set: it redirected to another site or back to the sign-in page, or left no cookie with a value.';
    return noVerdictResult(
      check,
      KIND,
      'error',
      'The synthetic sign-in could not be confirmed, so the check has no verdict.',
      `The sign-in response (HTTP ${signIn.status}) set ${total} cookie(s), but the lab could not confirm that the sign-in succeeded. ${followUp} ` +
        (probe.outOfTime ? `The time for this check ran out before every request that confirms it was made and answered. ` : '') +
        'The check needs the page a successful sign-in leads to (its redirect target, else the root page) to accept the session cookie, and to turn away a request without it and one with the cookies of a refused sign-in. It signs in with the right password, a wrong one and the right one again.',
      durationMs,
    );
  }
  const confirmed = session;

  const missing = signIn.cookies.filter((cookie) => !cookie.httpOnly);
  const present = signIn.cookies.filter((cookie) => cookie.httpOnly);
  const violated = missingCount > 0;
  const listed = signIn.cookies.length;
  const listing = listed < total ? ` ${listed} of them are listed, those without HttpOnly first.` : '';

  const parts: string[] = [];
  if (missingCount > 0) {
    parts.push(`${missingCount === 1 ? 'Cookie' : 'Cookies'} ${quoteNames(missing.map((c) => c.name), missingCount, 10)}: HttpOnly attribute absent.`);
  }
  if (presentCount > 0) {
    parts.push(`${presentCount === 1 ? 'Cookie' : 'Cookies'} ${quoteNames(present.map((c) => c.name), presentCount, 10)}: HttpOnly attribute present.`);
  }
  const where = confirmed.target === 'redirect' ? 'the page it redirected to' : 'the root page';
  const sessionNote = `The session was confirmed: ${where} answered HTTP ${confirmed.withCookies} with these cookies and HTTP ${confirmed.withoutCookies} without them, HTTP ${control!.page} after a sign-in with a wrong password, and HTTP ${again!.page} after another one with the right password.`;
  const observed = clipText(`The sign-in response (HTTP ${signIn.status}) set ${total} cookie(s).${listing} ${parts.join(' ')} ${sessionNote}`, 1000);

  const cookieData: JsonValue[] = signIn.cookies.map((cookie) => {
    const entry: { [key: string]: JsonValue } = { name: cookie.name, attributes: cookie.attributes, value: '[redacted]' };
    if (cookie.unknownAttributes > 0) entry.unrecognized_attributes_removed = cookie.unknownAttributes;
    return entry;
  });
  const evidence: EvidenceV1 = {
    type: 'response_header',
    summary: clipText(
      `Set-Cookie headers of the synthetic sign-in response (HTTP ${signIn.status}), with cookie values removed. ` +
        (listed < total ? `${listed} of ${total} cookies are listed; ${missingCount} lack HttpOnly.` : `All ${total} cookie(s) are listed.`),
      500,
    ),
    data: {
      status: signIn.status,
      cookie_count: total,
      without_httponly: missingCount,
      cookies: cookieData,
      session_check: { target: confirmed.target, with_cookies: confirmed.withCookies, without_cookies: confirmed.withoutCookies, after_wrong_password: control!.page!, after_right_password_again: again!.page! },
    },
    redactions: signIn.cookies
      .slice(0, 20)
      .map((cookie) => clipText(`cookie "${cookie.name}" value (${cookie.valueLength} characters)`, 200)),
  };

  return {
    check: { id: check.id, version: check.version },
    kind: KIND,
    outcome: violated ? 'fail' : 'pass',
    summary: clipText(
      violated
        ? `The sign-in response set ${missingCount} of ${total} cookie(s) without HttpOnly: ${quoteNames(missing.map((c) => c.name), missingCount)}.`
        : `Every cookie set by the sign-in response (${total}) carries HttpOnly.`,
      1000,
    ),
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
