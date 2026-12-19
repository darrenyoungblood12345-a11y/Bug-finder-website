// Synthetic sign-in probe. Zero dependencies: runs imported by the lab, or alone inside a
// container as `node probe.mjs <baseUrl>` with the credentials in the environment.
// It reports facts about the sign-in response. Cookie values never leave this module.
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

  try {
    const response = await fetch(new URL('/login', base), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: String(username ?? ''), password: String(password ?? '') }).toString(),
      signal: requestSignal(requestTimeoutMs, signal),
    });
    const cookies = summarizeSetCookies(response.headers.getSetCookie());
    await discardBody(response);
    return {
      reachable: true,
      signIn: { status: response.status, ...cookies },
      error: null,
    };
  } catch (err) {
    return { reachable: true, signIn: null, error: `sign-in request failed: ${describeError(err)}` };
  }
}

function positiveInt(raw, fallback) {
  return raw && /^\d{1,7}$/.test(raw) && Number(raw) > 0 ? Number(raw) : fallback;
}

async function main() {
  const baseUrl = process.argv[2];
  if (!baseUrl) {
    process.stderr.write('usage: node probe.mjs <baseUrl>\n');
    process.exitCode = 2;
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
