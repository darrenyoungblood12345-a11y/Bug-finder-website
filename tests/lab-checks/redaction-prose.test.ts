import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { redactText, scrubValues } from '../../src/lab/redact.ts';
import { fakeModel } from '../assistant/helpers.ts';
import { withinMs } from './time-limit.ts';

// Regression: in the model's prose the whole rest of a line after `secret:` was removed, so its
// explanations (`secret: The session secret is hard-coded ...`) were lost. Prose now removes only
// a word that looks like a value; app output keeps the safe rule.

const READABLE = [
  'secret: The session secret is hard-coded in config.js on line 4.',
  'token: missing',
  'Auth: user signed in',
  'session: expired after 30 minutes, redirecting to /login',
];

describe('prose redaction', () => {
  it('keeps explanations after a secret-like name readable', () => {
    for (const text of READABLE) expect(redactText(text, 'prose').text).toBe(text);
  });

  it('removes a word that looks like a value, and only that word', () => {
    expect(redactText('password: hunter2x and more', 'prose').text).toBe('password: [redacted] and more');
    expect(redactText('api_key=abc$def is logged', 'prose').text).toBe('api_key=[redacted] is logged');
    expect(redactText('token: "plainword" was found', 'prose').text).toBe('token: "[redacted]" was found');
    expect(redactText('secret: Abcdefghijklmnopqrst here', 'prose').text).toBe('secret: [redacted] here');
  });

  it('leaves app output as it was: the rest of the line after a colon goes', () => {
    expect(redactText(READABLE[0]!, 'output').text).toBe('secret: [redacted]');
    expect(redactText('token: missing', 'output').text).toBe('token: [redacted]');
    expect(redactText('password: hunter2x and more', 'output').text).toBe('password: [redacted]');
  });

  it('keeps the model explanation readable in a source review, and still scrubs the file values', async () => {
    const quote = "const SESSION_SECRET = 'k9-hard-coded-value';";
    const model = fakeModel({
      reply: () =>
        JSON.stringify({
          findings: [
            {
              path: 'config.js',
              line: 1,
              category: 'hard-coded-secret',
              title: 'Hard-coded session secret',
              explanation: `secret: The session secret is hard-coded in config.js on line 1 as k9-hard-coded-value.`,
              quote,
              severity: 'high',
              remediation: 'token: missing from the environment; read it from there.',
            },
          ],
        }),
    });
    const result = await createModelSourceReviewer({ model })({
      check: CHECK_MODEL_SOURCE_REVIEW,
      files: [{ path: 'config.js', content: `${quote}\n` }],
      omitted: [],
      signal: new AbortController().signal,
    });
    const observation = result.observations[0]!;
    expect(observation.observed).toBe('secret: The session secret is hard-coded in config.js on line 1 as [redacted].');
    expect(observation.remediation).toBe('token: missing from the environment; read it from there.');
    expect(JSON.stringify(result)).not.toContain('k9-hard-coded');
  });
});

describe('passphrase', () => {
  it('is a secret-like name', () => {
    expect(redactText('passphrase: correct horse', 'output').text).toBe('passphrase: [redacted]');
    expect(redactText("const passphrase = 'correct horse';", 'source').text).toBe("const passphrase = '[redacted]';");
    expect(redactText('GPG_PASSPHRASE=hunter2x', 'output').text).toBe('GPG_PASSPHRASE=[redacted]');
  });
});

describe('scrubValues', () => {
  it('removes every value in one pass, longest and overlapping values together', () => {
    expect(scrubValues('a hunter2xyz b', ['hunter2', 'hunter2xyz'])).toEqual({ text: 'a [redacted] b', count: 1 });
    expect(scrubValues('x abcdefgh y', ['abcdef', 'defgh'])).toEqual({ text: 'x [redacted] y', count: 1 });
    expect(scrubValues('v1234 and v5678 and v1234', [' v1234 ', 'v5678', 'abc'])).toEqual({ text: '[redacted] and [redacted] and [redacted]', count: 3 });
    expect(scrubValues('nothing here', ['zzzz'])).toEqual({ text: 'nothing here', count: 0 });
  });

  it('costs the same however many values there are', () => {
    const values = Array.from({ length: 50_000 }, (_, i) => `v${String(i).padStart(5, '0')}`);
    const text = 'The value v01234 and v49999 are both here. '.repeat(40);
    const started = performance.now();
    const out = scrubValues(text, values);
    expect(performance.now() - started).toBeLessThan(withinMs(500));
    expect(out.text).not.toMatch(/v\d{5}/);
    expect(out.count).toBe(80);
  });
});
