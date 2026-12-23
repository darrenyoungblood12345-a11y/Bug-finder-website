// Synthetic sign-in probe. Zero dependencies: runs imported by the lab, or alone inside a
// container as `node probe.mjs <baseUrl>` with the credentials in the environment.
// It reports facts about the sign-in response. Cookie values never leave this module.
// With `--inputs <plan.json>` it signs in as the repository declared and posts the lab's
// submissions instead, reporting status codes only.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MAX_COOKIES = 20;
const MAX_ATTRIBUTES = 20;
const MAX_TEXT = 100;
const MAX_ERROR = 300;
const POLL_INTERVAL_MS = 200;

function clip(text, max) {
  const value = String(text);
  return value.length > max ? value.slice(0, max) : value;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

function requestSignal(timeoutMs, outer) {
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (outer) signals.push(outer);
  return AbortSignal.any(signals);
}

async function discardBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The body is never needed.
  }
}

function describeError(err) {
  if (err && typeof err === 'object') {
    const name = typeof err.name === 'string' ? err.name : 'Error';
    if (name === 'TimeoutError') return 'request timed out';
    const cause = err.cause && typeof err.cause === 'object' && typeof err.cause.code === 'string' ? ` (${err.cause.code})` : '';
    const message = typeof err.message === 'string' ? err.message : '';
    return clip(`${name}: ${message}${cause}`, MAX_ERROR);
  }
  return 'unknown error';
}

/** Attribute names (lowercase) that are reported. Anything else after the first `;` is only counted. */
const KNOWN_ATTRIBUTES = new Set(['expires', 'max-age', 'domain', 'path', 'secure', 'httponly', 'samesite', 'partitioned', 'priority']);

/**
 * Parses one Set-Cookie header into facts. The value is reduced to its length. Only standard
 * attributes are kept as text: for a malformed header such as `sid=abc;SECRET; HttpOnly` the
 * stray part may be value text, so it is only counted in `unknownAttributes`.
 */
export function describeSetCookie(header) {
  const text = String(header);
  const semicolon = text.indexOf(';');
  const pair = semicolon === -1 ? text : text.slice(0, semicolon);
  const rest = semicolon === -1 ? '' : text.slice(semicolon + 1);
  const equals = pair.indexOf('=');
  const name = clip((equals === -1 ? '' : pair.slice(0, equals)).trim(), MAX_TEXT);
  const value = (equals === -1 ? pair : pair.slice(equals + 1)).trim();
  const attributes = [];
  let unknownAttributes = 0;
  let httpOnly = false;
  let secure = false;
  let sameSite = null;
  for (const raw of rest.split(';')) {
    const part = raw.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (!KNOWN_ATTRIBUTES.has(key)) {
      unknownAttributes++;
      continue;
    }
    if (key === 'httponly') httpOnly = true;
    else if (key === 'secure') secure = true;
    else if (key === 'samesite') sameSite = clip(eq === -1 ? '' : part.slice(eq + 1).trim(), MAX_TEXT);
    if (attributes.length < MAX_ATTRIBUTES) attributes.push(clip(part, MAX_TEXT));
  }
  return { name, valueLength: value.length, attributes, unknownAttributes, httpOnly, secure, sameSite };
}

/**
 * Facts about every Set-Cookie header. The totals cover all of them; details are listed for at
 * most MAX_COOKIES, preferring cookies without HttpOnly, in response order.
 */
export function summarizeSetCookies(headers) {
  const all = Array.from(headers, describeSetCookie);
  const missing = [];
  const present = [];
  all.forEach((cookie, index) => (cookie.httpOnly ? present : missing).push(index));
  const listed = [...missing, ...present].slice(0, MAX_COOKIES).sort((a, b) => a - b);
  return { cookieCount: all.length, withoutHttpOnly: missing.length, cookies: listed.map((index) => all[index]) };
}

