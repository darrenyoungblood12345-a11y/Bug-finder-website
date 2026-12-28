// Synthetic sign-in probe. Zero dependencies: runs imported by the lab, or alone inside a
// container as `node probe.mjs <baseUrl>` with the credentials in the environment.
// It reports facts about the sign-in response. Cookie values never leave this module.
// With `--inputs <plan.json>` it signs in as the repository declared and posts the lab's
// submissions instead, reporting status codes, whether each answer was the one the repository declared
// for an accepted entry, and where a redirect led. Either way it is done, with whatever it has, by
// LAB_PROBE_ENDS_AT (milliseconds since the epoch) when that is set.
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

/** The sign-in, then the page it led to with its cookies and without them. */
const SIGN_IN_REQUESTS = 3;
/** The sign-in with a wrong password, the same page, then the page that attempt led to, twice. */
const WRONG_PASSWORD_REQUESTS = 4;
/** The sign-in with the right password once more, and the same page with its cookies. */
const SIGN_IN_AGAIN_REQUESTS = 2;
/** The declared route as a stranger, the session, the refused attempt and the second sign-in see it. */
const CONTROL_POSTS = 4;

/**
 * The most requests a probe makes once the app answers. `inputs` is the plan of the input probe,
 * null for the sign-in probe. A request added to a probe has to be counted here.
 */
export function probeRequests(inputs) {
  const signIns = SIGN_IN_REQUESTS + WRONG_PASSWORD_REQUESTS + SIGN_IN_AGAIN_REQUESTS;
  if (!inputs) return signIns;
  if (!inputs.signIn) return inputs.submissions.length;
  return signIns + CONTROL_POSTS + inputs.submissions.length;
}

/** For everything in a probe that is not waiting for the app. */
const PROBE_MARGIN_MS = 1_000;

/**
 * The longest a probe takes when every request takes as long as it may. This is the one place
 * that says so: whoever runs a probe takes its own limit from here.
 */
export function probeTimeMs({ startupTimeoutMs, requestTimeoutMs, inputs }) {
  return startupTimeoutMs + probeRequests(inputs) * requestTimeoutMs + PROBE_MARGIN_MS;
}

/**
 * How long one step may take when `leftMs` are left for it and the steps after it: its own limit
 * while those still fit at their longest (`laterMs`), otherwise at most half of what is left.
 */
export function stepTimeMs(ownMs, leftMs, laterMs) {
  return Math.max(0, Math.min(ownMs, Math.max(leftMs - laterMs, leftMs / 2)));
}

/** With less time than this, a request is not started. */
const MIN_REQUEST_MS = 20;

/**
 * Gives every request of a probe its time limit, so that the probe is done by `endsAt`. Normally
 * that is `requestTimeoutMs` each. `ranOut()` says that time was too short for that: a request
 * was not made, or not waited for as long as it should have been. What it would have shown is
 * then unknown.
 */
function createPace({ endsAt, requests, requestTimeoutMs, signal }) {
  let later = requests;
  let ranOut = false;
  return {
    ranOut: () => ranOut,
    async waitForApp(base, startupTimeoutMs) {
      const limitMs = Math.floor(stepTimeMs(startupTimeoutMs, endsAt - Date.now(), requests * requestTimeoutMs));
      if (await waitUntilReachable(base, limitMs, requestTimeoutMs, signal)) return null;
      if (signal?.aborted) return 'probe stopped before the app answered';
      if (limitMs < startupTimeoutMs) ranOut = true;
      return `no HTTP response within ${limitMs} ms`;
    },
    /** `send` gets the signal that ends its request. Rejects without calling it when no time is left. */
    async request(send) {
      later = Math.max(0, later - 1);
      const limitMs = Math.floor(stepTimeMs(requestTimeoutMs, endsAt - Date.now(), later * requestTimeoutMs));
      const cut = limitMs < requestTimeoutMs;
      if (cut && limitMs < MIN_REQUEST_MS) {
        ranOut = true;
        throw new Error('no time was left for this request');
      }
      const ends = requestSignal(limitMs, signal);
      try {
        const answer = await send(ends);
        // Answered, but the page was not read to its end (see pageShows).
        if (cut && ends.reason?.name === 'TimeoutError') ranOut = true;
        return answer;
      } catch (err) {
        if (cut && err?.name === 'TimeoutError') ranOut = true;
        throw err;
      }
    },
  };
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
 *   requestTimeoutMs?: number, endsAt?: number, signal?: AbortSignal }} options
 */
