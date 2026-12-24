import { describe, expect, it } from 'vitest';
import { redactClipped, redactText, type RedactionMode } from '../../src/lab/redact.ts';
import { withinMs } from './time-limit.ts';

// Regression: the text was cut before it was redacted, so a cut that fell just before the `@` of
// a URL's credentials or an email address left the part before it unrecognized and kept it:
// `url postgres://bob:hunter2xyz@host/db` clipped to 32 kept the password. Now a window a little
// longer than the clip is redacted first and the result is clipped.

const SAMPLES: Array<[string, string]> = [
  ['url credentials', 'url postgres://bob:hunter2xyz@host/db and more text after it'],
  ['url password with an at sign', 'url postgres://bob:hunt@er2xyz@host/db and more text after it'],
  ['command password', 'run mysql -uroot -phunter2xyz shop and more text after it'],
  ['piped password', `run echo hunter2xyz | docker login ${'--debug '.repeat(12)}--password-stdin and more`],
  ['bearer header', 'GET /api Authorization: Bearer abcDEF123456ghiJKL789mno trailing'],
  ['cookie header', 'Cookie: sid=s3cr3tSidValue; theme=darkModeValue7'],
  ['password', 'login failed password=hunter2xyz for user'],
  ['quoted password', 'const password = "hunter2xyz"; next()'],
  ['jwt', 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U end'],
  ['private key', 'key -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7bq9xKpZ\nQwErTyUiOpAsDfGh\n-----END RSA PRIVATE KEY----- done'],
  ['email', 'email bob.smith@example.com sent'],
  ['passphrase', 'gpg passphrase=correcthorse99 ok'],
  ['long url password', `x postgres://admin:${'p4ssW0rd'.repeat(40)}@db.internal/app tail`],
  ['long bearer token', `${'filler '.repeat(60)}Bearer ${'aB3'.repeat(120)} tail`],
  ['long jwt', `jwt eyJ${'aB3xY9'.repeat(30)}.eyJ${'qW7eR2'.repeat(30)}.${'zX5cV8'.repeat(30)} tail`],
  ['secret after padding', `${'word '.repeat(80)}password=hunter2xyz${' more'.repeat(100)}`],
  ['email after padding', `${'word '.repeat(80)}mail ${'abcdefgh.'.repeat(6)}x@example.com${' more'.repeat(100)}`],
];

/** Every 4-character piece of a value the unclipped redaction removes that is not in its output anyway. */
function secretPieces(text: string, mode: RedactionMode): string[] {
  const full = redactText(text, mode);
  const pieces = new Set<string>();
  for (const value of full.removed) {
    for (let i = 0; i + 4 <= value.length; i++) {
      const piece = value.slice(i, i + 4);
      if (!full.text.includes(piece) && !/\s/.test(piece)) pieces.add(piece);
    }
  }
  return [...pieces];
}

describe('redactClipped at every cut position', () => {
  for (const mode of ['output', 'source'] as const) {
    for (const [name, line] of SAMPLES) {
      it(`never shows a piece of a removed secret: ${name} (${mode})`, () => {
        const pieces = secretPieces(line, mode);
        if (mode === 'output') expect(pieces.length).toBeGreaterThan(0);
        for (let max = 1; max <= line.length + 1; max++) {
          const out = redactClipped(line, max, mode).text;
          expect(out.length, `length at ${max}`).toBeLessThanOrEqual(Math.max(max, 3));
          const leaked = pieces.find((piece) => out.includes(piece));
          expect(leaked, `cut at ${max}: ${JSON.stringify(out)}`).toBeUndefined();
          expect(out, `cut at ${max}`).not.toMatch(/\[redac(?!ted[^\]]*\])/);
        }
      });
    }
  }

  it('removes the password of a URL cut just before its @', () => {
    const out = redactClipped('url postgres://bob:hunter2xyz@host/db', 32).text;
    expect(out).not.toContain('hunter');
    expect(out).not.toContain('bob:');
    expect(out.startsWith('url postgres://')).toBe(true);
  });

  it('removes the local part of an email cut just after its @', () => {
    for (let max = 19; max <= 26; max++) {
      const out = redactClipped('email bob.smith@example.com', max).text;
      expect(out).not.toContain('bob.smith');
      expect(out).not.toContain('smith');
    }
  });

  it('keeps ordinary text before the clip', () => {
    const line = `${'plain words here '.repeat(40)}`;
    const out = redactClipped(line, 100).text;
    expect(out).toBe(`${line.slice(0, 97)}...`);
  });

  it('reads a bounded window of a very long line', () => {
    const line = `password=hunter2xyz ${'a@b '.repeat(250_000)}`;
    const started = performance.now();
    const out = redactClipped(line, 300);
    expect(performance.now() - started).toBeLessThan(withinMs(200));
    expect(out.text.length).toBeLessThanOrEqual(300);
    expect(out.text).not.toContain('hunter2');
  });
});
