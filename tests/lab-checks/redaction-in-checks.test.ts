import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { cookieFlagsSourceResult } from '../../src/lab/checks/cookie-flags-source.ts';
import { inputLoggingResult } from '../../src/lab/checks/input-logging.ts';
import type { InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import { fakeModel } from '../assistant/helpers.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';
import { withinMs } from './time-limit.ts';

// Regression: checks redacted a whole line (up to 256 KB of app output or source) and only then
// clipped it to a few hundred characters, so a hostile line stalled the lab worker for minutes.
// Lines are now clipped first, and a value cut off at the clip still follows its name.

const BOUND_MS = withinMs(2000);
const LONG = 256 * 1024;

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

describe('checks clip a line before they redact it', () => {
  it('input-logging: long hostile log lines are handled quickly, and a value at the clip is removed', async () => {
    const p = await plan();
    const marker = p.writings[0]!.marker;
    const hostile = [
      `${marker} Cookie: ${'a'.repeat(LONG)}`,
      `${marker} Set-Cookie: a=${'${'.repeat(LONG / 2)}`,
      `${marker} Cookie: a=${'b${'.repeat(LONG / 3)}`,
      `${marker} ${'x '.repeat(140)}DB_PASSWORD=hunter2-db-pass-and-more-of-it`,
    ];
    const started = performance.now();
    const result = inputLoggingResult({
      ...p,
      probe: { reachable: true, signIn: { status: 302, cookieCount: 1 }, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 }, submissions: p.submissions.map(() => ({ status: 303, accepted: true })), error: null },
      output: `listening\n${hostile.join('\n')}\n`,
      outputComplete: true,
      password: 'SyntheticPassword-0123456789abcd',
      startupTimeoutMs: 4000,
      durationMs: 1,
    });
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    expectValidResult(result);
    expect(result.outcome).toBe('fail');
    const text = JSON.stringify(result);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('hunt');
  });

  it('cookie-flags-source: a long flagged line is handled quickly', async () => {
    const files = [{ path: 'server.js', content: `res.setHeader('Set-Cookie', 'sid=${'a'.repeat(LONG)}; Path=/');\n` }];
    const started = performance.now();
    const result = await cookieFlagsSourceResult(files);
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    expectValidResult(result);
    expect(JSON.stringify(result)).not.toContain('aaaaaaaa');
  });

  it('model source review: a long cited line and a long reply are handled quickly', async () => {
    const line = `const cookieHeader = 'Cookie: ${'a'.repeat(LONG)}';`;
    const model = fakeModel({
      reply: () =>
        JSON.stringify({
          findings: [
            {
              path: 'server.js',
              line: 1,
              category: 'hard-coded-secret',
              title: `Cookie: ${'a'.repeat(LONG)}`,
              explanation: `Set-Cookie: a=${'${'.repeat(LONG / 2)}`,
              quote: line.slice(0, 80),
              severity: 'high',
              remediation: `Cookie: a=${'b${'.repeat(LONG / 3)}`,
            },
          ],
        }),
    });
    const started = performance.now();
    const result = await createModelSourceReviewer({ model })({
      check: CHECK_MODEL_SOURCE_REVIEW,
      files: [{ path: 'server.js', content: `${line}\n` }],
      omitted: [],
      signal: new AbortController().signal,
    });
    expect(performance.now() - started).toBeLessThan(BOUND_MS * 2);
    expect(result.outcome).toBe('flagged');
    const observation = result.observations[0]!;
    expect(observation.title.length).toBeLessThanOrEqual(200);
    expect(String(observation.evidence[0]!.data.text).length).toBeLessThanOrEqual(300);
  });
});