async function waitUntilReachable(baseUrl, startupTimeoutMs, requestTimeoutMs, signal) {
  const deadline = Date.now() + startupTimeoutMs;
  for (;;) {
    if (signal?.aborted) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    try {
      const response = await fetch(new URL('/', baseUrl), {
        method: 'GET',
        redirect: 'manual',
        signal: requestSignal(Math.max(1, Math.min(requestTimeoutMs, remaining)), signal),
      });
      await discardBody(response);
      return true;
    } catch {
      // Not listening yet.
    }
    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())), signal);
  }
}

/**
 * @param {{ baseUrl: string, username: string, password: string, startupTimeoutMs?: number,
 *   requestTimeoutMs?: number, signal?: AbortSignal }} options
 */
export async function runSignInProbe({ baseUrl, username, password, startupTimeoutMs = 20_000, requestTimeoutMs = 5_000, signal }) {
  let base;
  try {
    base = new URL(baseUrl);
    if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('unsupported protocol');
  } catch {
    return { reachable: false, signIn: null, error: 'invalid base URL' };
  }

  const reachable = await waitUntilReachable(base, startupTimeoutMs, requestTimeoutMs, signal);
  if (!reachable) {
    const error = signal?.aborted ? 'probe stopped before the app answered' : `no HTTP response within ${startupTimeoutMs} ms`;
    return { reachable: false, signIn: null, error };
  }

  let signIn;
  let jar;
  let location;
  const fieldsWith = (secret) => ({ username: String(username ?? ''), password: secret });
  try {
    const response = await fetch(new URL('/login', base), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fieldsWith(String(password ?? ''))).toString(),
      signal: requestSignal(requestTimeoutMs, signal),
    });
    const headers = response.headers.getSetCookie();
    signIn = { status: response.status, ...summarizeSetCookies(headers) };
    jar = new Map();
    keepCookies(jar, response);
    location = response.headers.get('location');
    await discardBody(response);
  } catch (err) {
    return { reachable: true, signIn: null, error: `sign-in request failed: ${describeError(err)}` };
  }
  if (!accepted(signIn.status) || jar.size === 0) return { reachable: true, signIn, error: null };
  const followUp = followUpTarget(base, '/login', signIn.status, location);
  if (!followUp) return { reachable: true, signIn, error: null };
  const session = await checkSession(followUp, jar, requestTimeoutMs, signal);
  // Last, so that an app that locks an account after a wrong password cannot spoil the real sign-in.
  const wrong = await tryWrongPassword({ base, signInPath: '/login', fields: fieldsWith(wrongPasswordFor(password)), jar, followUp, session, requestTimeoutMs, signal });
  return { reachable: true, signIn, session, wrongPassword: wrong.report, error: null };
}

/** A path without the slashes at its end, so "/login/" and "/login" are the same page. */
function withoutEndSlashes(pathname) {
  let end = pathname.length;
  while (end > 1 && pathname[end - 1] === '/') end--;
  return pathname.slice(0, end);
}

/**
 * The page a sign-in leads to: its redirect target, or the root when it did not redirect. The
 * URL returned is the very object that was checked, so what is requested with the cookies is
 * what was allowed: putting it together again from its parts can name another host (a path that
 * starts with "//"). Null when nothing may be concluded from a follow-up: a redirect to another
 * origin, which must never get the cookies, or back to the sign-in page, which is how a refused
 * sign-in answers.
 */
function followUpTarget(base, signInPath, status, location) {
  if (status >= 300 && status <= 399 && location) {
    let url = null;
    try {
      url = new URL(location, new URL(signInPath, base));
    } catch {
      // An unusable Location: fall back to the root.
    }
    if (url) {
      if (url.origin !== base.origin || url.protocol !== base.protocol) return null;
      if (withoutEndSlashes(url.pathname) === withoutEndSlashes(signInPath)) return null;
      return { target: 'redirect', url };
    }
  }
  return { target: 'root', url: new URL('/', base) };
}

