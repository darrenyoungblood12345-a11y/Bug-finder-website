import { describe, expect, it } from 'vitest';
import { redactText, redactedText } from '../../src/lab/redact.ts';

// Regression: an option such as `-p` does not say that its value is a password, so that the value
// was kept, and of a password with an `@` in it only the part before that was taken out.

describe('the shared redactor removes a password given to a command', () => {
  it.each(['output', 'source', 'prose'] as const)('in the mode for %s, and names it', (mode) => {
    const result = redactText('mysql -uroot -pletmein shop', mode);
    expect(result).toEqual({ text: 'mysql -uroot -p[redacted] shop', redactions: ['1 password in a command or a setting'], removed: ['letmein'] });
  });

  it('leaves the name of the user alone in other text when the password is the same word', () => {
    expect(redactText('mysql -uroot -proot shop', 'output')).toMatchObject({ text: 'mysql -uroot -p[redacted] shop', removed: [] });
  });

  it('finds the option on the next line of the command', () => {
    expect(redactText('docker login \\\n  -u bob \\\n  -p letmein', 'output').text).toBe('docker login \\\n  -u bob \\\n  -p [redacted]');
  });
});

describe('the shared redactor removes the whole password of an address', () => {
  it.each([
    ['postgres://admin:P@ss@w0rd@db:5432/app', 'postgres://[redacted]@db:5432/app'],
    ['postgres://admin:let/me/in@db:5432/app', 'postgres://[redacted]@db:5432/app'],
    ['redis://:let/mein@cache:6379', 'redis://[redacted]@cache:6379'],
  ])('%s', (address, expected) => {
    for (const mode of ['output', 'source', 'prose'] as const) expect(redactedText(`url ${address} used`, mode)).toBe(`url ${expected} used`);
  });

  it.each(['http://localhost:3000/@fs/a.js', 'http://localhost:port/users/@me', 'http://${host}:${port}/users/@me', 'https://cdn.example.com/npm/pkg@1.2.3/a.js'])(
    'an address without one stays: %s',
    (address) => {
      expect(redactText(address, 'output')).toMatchObject({ text: address, redactions: [] });
    },
  );
});
