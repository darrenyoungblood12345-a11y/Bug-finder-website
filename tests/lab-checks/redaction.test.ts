import { describe, expect, it } from 'vitest';
import { cookieFlagsSourceResult } from '../../src/lab/checks/cookie-flags-source.ts';
import { inputLoggingResult } from '../../src/lab/checks/input-logging.ts';
import type { InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { sessionCookieResult } from '../../src/lab/checks/session-cookie.ts';
import { redactText, redactedText } from '../../src/lab/redact.ts';
import { submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

// Regression: raw app output and literal source lines were copied into stored results with only
// clipping and plain-text escaping, so a secret an app printed or a repository hard-coded could
// be stored with the result. Every such text now goes through one shared redactor.

const SECRETS = ['hunter2-db-pass', 's3cr3t-in-url', 'ghp_0123456789abcdefghijABCDEFGHIJ0123', 'HardCoded-Cookie-Value', 'AbCdEf0123456789GhIjKl0123456789'];

function expectNoSecret(value: unknown): void {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) expect(text).not.toContain(secret);
}

describe('redactText', () => {
  it.each([
    ['DB_PASSWORD=hunter2-db-pass', 'DB_PASSWORD=[redacted]'],
    ['apiKey: "hunter2-db-pass" loaded', 'apiKey: "[redacted]" loaded'],
    ['connecting to postgres://admin:s3cr3t-in-url@db:5432/app', 'connecting to postgres://[redacted]@db:5432/app'],
    ['Authorization: Bearer abcdef123456', 'Authorization: Bearer [redacted]'],
    ['token ghp_0123456789abcdefghijABCDEFGHIJ0123 used', 'token [redacted] used'],
    ['Set-Cookie: sid=HardCoded-Cookie-Value; Path=/; HttpOnly', 'Set-Cookie: sid=[redacted]; Path=/; HttpOnly'],
    ['id AbCdEf0123456789GhIjKl0123456789 seen', 'id [redacted] seen'],
    ['mail from someone@example.com', 'mail from [redacted email]'],
  ])('output: %s', (input, expected) => {
    expect(redactedText(input, 'output')).toBe(expected);
  });

  it.each([
    ["res.setHeader('Set-Cookie', 'sid=HardCoded-Cookie-Value; Path=/');", "res.setHeader('Set-Cookie', 'sid=[redacted]; Path=/');"],
    ["res.cookie('sid', 'HardCoded-Cookie-Value', { httpOnly: false });", "res.cookie('sid', '[redacted]', { httpOnly: false });"],
    ["const SECRET = process.env.SECRET || 'hunter2-db-pass';", "const SECRET = process.env.SECRET || '[redacted]';"],
  ])('source: %s', (input, expected) => {
    expect(redactedText(input, 'source')).toBe(expected);
  });

  it('leaves ordinary diagnostics and code alone', () => {
    for (const text of [
      'Cannot start: could not read config/settings.json (ENOENT)',
      "res.cookie('session', makeToken(req.body.user), { httpOnly: false });",
      "'Set-Cookie': `sid=${id}; Path=/; SameSite=Lax`,",
      'const password = req.body.password;',
      'saved note { id: 3, titleLength: 5 }',
    ]) {
      expect(redactText(text, text.includes('(') || text.includes('=') ? 'source' : 'output')).toMatchObject({ text, redactions: [] });
    }
  });

  it('names what it removed by kind, never the value', () => {
    const result = redactText('PASSWORD=hunter2-db-pass TOKEN=x2', 'output');
    expect(result.redactions).toEqual(['2 values of secret-like names']);
    expect(result.redactions.join(' ')).not.toContain('hunter2');
  });

  it('stays fast on long runs of name characters', () => {
    const started = performance.now();
    redactText('a-'.repeat(100_000), 'source');
    redactText('a.'.repeat(100_000), 'output');
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe('checks keep no secret from app output or source', () => {
  it('session-cookie: the startup log tail is redacted, and still says what went wrong', () => {
    const logTail = [
      'loading settings',
      'DATABASE_URL=postgres://admin:s3cr3t-in-url@db/app',
      'DB_PASSWORD=hunter2-db-pass',
      'Cannot start: could not read config/settings.json (ENOENT)',
    ].join('\n');
    const result = sessionCookieResult({ probe: { reachable: false, signIn: null, error: null }, startupTimeoutMs: 4000, durationMs: 1, exitCode: 1, logTail });
    expectValidResult(result);
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('config/settings.json');
    expect(result.reason).toContain('3 other lines not shown');
    expectNoSecret(result);
  });

  it('session-cookie: a first line cut by clipping is dropped', () => {
    const result = sessionCookieResult({
      probe: { reachable: false, signIn: null, error: null },
      startupTimeoutMs: 4000,
      durationMs: 1,
      logTail: '...unter2-db-pass-tail\nCannot start',
    });
    expect(result.reason).not.toContain('unter2');
    expect(result.reason).toContain('Cannot start');
  });

  it('cookie-flags-source: the flagged line keeps no hard-coded cookie value, and says what was removed', async () => {
    const files = [{ path: 'server.js', content: "res.setHeader('Set-Cookie', 'sid=HardCoded-Cookie-Value; Path=/');\n" }];
    const result = await cookieFlagsSourceResult(files);
    expectValidResult(result);
    expect(result.outcome).toBe('flagged');
    const evidence = result.observations[0]!.evidence[0]!;
    expect(evidence.data.text).toBe("res.setHeader('Set-Cookie', 'sid=[redacted]; Path=/');");
    expect(evidence.redactions).toEqual(['1 cookie value']);
    expectNoSecret(result);
  });

  const manifest: InputManifest = {
    signIn: { path: '/login', usernameField: 'username', passwordField: 'password' },
    inputs: [{ path: '/notes', label: 'New note', fields: ['title'] }],
  };

  async function plan() {
    const { writers } = fakeWriters(['example-model-a'], (r) => `A ${r.field}`);
    const outcome = await writeTraffic(writers, manifest.inputs, new AbortController().signal);
    if (!outcome.ok) throw new Error(outcome.reason);
    return { manifest, writings: outcome.writings, submissions: submissionsFrom(outcome.writings, manifest.inputs) };
  }

  it('input-logging: a startup tail is redacted', async () => {
    const p = await plan();
    const result = inputLoggingResult({
      ...p,
      probe: { reachable: false, signIn: null, submissions: [], error: null },
      output: 'starting\nAPI_TOKEN=ghp_0123456789abcdefghijABCDEFGHIJ0123\nCannot start: could not load lib/note-store.js\n',
      outputComplete: true,
      password: 'SyntheticPassword-0123456789abcd',
      startupTimeoutMs: 4000,
      exitCode: 1,
      durationMs: 1,
    });
    expectValidResult(result);
    expect(result.reason).toContain('lib/note-store.js');
    expectNoSecret(result);
  });

  it('input-logging: log lines kept as evidence are redacted, and the evidence says so', async () => {
    const p = await plan();
    const leaked = p.writings.map((w) => `POST /notes title=${w.value} session=hunter2-db-pass`).join('\n');
    const result = inputLoggingResult({
      ...p,
      probe: { reachable: true, signIn: { status: 302, cookieCount: 1 }, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 }, submissions: p.submissions.map(() => ({ status: 303, accepted: true })), error: null },
      output: `listening\n${leaked}\n`,
      outputComplete: true,
      password: 'SyntheticPassword-0123456789abcd',
      startupTimeoutMs: 4000,
      durationMs: 1,
    });
    expectValidResult(result);
    expect(result.outcome).toBe('fail');
    const log = result.observations[0]!.evidence.find((e) => e.type === 'process_log')!;
    expect((log.data.lines as string[])[0]).toContain('session=[redacted]');
    expect(log.redactions).toContain('value of a secret-like name removed by the redactor');
    expect(log.summary).toContain('secret-like values removed');
    expectNoSecret(result);
  });
});