async function statusOf(url, cookie, requestTimeoutMs, signal) {
  try {
    const headers = cookie ? { Cookie: cookie } : {};
    const response = await fetch(url, { method: 'GET', redirect: 'manual', headers, signal: requestSignal(requestTimeoutMs, signal) });
    await discardBody(response);
    return response.status;
  } catch {
    return 0;
  }
}

/**
 * Whether the cookies the sign-in set are what makes the app treat the next request as signed
 * in: the page the sign-in led to is requested once with them and once without. Only the two
 * status codes are reported. That alone does not tell a session from the flash cookie of a
 * refused sign-in, which can open an error page: see tryWrongPassword.
 */
async function checkSession({ target, url }, jar, requestTimeoutMs, signal) {
  const withCookies = await statusOf(url, cookieHeader(jar), requestTimeoutMs, signal);
  const withoutCookies = await statusOf(url, null, requestTimeoutMs, signal);
  return { target, withCookies, withoutCookies };
}

/**
 * A password that is certainly not `password`: as long as it, and different from its first
 * character on even when an app ignores case. Of the same length, so neither contains the other
 * and the real one is never "found" in output that holds this one. The rest comes from a hash, so
 * it does not give the real one away.
 */
export function wrongPasswordFor(password) {
  const real = String(password ?? '');
  if (real === '') return 'wrong-password';
  let rest = '';
  for (let i = 0; rest.length < real.length; i++) rest += createHash('sha256').update(`${i}:${real}`).digest('hex');
  return (real[0].toLowerCase() === 'w' ? 'x' : 'w') + rest.slice(0, real.length - 1);
}

function sameNames(a, b) {
  return a.size === b.size && [...a.keys()].every((name) => b.has(name));
}

/**
 * The control for a sign-in: signs in once more, from a clean start and with a wrong password,
 * and asks for the same page with the cookies of that attempt. If they open it too, the first
 * answer showed a refused sign-in, or an app that takes any password, and no session. When the
 * attempt is itself redirected to another page of the app, that page is asked for as well: an
 * app may send every refused sign-in to a page of its own (`/failed/1`, `/failed/2`).
 *
 * Reports status codes and whether the attempt set cookies of the same names; the lab decides.
 * Stops at the first request that gets no answer. `jar` in the answer is for the caller only.
 */
async function tryWrongPassword({ base, signInPath, fields, jar, followUp, session, requestTimeoutMs, signal }) {
  const wrongJar = new Map();
  let answer;
  try {
    answer = await postForm(base, signInPath, fields, wrongJar, requestTimeoutMs, signal);
  } catch {
    return { jar: wrongJar, report: { status: 0 } };
  }
  const report = { status: answer.status, sameCookies: sameNames(jar, wrongJar) };
  const cookies = wrongJar.size > 0 ? cookieHeader(wrongJar) : null;
  if (!followUp || !session) return { jar: wrongJar, report };
  // Without cookies this is the request that was already made.
  report.page = cookies ? await statusOf(followUp.url, cookies, requestTimeoutMs, signal) : session.withoutCookies;
  if (report.page === 0 || !cookies) return { jar: wrongJar, report };
  const own = followUpTarget(base, signInPath, answer.status, answer.location);
  if (own?.target === 'redirect' && own.url.href !== followUp.url.href) {
    const { withCookies, withoutCookies } = await checkSession(own, wrongJar, requestTimeoutMs, signal);
    report.ownPage = { withCookies, withoutCookies };
  }
  return { jar: wrongJar, report };
}

const MAX_ROUTE = 64;
const ROUTE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/;
const MAX_SUBMISSIONS = 40;
const MAX_FIELDS = 5;
const MAX_VALUE = 1000;

/**
 * A same-origin path such as "/notes" or "/a/b/": length first, then each segment on its own, so
 * the check takes linear time (one pattern with a repeated, optional "/" can take exponential time).
 */