export async function runSignInProbe({ baseUrl, username, password, startupTimeoutMs = 20_000, requestTimeoutMs = 5_000, endsAt, signal }) {
  let base;
  try {
    base = new URL(baseUrl);
    if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('unsupported protocol');
  } catch {
    return { reachable: false, signIn: null, error: 'invalid base URL' };
  }
  const pace = createPace({
    endsAt: endsAt ?? Date.now() + probeTimeMs({ startupTimeoutMs, requestTimeoutMs, inputs: null }),
    requests: probeRequests(null),
    requestTimeoutMs,
    signal,
  });
  const report = (result) => (pace.ranOut() ? { ...result, outOfTime: true } : result);

  const unreachable = await pace.waitForApp(base, startupTimeoutMs);
  if (unreachable !== null) return report({ reachable: false, signIn: null, error: unreachable });

  let signIn;
  let jar;
  let location;
  const fieldsWith = (secret) => ({ username: String(username ?? ''), password: secret });
  try {
    const response = await pace.request((requestEnds) =>
      fetch(new URL('/login', base), {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fieldsWith(String(password ?? ''))).toString(),
        signal: requestEnds,
      }),
    );
    const headers = response.headers.getSetCookie();
    signIn = { status: response.status, ...summarizeSetCookies(headers) };
    jar = new Map();
    keepCookies(jar, response);
    location = response.headers.get('location');
    await discardBody(response);
  } catch (err) {
    return report({ reachable: true, signIn: null, error: `sign-in request failed: ${describeError(err)}` });
  }
  if (!accepted(signIn.status) || jar.size === 0) return { reachable: true, signIn, error: null };
  const followUp = followUpTarget(base, '/login', signIn.status, location);
  if (!followUp) return { reachable: true, signIn, error: null };
  const session = await checkSession(followUp, jar, pace);
  // After the real sign-in, so that an app that locks an account after a wrong password cannot spoil it.
  const wrong = await tryWrongPassword({ base, signInPath: '/login', fields: fieldsWith(wrongPasswordFor(password)), jar, followUp, session, pace });
  const result = { reachable: true, signIn, session, wrongPassword: wrong.report };
  if (wrong.report.status !== 0) {
    result.signedInAgain = (await signInAgain({ base, signInPath: '/login', fields: fieldsWith(String(password ?? '')), followUp, pace })).report;
  }
  return report({ ...result, error: null });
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

