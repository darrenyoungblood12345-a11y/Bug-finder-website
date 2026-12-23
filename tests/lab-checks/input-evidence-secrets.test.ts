import { describe, expect, it } from 'vitest';
import { inputLoggingResult } from '../../src/lab/checks/input-logging.ts';
import type { InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const COOKIE = 'SECRETSESSIONVALUE123';
const OTHER_COOKIE = 'SECRETTWO456';
const TOKEN = 'tok_live_abc';
const MANIFEST: InputManifest = { signIn: null, inputs: [{ path: '/notes', label: 'New note', fields: ['body'] }] };

/** Log lines that leak an entry next to a session cookie or a bearer token, in the shapes apps print them. */
const LINES: Array<(ref: string) => string> = [
  // The line the review found stored with the cookie value and the token.
  (ref) => `POST /notes cookie="sid=${COOKIE}" auth="Bearer ${TOKEN}" body=hi ref ${ref}`,
  (ref) => `POST /notes cookie='sid=${COOKIE}; other=${OTHER_COOKIE}' body=hi ref ${ref}`,
  (ref) => `POST /notes cookie=sid=${COOKIE};other=${OTHER_COOKIE} body=hi ref ${ref}`,
  (ref) => `POST /notes Cookie: sid=${COOKIE}; other=${OTHER_COOKIE} body=hi ref ${ref}`,
  (ref) => `POST /notes set-cookie: sid=${COOKIE}; Path=/; HttpOnly body=hi ref ${ref}`,
  (ref) => `POST /notes Set-Cookie="sid=${COOKIE}; Path=/" body=hi ref ${ref}`,
  (ref) => `POST /notes Authorization: Bearer ${TOKEN} body=hi ref ${ref}`,
  (ref) => `{"method":"POST","headers":{"cookie":"sid=${COOKIE}","authorization":"Bearer ${TOKEN}"},"body":"hi ref ${ref}"}`,
  (ref) => `{"cookie":"sid=${COOKIE}; other=${OTHER_COOKIE}","body":"hi ref ${ref}"}`,
  (ref) => `POST /notes headers={ cookie: 'sid=${COOKIE}', authorization: 'Bearer ${TOKEN}' } body=hi ref ${ref}`,
];

async function plan() {
  const { writers } = fakeWriters(['example-model-a'], () => 'hi');
  const written = await writeTraffic(writers, MANIFEST.inputs, new AbortController().signal);
  if (!written.ok) throw new Error(written.reason);
  return { writings: written.writings, submissions: submissionsFrom(written.writings) };
}

describe('input-logging: stored log lines keep no cookie value or token', () => {
  it.each(LINES.map((line, index) => [index, line] as const))('line shape %i', async (_index, line) => {
    const { writings, submissions } = await plan();
    const output = `listening\n${line(writings[0]!.marker)}\n`;
    const result = inputLoggingResult({
      manifest: MANIFEST,
      writings,
      submissions,
      probe: { reachable: true, signIn: null, submissions: submissions.map(() => ({ status: 201 })), error: null },
      output,
      outputComplete: true,
      password: '',
      startupTimeoutMs: 1000,
      durationMs: 1,
    });
    expectValidResult(result);
    expect(result.outcome).toBe('fail');
    const evidence = result.observations[0]!.evidence.find((e) => e.type === 'process_log')!;
    const [stored] = evidence.data.lines as string[];
    expect(stored).toContain('[marker]');
    expect(evidence.summary).toContain('secret-like values removed');
    const everything = JSON.stringify(result);
    expect(everything).not.toContain(COOKIE);
    expect(everything).not.toContain(OTHER_COOKIE);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(writings[0]!.marker);
  });

  // Shapes with no `cookie` label: only the cookie names the probe reports tell the lab what they are.
  const UNLABELLED: Array<(ref: string) => string> = [
    (ref) => `req {"cookies":{"sid":"${COOKIE}"},"body":"hi ref ${ref}"}`,
    (ref) => `req { cookies: { sid: '${COOKIE}' }, body: 'hi ref ${ref}' }`,
    (ref) => `connect.sid=s%3A${COOKIE}.abc body=hi ref ${ref}`,
    (ref) => `POST /notes sid=${COOKIE} body=hi ref ${ref}`,
    (ref) => `POST /notes SID: ${COOKIE} body=hi ref ${ref}`,
  ];
  it.each(UNLABELLED.map((line, index) => [index, line] as const))('a session cookie printed without a label, shape %i', async (_index, line) => {
    const { writings, submissions } = await plan();
    const manifest: InputManifest = { ...MANIFEST, signIn: { path: '/login', usernameField: 'username', passwordField: 'password' } };
    const result = inputLoggingResult({
      manifest,
      writings,
      submissions,
      probe: {
        reachable: true,
        signIn: { status: 302, cookieCount: 2, cookieNames: ['sid', 'connect.sid'] },
        session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 },
        submissions: submissions.map(() => ({ status: 201 })),
        error: null,
      },
      output: `listening\n${line(writings[0]!.marker)}\n`,
      outputComplete: true,
      password: 'synthetic-password-for-this-test',
      startupTimeoutMs: 1000,
      durationMs: 1,
    });
    expectValidResult(result);
    expect(result.outcome).toBe('fail');
    const everything = JSON.stringify(result);
    expect(everything).not.toContain(COOKIE);
    expect(everything).toContain('cookie values');
  });

  it('a piece of text made of rules or spaces is not taken for the entry', async () => {
    const { leakNeedles } = await import('../../src/lab/checks/input-logging.ts');
    const marker = 'bfm-0123456789abcdef';
    const headMarker = 'bfm-01234567';
    expect(leakNeedles({ marker, headMarker, text: '-'.repeat(40) })).toEqual([marker, headMarker]);
    expect(leakNeedles({ marker, headMarker, text: 'I could not find my order history page' })).toContain('i could not find my orde');
  });

  it('handles a long hostile line quickly', async () => {
    const { writings, submissions } = await plan();
    for (const filler of ['cookie=a;'.repeat(20_000), 'cookie="'.repeat(20_000), 'Cookie= '.repeat(20_000), "cookie='a;b ".repeat(20_000)]) {
      const started = performance.now();
      const result = inputLoggingResult({
        manifest: MANIFEST,
        writings,
        submissions,
        probe: { reachable: true, signIn: null, submissions: submissions.map(() => ({ status: 201 })), error: null },
        output: `${filler} ref ${writings[0]!.marker}\n`,
        outputComplete: true,
        password: '',
        startupTimeoutMs: 1000,
        durationMs: 1,
      });
      expect(performance.now() - started).toBeLessThan(500);
      expect(result.outcome).toBe('fail');
    }
  });
});