function isRoute(value) {
  if (typeof value !== 'string' || value.length > MAX_ROUTE || !value.startsWith('/')) return false;
  if (value === '/') return true;
  const segments = value.slice(1).split('/');
  if (segments.at(-1) === '') segments.pop();
  return segments.every((segment) => ROUTE_SEGMENT.test(segment));
}

const RESERVED_FIELDS = new Set(['__proto__', 'constructor', 'prototype']);

function isField(value) {
  return typeof value === 'string' && FIELD_NAME.test(value) && !RESERVED_FIELDS.has(value);
}

/** Checks the plan the lab wrote. Returns a description of the first problem, or null. */
export function inputPlanProblem(plan) {
  if (!plan || typeof plan !== 'object') return 'the input plan is not an object';
  const { signIn, submissions } = plan;
  if (signIn !== null) {
    if (!signIn || typeof signIn !== 'object') return 'signIn must be an object or null';
    if (!isRoute(signIn.path) || !isField(signIn.usernameField) || !isField(signIn.passwordField)) return 'signIn has an invalid path or field name';
  }
  if (!Array.isArray(submissions) || submissions.length === 0 || submissions.length > MAX_SUBMISSIONS) return 'submissions must be a non-empty list';
  for (const submission of submissions) {
    if (!submission || typeof submission !== 'object' || !isRoute(submission.path)) return 'a submission has an invalid path';
    const fields = submission.fields;
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return 'a submission has no fields';
    const entries = Object.entries(fields);
    if (entries.length === 0 || entries.length > MAX_FIELDS) return 'a submission has too few or too many fields';
    for (const [name, value] of entries) {
      if (!isField(name) || typeof value !== 'string' || value.length > MAX_VALUE) return 'a submission has an invalid field';
    }
  }
  return null;
}

/** Name and value of a Set-Cookie header, to send back on later requests. Never reported. */
function cookiePair(header) {
  const text = String(header);
  const semicolon = text.indexOf(';');
  const pair = semicolon === -1 ? text : text.slice(0, semicolon);
  const equals = pair.indexOf('=');
  if (equals <= 0) return null;
  return { name: pair.slice(0, equals).trim(), value: pair.slice(equals + 1).trim() };
}

function keepCookies(jar, response) {
  for (const header of response.headers.getSetCookie()) {
    const cookie = cookiePair(header);
    if (!cookie) continue;
    if (cookie.value === '') jar.delete(cookie.name);
    else jar.set(cookie.name, cookie.value);
  }
}

function cookieHeader(jar) {
  return Array.from(jar, ([name, value]) => `${name}=${value}`).join('; ');
}

/** Posts a form with the cookies in `jar` (none when it is null), keeping what the app sets. */
async function postForm(base, routePath, fields, jar, requestTimeoutMs, signal) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (jar && jar.size > 0) headers.Cookie = cookieHeader(jar);
  const response = await fetch(new URL(routePath, base), {
    method: 'POST',
    redirect: 'manual',
    headers,
    body: new URLSearchParams(fields).toString(),
    signal: requestSignal(requestTimeoutMs, signal),
  });
  if (jar) keepCookies(jar, response);
  const location = response.headers.get('location');
  await discardBody(response);
  return { status: response.status, location };
}

/**
 * Whether a response redirects to the declared sign-in page: how many apps answer a request
 * without a valid session. Such an answer means the post was not processed.
 */
function redirectsTo(base, requestPath, signInPath, status, location) {
  if (!signInPath || status < 300 || status > 399 || !location) return false;
  try {
    const url = new URL(location, new URL(requestPath, base));
    return url.origin === base.origin && url.protocol === base.protocol && withoutEndSlashes(url.pathname) === withoutEndSlashes(signInPath);
  } catch {
    return false;
  }
}

const CONTROL_VALUE = 'lab control request';