/** 0 when there was no answer, or no time left to ask. */
async function statusOf(url, cookie, pace) {
  try {
    const headers = cookie ? { Cookie: cookie } : {};
    const response = await pace.request((requestEnds) => fetch(url, { method: 'GET', redirect: 'manual', headers, signal: requestEnds }));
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
async function checkSession({ target, url }, jar, pace) {
  const withCookies = await statusOf(url, cookieHeader(jar), pace);
  const withoutCookies = await statusOf(url, null, pace);
  return { target, withCookies, withoutCookies };
}

const CHARACTER_KINDS = ['abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789'];

/**
 * A password that is certainly not `password`, and that a rule about passwords (a length, a digit,
 * a capital) treats the same: as long as it, with the same kind of character in every place, and
 * different from its first character on even when an app ignores case. Of the same length, so neither
 * contains the other and the real one is never "found" in output that holds this one. Its letters
 * and digits come from a hash, so they do not give the real ones away.
 */
export function wrongPasswordFor(password) {
  const real = String(password ?? '');
  if (real === '') return 'wrong-password';
  const numbers = [];
  for (let i = 0; numbers.length < real.length; i++) numbers.push(...createHash('sha256').update(`${i}:${real}`).digest());
  let wrong = '';
  for (let i = 0; i < real.length; i++) {
    const ch = real[i];
    const kind = CHARACTER_KINDS.find((characters) => characters.includes(ch));
    if (kind) {
      const at = numbers[i] % kind.length;
      wrong += i === 0 && kind[at] === ch ? kind[(at + 1) % kind.length] : kind[at];
    } else if (i === 0) wrong += ch === '-' ? '_' : '-';
    else wrong += ch;
  }
  return wrong;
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
async function tryWrongPassword({ base, signInPath, fields, jar, followUp, session, pace }) {
  const wrongJar = new Map();
  let answer;
  try {
    answer = await postForm(base, signInPath, fields, wrongJar, pace);
  } catch {
    return { jar: wrongJar, report: { status: 0 } };
  }
  const report = { status: answer.status, sameCookies: sameNames(jar, wrongJar) };
  const cookies = wrongJar.size > 0 ? cookieHeader(wrongJar) : null;
  if (!followUp || !session) return { jar: wrongJar, report };
  // Without cookies this is the request that was already made.
  report.page = cookies ? await statusOf(followUp.url, cookies, pace) : session.withoutCookies;
  if (report.page === 0 || !cookies) return { jar: wrongJar, report };
  const own = followUpTarget(base, signInPath, answer.status, answer.location);
  if (own?.target === 'redirect' && own.url.href !== followUp.url.href) {
    const { withCookies, withoutCookies } = await checkSession(own, wrongJar, pace);
    report.ownPage = { withCookies, withoutCookies };
  }
  return { jar: wrongJar, report };
}

/**
 * The control for the refusal: signs in with the right password again, from a clean start, and asks
 * for the same page. Only when the app still takes the right password was the wrong one refused for
 * being wrong, and not because the account got locked, sign-ins are limited, or no sign-in ever
 * gets the same answer twice. `jar` in the answer is for the caller only.
 */
async function signInAgain({ base, signInPath, fields, followUp, pace }) {
  const jar = new Map();
  let status;
  try {
    status = (await postForm(base, signInPath, fields, jar, pace)).status;
  } catch {
    return { jar, report: { status: 0 } };
  }
  const report = { status };
  if (followUp && jar.size > 0) report.page = await statusOf(followUp.url, cookieHeader(jar), pace);
  return { jar, report };
}

const MAX_ROUTE = 64;
const ROUTE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/;
const MAX_SUBMISSIONS = 40;
const MAX_FIELDS = 5;
const MAX_FIXED_FIELDS = 10;
const MAX_VALUE = 1000;
/** Of a declared "location" and "text", and of a redirect target that is reported. */
const MAX_LOCATION = 200;
/** Of such a target as it is reported, with marks in it. */
const MAX_SHOWN_LOCATION = 400;
const MAX_ACCEPTED_TEXT = 200;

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

function isTextUpTo(max, value) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

/** The answer that shows an entry was taken: a redirect by where it leads, a page by a text on it. */
function isAcceptedAnswer(value) {
  if (!value || typeof value !== 'object') return false;
  const { status, location, text } = value;
  if (!Number.isInteger(status) || status < 200 || status > 399) return false;
  if (status >= 300) return isTextUpTo(MAX_LOCATION, location) && location.startsWith('/') && text === undefined;
  return location === undefined && (text === undefined ? status !== 200 : isTextUpTo(MAX_ACCEPTED_TEXT, text));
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
    const { fixed = {}, accepted } = submission;
    if (!fixed || typeof fixed !== 'object' || Array.isArray(fixed) || Object.keys(fixed).length > MAX_FIXED_FIELDS) return 'a submission has invalid fixed fields';
    for (const [name, value] of Object.entries(fixed)) {
      if (!isField(name) || Object.hasOwn(fields, name) || typeof value !== 'string' || value.length > MAX_VALUE) return 'a submission has an invalid fixed field';
    }
    if (accepted !== undefined && !isAcceptedAnswer(accepted)) return 'a submission has an invalid accepted answer';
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

/** Of a text as it is in HTML, the text a reader sees: `We&#39;ll reply` is "We'll reply". */
function withoutHtmlEscapes(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(?:#(\d{1,6})|#x([0-9a-f]{1,5})|(amp|lt|gt|quot|apos));/gi, (_escape, decimal, hex, name) =>
    name ? named[name.toLowerCase()] : String.fromCodePoint(decimal ? Number(decimal) : Number.parseInt(hex, 16)),
  );
}

/**
 * Whether the lab itself sends `text`, in an entry or a fixed value. A form that refuses an entry is
 * often shown again with what was typed in it, or above a list of earlier entries: such a text is
 * then on the page whether the app took the entry or not.
 */
export function sendsText(submissions, text) {
  const wanted = [text, withoutHtmlEscapes(text)];
  return submissions.some(({ fixed, fields }) => [fixed ?? {}, fields].flatMap(Object.values).some((value) => wanted.some((part) => value.includes(part))));
}

/** The most of a page that is read to look for the declared text. */
const MAX_PAGE_BYTES = 256 * 1024;

/**
 * Whether the start of a page has `text` in it, as the app sent it. Reading stops there, at
 * MAX_PAGE_BYTES or when the request's time is over, and nothing of the page is kept or reported.
 */
async function pageShows(response, text) {
  const decoder = new TextDecoder();
  let left = MAX_PAGE_BYTES;
  let end = '';
  try {
    for await (const chunk of response.body ?? []) {
      const read = end + decoder.decode(chunk.subarray(0, left), { stream: true });
      if (read.includes(text)) return true;
      left -= chunk.length;
      if (left <= 0) return false;
      // The text can begin in one chunk and end in the next.
      end = read.slice(Math.max(0, read.length - text.length + 1));
    }
  } catch {
    // Cut off: the text was not seen.
  }
  return false;
}

/**
 * Posts a form with the cookies in `jar` (none when it is null), keeping what the app sets.
 * `onSend` is called right before the request is made, and not when there was no time for it.
 * `shown`: whether the page has the text of `accepted`, looked for within the time of the request.
 */
async function postForm(base, routePath, fields, jar, pace, { onSend, accepted: declared } = {}) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (jar && jar.size > 0) headers.Cookie = cookieHeader(jar);
  let shown = false;
  const response = await pace.request(async (requestEnds) => {
    onSend?.();
    const answer = await fetch(new URL(routePath, base), {
      method: 'POST',
      redirect: 'manual',
      headers,
      body: new URLSearchParams(fields).toString(),
      signal: requestEnds,
    });
    if (declared?.text !== undefined && answer.status === declared.status) shown = await pageShows(answer, declared.text);
    return answer;
  });
  if (jar) keepCookies(jar, response);
  const location = response.headers.get('location');
  await discardBody(response);
  return { status: response.status, location, shown };
}

/** Longer than any address a form leads to: a longer one matches nothing. */
const MAX_TARGET = 2048;

/**
 * Path and query of the page a redirect leads to. Null for anything that is not a redirect within
 * the app: another host, or the same one under https, has not shown that the app took the post.
 */
function redirectTarget(base, requestPath, status, location) {
  if (status < 300 || status > 399 || !location) return null;
  try {
    const url = new URL(location, new URL(requestPath, base));
    const target = url.pathname + url.search;
    return url.origin === base.origin && url.protocol === base.protocol && target.length <= MAX_TARGET ? target : null;
  } catch {
    return null;
  }
}

/**
 * What each "*" of `pattern` stands for in `target`: one or more characters other than "/", "?" and
 * "&". Null when `target` is not `pattern`. Every part between two stars is taken at the first place
 * it fits, which leaves the most room for the rest, so no place is tried twice: at most pattern
 * times target steps, both of bounded length.
 */
export function matchLocation(pattern, target) {
  const [start, ...parts] = pattern.split('*');
  if (parts.length === 0) return target === pattern ? [] : null;
  if (!target.startsWith(start)) return null;
  const stars = [];
  let at = start.length;
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1;
    const from = at;
    do {
      if (at >= target.length || '/?&'.includes(target[at])) return null;
      at++;
      // What follows the last star has to reach the end.
    } while (!target.startsWith(part, at) || (last && at + part.length < target.length));
    stars.push(target.slice(from, at));
    at += part.length;
  }
  return at === target.length ? stars : null;
}

/**
 * Whether `text`, a part of the address one entry led to, is an id. Many apps send an entry they
 * refused to a page such as "/notes/new", which "/notes/*" must not take for a note. So it needs a
 * digit, other than those of a percent-encoded character, or it is new for this entry and as long as
 * what the other entries got there (`others`), as random letters are. Numbers alone say nothing of
 * a word that happens to be as long.
 */
export function isId(text, others) {
  if (/\d/.test(text.replace(/%[0-9a-f]{2}/gi, ''))) return true;
  return !others.includes(text) && others.every((other) => other.length === text.length) && others.some((other) => /[a-z]/i.test(other));
}

/**
 * For each of `targets`, where the answers to the entries of one input led, whether it is `pattern`
 * with an id for every "*". Null stands for an answer that led nowhere.
 */
export function matchLocations(pattern, targets) {
  const matches = targets.map((target) => (target === null ? null : matchLocation(pattern, target)));
  return matches.map((stars, own) => stars !== null && stars.every((text, i) => isId(text, matches.flatMap((other, at) => (at === own || other === null ? [] : [other[i]])))));
}

/**
 * Words that the paths and queries of many apps have in them. In an address they say nothing of
 * whom it is about, nor does a single letter. Any other word could be a name or a key that the app put there, in any form.
 */
const ROUTE_WORDS = new Set(
  ('a about access accept accepted account accounts action active add added admin after again alert all an and answer api app apply archive article articles as ask at auth author authors back board book books by cart categories category ' +
    'change changed check checkout city code comment comments complete completed confirm confirmation confirmed contact content count create created customer customers dashboard data date days delete deleted description detail details done draft drafts ' +
    'edit email empty en entries entry err error errors event events exists fail failed failure false feedback field file files filter flash for form forms from group groups health help history home hello html id ids in inbox index info inquiry invalid invoice invoices is item items js json ' +
    'key keys kind lang last latest limit list lists locale login logout mail main manage me member members menu message messages missing mode msg my name new news next no not note notes notice ok on open order orders overview page pages part password path payment phone php place post posts preview prev previous product products profile project projects public ' +
    'query question questions read received recipe recipes record records ref refused register rejected remove removed reply report reports request requests required reset result results return returned review reviews room rooms save saved search section send sent service services session sessions setting settings share shop show sign signin signout signup size sort start state status step store sub submission submissions submit submitted subscribe success successful support ' +
    'tab tag tags task tasks team test text thank thanks thankyou the thread threads ticket tickets time title to todo todos token tokens topic topics true type updated update upload uploads user username users v valid validation version view web week welcome with year yes you your').split(' '),
);

/** Stands in a reported address for a part that is no id and that the lab does not know the words of. */
export const HIDDEN = '[hidden]';

/** The words of a path, a name or a value, in small letters: `savedNotes`, `saved-notes` and `saved%20notes` have the same two. */
function wordsOf(text) {
  return percentDecoded(text).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
}

/** Every word that the routes of bugfinder.json have in them: the repository's owner wrote those for the lab. */
function declaredWords(signInPath, submissions) {
  return new Set([signInPath ?? '', ...submissions.flatMap(({ path, fields, fixed, accepted }) => [path, accepted?.location ?? '', ...Object.keys(fields), ...Object.keys(fixed ?? {})])].flatMap(wordsOf));
}

/**
 * Where the answers to the entries of one input led, as far as that may leave the container: with
 * "*" for an id, as it would be declared, and HIDDEN for a part with a word in it that is neither a
 * usual one of routes nor in `known`. A part that is an id and in no other answer is one, so "/notes/1" and
 * "/notes/2" both give "/notes/*". A part that some answers share stays as it is, when its words may:
 * "?status=0" and "?status=1" may be a refused entry and a taken one.
 */
export function shownTargets(targets, known) {
  const isPlain = (text) => wordsOf(text).every((word) => /^(?:[a-z]|\d{1,2})$/.test(word) || ROUTE_WORDS.has(word) || known.has(word));
  const split = targets.map((target) => target.split(/([/?&])/));
  const shown = split.map((parts, own) =>
    parts
      .map((part, i) => {
        // Every second one is a separator.
        if (i % 2 === 1) return part;
        const name = part.slice(0, part.indexOf('=') + 1);
        const value = part.slice(name.length);
        if (!isPlain(name)) return HIDDEN;
        const others = split.flatMap((other, at) => (at !== own && other.length === parts.length && other[i].startsWith(name) ? [other[i].slice(name.length)] : []));
        if (others.length > 0 && !others.includes(value) && isId(value, others)) return `${name}*`;
        if (isPlain(value)) return part;
        return `${name}${isId(value, others) ? '*' : HIDDEN}`;
      })
      .join(''),
  );
  // A line with "*" that would not cover this very answer is no line to declare.
  return shown.map((text, own) => (text.includes(HIDDEN) || !text.includes('*') || matchLocations(text, targets)[own] ? text : text.replaceAll('*', HIDDEN)));
}

/** What is reported of a redirect target: only the plain characters of an address, and only a short one. */
const PLAIN_TARGET = /^\/[A-Za-z0-9/?&=._~%+:,@-]*$/;

/** A shorter part of a cookie's value can be in an address by chance. */
const MIN_SECRET = 8;

function percentDecoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Whether an address has one of `secrets` in it, or a part of one: a signed cookie is an id and its signature. */
function holdsSecret(target, secrets) {
  const address = percentDecoded(target);
  return secrets
    .map(percentDecoded)
    .flatMap((secret) => [secret, ...secret.split(/[^A-Za-z0-9_-]+/)])
    .some((part) => part.length >= MIN_SECRET && address.includes(part));
}

/**
 * What the lab learns of the answers to the submissions: never a text of a page, nor an address with
 * a value of the session in it, and of another one only the words that say nothing private (see
 * shownTargets). The address itself is only compared, here in the container. The answers are judged together,
 * since what is an id shows only next to the answers to the other entries of the same input.
 */
function submissionReports(base, signInPath, answers) {
  const known = declaredWords(signInPath, answers.map(({ submission }) => submission));
  const mayShow = ({ target, secret }) => target !== null && !secret && target.length <= MAX_LOCATION && PLAIN_TARGET.test(target);
  return answers.map((answer) => {
    const { submission, status, location, shown, target } = answer;
    if (status === 0) return { status, toSignIn: false };
    const report = { status, toSignIn: redirectsTo(base, submission.path, signInPath, status, location) };
    const declared = submission.accepted;
    if (declared?.location !== undefined) {
      const same = answers.filter((other) => other.submission.path === submission.path && other.submission.accepted?.location === declared.location);
      const matched = matchLocations(declared.location, same.map((other) => (other.status === declared.status ? other.target : null)));
      report.accepted = matched[same.indexOf(answer)];
      if (!report.accepted && status === declared.status && target !== null && matchLocation(declared.location, target) !== null) report.wordForStar = true;
    } else if (declared) report.accepted = status === declared.status && (declared.text === undefined || shown);
    if (mayShow(answer)) {
      const own = answers.filter((other) => other.submission.path === submission.path && other.status === status && mayShow(other));
      const text = shownTargets(own.map((other) => other.target), known)[own.indexOf(answer)];
      if (text.length <= MAX_SHOWN_LOCATION) report.location = text;
    }
    return report;
  });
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

/**
 * Posts the declared route once with a fixed value and no marker, with the cookies in `jar` or none.
 * `number` is part of the value: an app may refuse the same entry twice.
 */
async function controlPost(base, signInPath, submission, number, jar, pace) {
  // With the fixed values a real entry gets, so that an app that needs them does not refuse the control for lacking them.
  const fields = { ...submission.fixed, ...Object.fromEntries(Object.keys(submission.fields).map((name) => [name, `${CONTROL_VALUE} ${number}`])) };
  try {
    const answered = await postForm(base, submission.path, fields, jar, pace);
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
 * password and with the right one again as controls. Reports status codes, whether a response redirected to the
 * sign-in, and for a submission whether its answer was the declared one and the path a redirect led to: no
 * cookie, body or value text.
 *
 * @param {{ baseUrl: string, username: string, password: string,
 *   signIn: { path: string, usernameField: string, passwordField: string } | null,
 *   submissions: Array<{ path: string, fields: Record<string, string>, fixed?: Record<string, string>,
 *     accepted?: { status: number, location?: string, text?: string } }>,
 *   startupTimeoutMs?: number, requestTimeoutMs?: number, endsAt?: number, signal?: AbortSignal,
 *   onSignIn?: () => void }} options
 */
export async function runInputProbe({ baseUrl, username, password, signIn, submissions, startupTimeoutMs = 20_000, requestTimeoutMs = 5_000, endsAt, signal, onSignIn }) {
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

  const inputs = { signIn, submissions };
  const pace = createPace({
    endsAt: endsAt ?? Date.now() + probeTimeMs({ startupTimeoutMs, requestTimeoutMs, inputs }),
    requests: probeRequests(inputs),
    requestTimeoutMs,
    signal,
  });
  const report = (result) => (pace.ranOut() ? { ...result, outOfTime: true } : result);

  const unreachable = await pace.waitForApp(base, startupTimeoutMs);
  if (unreachable !== null) return report({ reachable: false, signIn: null, submissions: [], error: unreachable });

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
    const onSend = () => {
      signInSentAt = Date.now();
      onSignIn?.();
    };
    try {
      answer = await postForm(base, signIn.path, fieldsWith(String(password ?? '')), jar, pace, { onSend });
      // Names only, never values: the lab uses them to remove `name=value` from stored log lines.
      const cookieNames = [...jar.keys()].filter((name) => COOKIE_NAME.test(name)).slice(0, MAX_COOKIE_NAMES);
      signedIn = { status: answer.status, cookieCount: jar.size, cookieNames };
      signInCookies = new Map(jar);
    } catch (err) {
      const sent = signInSentAt === undefined ? {} : { signInSentAt };
      return report({ reachable: true, signIn: null, ...sent, submissions: [], error: `sign-in request failed: ${describeError(err)}` });
    }
    // Without a session cookie the posts would only reach the app as a stranger: none is made.
    if (!accepted(signedIn.status) || jar.size === 0) return { reachable: true, signIn: signedIn, signInSentAt, submissions: [], error: null };
    // Two ways to confirm that the cookies carry a session: the page the sign-in led to, with
    // and without them, as the sign-in probe does; and the first declared route, posted with a
    // fixed value and no marker, which an app with a working sign-in takes with them and turns
    // away without them.
    followUp = followUpTarget(base, signIn.path, signedIn.status, answer.location);
    if (followUp) session = await checkSession(followUp, jar, pace);
    control = await controlPost(base, signIn.path, submissions[0], 1, null, pace);
  }

  const answers = [];
  let error = null;
  for (const submission of submissions) {
    if (signal?.aborted) break;
    let sent = false;
    const cookies = [...jar.values()];
    try {
      const { accepted: declared, fixed, fields } = submission;
      // A text the lab sends itself shows nothing, so it is not looked for.
      const wanted = declared?.text !== undefined && sendsText(submissions, declared.text) ? undefined : declared;
      const answered = await postForm(base, submission.path, { ...fixed, ...fields }, jar, pace, { onSend: () => (sent = true), accepted: wanted });
      const target = redirectTarget(base, submission.path, answered.status, answered.location);
      // The cookies it was sent with, and those it set.
      const secret = target !== null && holdsSecret(target, [...cookies, ...jar.values(), String(password ?? '')]);
      answers.push({ ...answered, submission, target, secret });
    } catch (err) {
      // One entry per submission made: from here on there is no time for any.
      if (!sent) break;
      answers.push({ submission, status: 0, target: null });
      error ??= `a submission to ${submission.path} failed: ${describeError(err)}`;
    }
  }
  // The controls for the sign-in come after everything the session is needed for: an app may lock
  // the account, or end its sessions, after a wrong password.
  let controlSignedIn;
  let wrongPassword;
  let signedInAgain;
  if (signIn) {
    // The declared route refuses a stranger only when it takes this very post from the session.
    controlSignedIn = await controlPost(base, signIn.path, submissions[0], 2, jar, pace);
    const wrong = await tryWrongPassword({ base, signInPath: signIn.path, fields: fieldsWith(wrongPasswordFor(password)), jar: signInCookies, followUp, session, pace });
    wrongPassword = wrong.report;
    if (wrongPassword.status !== 0) {
      // The declared route as the refused attempt sees it. Without cookies that is the post of a stranger, already made.
      wrongPassword.post = wrong.jar.size > 0 ? await controlPost(base, signIn.path, submissions[0], 3, wrong.jar, pace) : control;
      const again = await signInAgain({ base, signInPath: signIn.path, fields: fieldsWith(String(password ?? '')), followUp, pace });
      signedInAgain = again.report;
      if (again.jar.size > 0) signedInAgain.post = await controlPost(base, signIn.path, submissions[0], 4, again.jar, pace);
    }
  }
  const result = { reachable: true, signIn: signedIn };
  if (signInSentAt !== undefined) result.signInSentAt = signInSentAt;
  if (session) result.session = session;
  if (control) result.control = control;
  if (controlSignedIn) result.controlSignedIn = controlSignedIn;
  if (wrongPassword) result.wrongPassword = wrongPassword;
  if (signedInAgain) result.signedInAgain = signedInAgain;
  return report({ ...result, submissions: submissionReports(base, signIn?.path, answers), error: error && clip(error, MAX_ERROR) });
}

function positiveInt(raw, fallback, digits = 7) {
  return raw && /^\d+$/.test(raw) && raw.length <= digits && Number(raw) > 0 ? Number(raw) : fallback;
}

async function main() {
  const baseUrl = process.argv[2];
  const mode = process.argv[3];
  if (!baseUrl || (mode !== undefined && (mode !== '--inputs' || !process.argv[4]))) {
    process.stderr.write('usage: node probe.mjs <baseUrl> [--inputs <plan.json>]\n');
    process.exitCode = 2;
    return;
  }
  const options = {
    baseUrl,
    username: process.env.LAB_SYNTHETIC_USER ?? '',
    password: process.env.LAB_SYNTHETIC_PASSWORD ?? '',
    startupTimeoutMs: positiveInt(process.env.LAB_PROBE_STARTUP_TIMEOUT_MS, 20_000),
    requestTimeoutMs: positiveInt(process.env.LAB_PROBE_REQUEST_TIMEOUT_MS, 5_000),
    endsAt: positiveInt(process.env.LAB_PROBE_ENDS_AT, undefined, 15),
  };
  let result;
  if (mode === '--inputs') {
    const { readFile } = await import('node:fs/promises');
    let plan;
    try {
      plan = JSON.parse(await readFile(process.argv[4], 'utf8'));
    } catch {
      plan = null;
    }
    result = await runInputProbe({ ...options, signIn: plan?.signIn ?? null, submissions: plan?.submissions });
  } else {
    result = await runSignInProbe(options);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write('probe failed\n');
    process.exitCode = 1;
  });
}