/** Posts the declared route once with a fixed value and no marker, with the cookies in `jar` or none. */
async function controlPost(base, signInPath, submission, jar, requestTimeoutMs, signal) {
  const fields = Object.fromEntries(Object.keys(submission.fields).map((name) => [name, CONTROL_VALUE]));
  try {
    const answered = await postForm(base, submission.path, fields, jar, requestTimeoutMs, signal);
    return { status: answered.status, toSignIn: redirectsTo(base, submission.path, signInPath, answered.status, answered.location) };
  } catch {
    return { status: 0, toSignIn: false };
  }
}

/** Cookie names the input probe reports: plain token names only, and only a few. */
const COOKIE_NAME = /^[A-Za-z0-9_.-]{2,64}$/;
const MAX_COOKIE_NAMES = 8;

function accepted(status) {
  return status >= 200 && status <= 399;
}

/**
 * Signs in as declared (when the app has a sign-in), confirms the session, then posts every
 * submission as a form with the session cookies the app set, and last signs in with a wrong
 * password as a control. Reports status codes and whether a response redirected to the sign-in
 * only: no cookie, body or value text.
 *
 * @param {{ baseUrl: string, username: string, password: string,
 *   signIn: { path: string, usernameField: string, passwordField: string } | null,
 *   submissions: Array<{ path: string, fields: Record<string, string> }>,
 *   startupTimeoutMs?: number, requestTimeoutMs?: number, signal?: AbortSignal, onSignIn?: () => void }} options
 */
export async function runInputProbe({ baseUrl, username, password, signIn, submissions, startupTimeoutMs = 20_000, requestTimeoutMs = 5_000, signal, onSignIn }) {
  let base;
  try {
    base = new URL(baseUrl);
    if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('unsupported protocol');
  } catch {
    return { reachable: false, signIn: null, submissions: [], error: 'invalid base URL' };
  }
  const problem = inputPlanProblem({ signIn, submissions });
  // Said apart from an app that did not start: nothing was sent to the app.
  if (problem) return { reachable: false, signIn: null, submissions: [], error: clip(problem, MAX_ERROR), invalidPlan: true };

  const reachable = await waitUntilReachable(base, startupTimeoutMs, requestTimeoutMs, signal);
  if (!reachable) {
    const error = signal?.aborted ? 'probe stopped before the app answered' : `no HTTP response within ${startupTimeoutMs} ms`;
    return { reachable: false, signIn: null, submissions: [], error };
  }

  const jar = new Map();
  let signedIn = null;
  /** The cookies as the sign-in set them: later answers may add to the jar. */
  let signInCookies;
  let session;
  let control;
  let followUp = null;
  const fieldsWith = (secret) => ({ [signIn.usernameField]: String(username ?? ''), [signIn.passwordField]: secret });
  // When the password was first sent: output before it came from the app's own start-up.
  let signInSentAt;
  if (signIn) {
    let answer;
    signInSentAt = Date.now();
    onSignIn?.();
    try {
      answer = await postForm(base, signIn.path, fieldsWith(String(password ?? '')), jar, requestTimeoutMs, signal);
      // Names only, never values: the lab uses them to remove `name=value` from stored log lines.
      const cookieNames = [...jar.keys()].filter((name) => COOKIE_NAME.test(name)).slice(0, MAX_COOKIE_NAMES);
      signedIn = { status: answer.status, cookieCount: jar.size, cookieNames };
      signInCookies = new Map(jar);
    } catch (err) {
      return { reachable: true, signIn: null, signInSentAt, submissions: [], error: `sign-in request failed: ${describeError(err)}` };
    }
    // Without a session cookie the posts would only reach the app as a stranger: none is made.
    if (!accepted(signedIn.status) || jar.size === 0) return { reachable: true, signIn: signedIn, signInSentAt, submissions: [], error: null };
    // Two ways to confirm that the cookies carry a session: the page the sign-in led to, with
    // and without them, as the sign-in probe does; and the first declared route, posted once
    // without them (with a fixed value and no marker), which an app with a working sign-in
    // turns away.
    followUp = followUpTarget(base, signIn.path, signedIn.status, answer.location);
    if (followUp) session = await checkSession(followUp, jar, requestTimeoutMs, signal);
    control = await controlPost(base, signIn.path, submissions[0], null, requestTimeoutMs, signal);
  }

  const results = [];
  let error = null;
  for (const submission of submissions) {
    if (signal?.aborted) break;
    try {
      const answered = await postForm(base, submission.path, submission.fields, jar, requestTimeoutMs, signal);
      results.push({ status: answered.status, toSignIn: redirectsTo(base, submission.path, signIn?.path, answered.status, answered.location) });
    } catch (err) {
      results.push({ status: 0, toSignIn: false });
      error ??= `a submission to ${submission.path} failed: ${describeError(err)}`;
    }
  }
  // The control for the sign-in comes after everything the session is needed for: an app may lock
  // the account, or end its sessions, after a wrong password.
  let wrongPassword;
  if (signIn) {
    const wrong = await tryWrongPassword({ base, signInPath: signIn.path, fields: fieldsWith(wrongPasswordFor(password)), jar: signInCookies, followUp, session, requestTimeoutMs, signal });
    wrongPassword = wrong.report;
    // The declared route as the refused attempt sees it. Without cookies that is the post of a stranger, already made.
    if (wrongPassword.status !== 0) wrongPassword.post = wrong.jar.size > 0 ? await controlPost(base, signIn.path, submissions[0], wrong.jar, requestTimeoutMs, signal) : control;
  }
  const result = { reachable: true, signIn: signedIn };
  if (signInSentAt !== undefined) result.signInSentAt = signInSentAt;
  if (session) result.session = session;
  if (control) result.control = control;
  if (wrongPassword) result.wrongPassword = wrongPassword;
  return { ...result, submissions: results, error: error && clip(error, MAX_ERROR) };
}

function positiveInt(raw, fallback) {
  return raw && /^\d{1,7}$/.test(raw) && Number(raw) > 0 ? Number(raw) : fallback;
}

async function main() {
  const baseUrl = process.argv[2];
  const mode = process.argv[3];
  if (!baseUrl || (mode !== undefined && (mode !== '--inputs' || !process.argv[4]))) {
    process.stderr.write('usage: node probe.mjs <baseUrl> [--inputs <plan.json>]\n');
    process.exitCode = 2;
    return;
  }
  if (mode === '--inputs') {
    const { readFile } = await import('node:fs/promises');
    let plan;
    try {
      plan = JSON.parse(await readFile(process.argv[4], 'utf8'));
    } catch {
      plan = null;
    }
    const result = await runInputProbe({
      baseUrl,
      username: process.env.LAB_SYNTHETIC_USER ?? '',
      password: process.env.LAB_SYNTHETIC_PASSWORD ?? '',
      signIn: plan?.signIn ?? null,
      submissions: plan?.submissions,
      startupTimeoutMs: positiveInt(process.env.LAB_PROBE_STARTUP_TIMEOUT_MS, 20_000),
      requestTimeoutMs: positiveInt(process.env.LAB_PROBE_REQUEST_TIMEOUT_MS, 5_000),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = 0;
    return;
  }
  const result = await runSignInProbe({
    baseUrl,
    username: process.env.LAB_SYNTHETIC_USER ?? '',
    password: process.env.LAB_SYNTHETIC_PASSWORD ?? '',
    startupTimeoutMs: positiveInt(process.env.LAB_PROBE_STARTUP_TIMEOUT_MS, 20_000),
    requestTimeoutMs: positiveInt(process.env.LAB_PROBE_REQUEST_TIMEOUT_MS, 5_000),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write('probe failed\n');
    process.exitCode = 1;
  });
}
