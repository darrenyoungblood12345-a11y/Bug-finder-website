import { describe, expect, it } from 'vitest';
import { hideLiterals, linesInsideComments, redactClipped, redactText, type RedactionMode } from '../../src/lab/redact.ts';
import { withinMs } from './time-limit.ts';

// Regression: several redactor patterns ran in quadratic time or worse on hostile input. An app
// under review controls its own output, and checks redact lines and whole files of up to 256 KB,
// so `Cookie: aaaa...` took 86 s at 256 KB and `Set-Cookie: a=${${...` did not finish at 1 MB.
// Every pattern must now be linear: each input below is about 1 MB, shaped against one pattern.

const N = 1_000_000;
const rep = (unit: string, prefix = '', suffix = ''): string => prefix + unit.repeat(Math.ceil((N - prefix.length - suffix.length) / unit.length)) + suffix;

const HOSTILE: Record<string, string> = {
  // One repeated character.
  'letters': rep('a'),
  'spaces': rep(' '),
  'dashes': rep('-'),
  'equals': rep('='),
  'double quotes': rep('"'),
  'backslashes': rep('\\'),
  'dollars': rep('$'),
  'braces': rep('{'),
  'colons': rep(':'),
  // Cookie headers and lists.
  'cookie header, one long name': rep('a', 'Cookie: '),
  'set-cookie, nested placeholders': rep('${', 'Set-Cookie: a='),
  'cookie, value and placeholder': rep('b${', 'Cookie: a='),
  'cookie, empty values': rep('a=;', 'Cookie: '),
  'cookie, names without values': rep('a ', 'Cookie: '),
  'cookie header without colon': rep(' ', 'Cookie'),
  'many cookie headers': rep('cookie '),
  // Secret-like names.
  'secret names run together': rep('token'),
  'secret names with spaces': rep('token '),
  'secret names with colons': rep('token:'),
  'open quoted values': rep('token="\\"', '', '\\\n'),
  'secret name then spaces': rep(' ', 'token'),
  'secret name, separator, spaces': rep(' ', 'token='),
  'short names': rep('a_pass_'),
  'flags': rep('--password '),
  'flag then spaces': rep(' ', '--pass'),
  'names with dots': rep('a.'),
  'listed flags': rep("'--password', "),
  'listed flags, open values': rep("'--token','\\'"),
  'listed flag then spaces': rep(' ', "'--token'"),
  'spoken names': rep('password '),
  'spoken names, open quotes': rep('password "'),
  'spoken name then spaces': rep(' ', 'password is'),
  'spoken name, long word': rep('a', 'password ', '1'),
  'spoken name, word of colons': rep(':', 'password a1', 'x'),
  'long name before a separator': rep('x', 'password', '=1'),
  'secret names on short lines': rep('secret: a\n'),
  'kept values after colons': rep('session: null '),
  'file and line names': rep('session.js:1 '),
  // Private keys, URLs and schemes.
  'private key header run': rep('A ', '-----BEGIN '),
  'private key end markers': rep('-----END A', '-----BEGIN PRIVATE KEY-----'),
  'key ends': rep('-----END PRIVATE KEY-----'),
  'key ends on lines': rep('\n-----END PRIVATE KEY-----'),
  'key lines without a start': rep('abc\n', '', '-----END PRIVATE KEY-----'),
  'a key line that does not end': rep('n+', '', '!\n-----END PRIVATE KEY-----'),
  'escapes in a key line': rep('\\n', 'a', '!\n-----END PRIVATE KEY-----'),
  'url, long userinfo': rep('x', 'a://'),
  'url schemes': rep('a://'),
  'url, many at signs': rep('a@', 'a://'),
  'url, slashes in the password': rep('a://b:c/'),
  'url, one long password with slashes': rep('a/', 'a://b:c'),
  'bearer then spaces': rep(' ', 'Bearer'),
  'bearer repeated': rep('Bearer '),
  // Known tokens.
  'jwt starts': rep('eyJ-'),
  'jwt near misses': rep('eyJaaaaa.'),
  'jwt one long segment': rep('a', 'eyJ', '.'),
  // Emails.
  'email, local parts': rep('a.'),
  'email, at signs': rep('a@'),
  'email, short domains': rep('a@a.'),
  'email, long domain': rep('a-', 'a@'),
  // String literals and cookie calls.
  'escaped quotes': rep('"\\"', '', '\\\n'),
  'escaped single quotes': rep("\\'", "'"),
  'template placeholders': rep('`${'),
  'cookie calls': rep('.cookie('),
  'cookie calls, open values': rep('.cookie(a, "\\"'),
  'cookie calls, no value': rep('.cookie(a,'),
  'cookie pair in a literal': rep('a', '"sid=', '"'),
  'lone cookie pairs': rep("'a=b',", 'cookie '),
  'lone cookie pair, placeholders': rep('${', 'cookie `a=', '`'),
  'joined values': rep("='+'"),
  'joined values, open': rep('=" + "\\"'),
  'cookies.set calls': rep('cookies.set('),
  // Token shapes.
  'mixed token run': rep('aA1'),
  'short case pieces': rep('Ab1'),
  'hex': rep('0a'),
  // Source assignments.
  'assignment of quotes': rep("'", 'token = '),
  'assignments with their value on the next line': rep('token =\n'),
  'comparisons': rep('token === '),
  'assignment of a number': rep('1', 'token = '),
  // A name and its value in a call, a comparison, an element or an ENV line.
  'setter calls': rep("set('token',"),
  'setter calls, open values': rep("set('token', \"\\\""),
  'setter names run together': rep('set'),
  'setter then spaces': rep(' ', 'set('),
  'setter name then spaces': rep(' ', "set('token'"),
  'equals calls': rep('token.equals('),
  'equals calls, open values': rep('token.equals("\\"'),
  'equals names': rep('token.equals'),
  'reversed comparisons': rep("'a' === token "),
  'reversed comparisons, spaces': rep("'' ".padEnd(40)),
  'reversed comparison, long name': rep('a', "'x' === "),
  'reversed equals': rep('"a".equals('),
  'elements': rep('<token>a</token>'),
  'elements never closed': rep('<token>'),
  'element, long value': rep('a', '<token>'),
  'element, long attributes': rep(' a', '<token'),
  'env words': rep('ENV token '),
  'env lines': rep('ENV token a\n'),
  'env lines without a value': rep('ENV token \n'),
  'env then spaces': rep(' ', 'ENV'),
  // Commands that are given a password.
  'commands': rep('curl '),
  'commands, many words': rep('a ', 'mysql '),
  'command, one long word': rep('a', 'curl '),
  'command then spaces': rep(' ', 'mysql'),
  'commands, options without a value': rep('mysql -p '),
  'commands, users without a password': rep('curl -u a '),
  'command, one long user': rep('a', 'curl -u '),
  'commands, open quotes': rep('curl "\''),
  'commands, quoted words': rep('mysql "a" \'b\' '),
  'commands over several lines': rep('mysql \\\n'),
  'command, joined addresses': rep('mysql a&'),
  'docker login': rep('docker login '),
  'piped words': rep('echo a|'),
  'piped word then spaces': rep(' ', 'echo a'),
  'netrc entries': rep('machine a login b '),
  'settings of redis': rep('requirepass '),
  'setting of redis then spaces': rep(' ', 'requirepass'),
  'indented lines': rep(`${' '.repeat(20)}\n`),
  'commands in sentences': rep('sshpass -p puts the '),
};

/** Shaped against the rules for words without quotes, which only hideLiterals has. */
const HOSTILE_WORDS: Record<string, string> = {
  'words that may be a value': rep('a1b2c3d4 '),
  'one long word that may be a value': rep('a1'),
  'pieces that may be a value': rep('a1b2c3d4='),
  'capitals before a number': rep(`${'A'.repeat(190)}a1b `),
  'capitals and numbers in turn': rep(`${'AV2'.repeat(60)}a_ `),
  'marks at the end of a word': rep(`${'!'.repeat(198)}a `),
  'marks of a list': rep('*', 'a1'),
  'words after a kind': rep('version a1b2c3d4 '),
  'parts of an address': rep(`${'a.'.repeat(90)}c1 `),
  'fields of a row': rep('a,', '', ' '),
  'hidden addresses in a row': rep('[redacted email],', '', ' '),
  'texts between tags': rep('>a1b2c3d4'),
  'fixed patterns': rep('/^abc1def'),
  'comments': rep('# '),
  'dates': rep('2024-01-01T'),
  'variables': rep('$a@'),
  'one long variable': rep('a', '$'),
  'marks of a pattern': rep('.*'),
  'numbers of a version': rep('20190308221718-'),
  'called names': rep('a1b2c3('),
  'line breaks of a page': rep('a<br'),
  'one long tag': rep('a', '<p '),
  'long tags': rep(`<p ${'a'.repeat(190)}>`),
  'texts after a brace': rep(`}${'a '.repeat(500)}`),
  'fields with tabs': rep('a\t'),
  'plain words': rep('ab '),
  'words of code': rep('return ab '),
  'imports': rep('from a import '),
  'marks put in': rep('[redacted '),
};

const BOUND_MS = withinMs(2000);

function time(text: string, mode: RedactionMode): number {
  const started = performance.now();
  redactText(text, mode);
  return performance.now() - started;
}

describe('the redactor is linear on hostile input', () => {
  for (const mode of ['output', 'source'] as const) {
    it.each(Object.keys(HOSTILE))(`${mode}: %s`, (name) => {
      const text = HOSTILE[name] as string;
      expect(text.length).toBeGreaterThanOrEqual(N - 16);
      expect(time(text, mode)).toBeLessThan(BOUND_MS);
    });
  }
});

describe('redactClipped', () => {
  it('redacts only the clipped part of a long line', () => {
    const started = performance.now();
    const result = redactClipped(HOSTILE['cookie header, one long name'] as string, 300, 'output');
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    expect(result.text.length).toBeLessThanOrEqual(300);
  });

  it('still removes a value cut off at the clip, after its name', () => {
    const line = `${'x '.repeat(140)}DB_PASSWORD=hunter2-db-pass-and-more-of-it`;
    const result = redactClipped(line, 300, 'output');
    expect(result.text.length).toBeLessThanOrEqual(300);
    expect(result.text).not.toContain('hunter2');
    expect(result.text).not.toContain('hunt');
  });

  it('does not keep the start of a token the clip cut in two', () => {
    const line = `${'x '.repeat(145)}AbCdEf0123456789GhIjKl0123456789`;
    const result = redactClipped(line, 300, 'output');
    expect(result.text).not.toContain('AbCd');
  });

  it('removes a source literal cut off at the clip', () => {
    const line = `const SECRET = process.env.SECRET || '${'k'.repeat(400)}';`;
    const result = redactClipped(line, 200, 'source');
    expect(result.text).not.toContain('kkkk');
    expect(result.text.startsWith('const SECRET = process.env.SECRET ||')).toBe(true);
  });
});

describe('hideLiterals', () => {
  it.each(['double quotes', 'escaped quotes', 'template placeholders', 'joined values', 'letters', 'elements', 'assignment of quotes'])('%s', (name) => {
    const started = performance.now();
    hideLiterals(HOSTILE[name] as string, 'source');
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
  });

  for (const mode of ['output', 'source'] as const) {
    it.each([...Object.keys(HOSTILE_WORDS), 'letters', 'spaces', 'double quotes'])(`words without quotes, ${mode}: %s`, (name) => {
      const text = (HOSTILE_WORDS[name] ?? HOSTILE[name]) as string;
      expect(text.length).toBeGreaterThanOrEqual(N - 200);
      const started = performance.now();
      hideLiterals(text, mode);
      expect(performance.now() - started).toBeLessThan(BOUND_MS);
    });
  }
});

describe('linesInsideComments', () => {
  it.each([
    ['comments', rep('/* a */')],
    ['starts of comments', rep('/*')],
    ['starts of comments on lines of their own', rep('/*\n')],
    ['lines of one comment', rep('a\n', '/*', '*/')],
    ['quotes', rep('"')],
    ['open quotes', rep('\\"', '"')],
    ['slashes', rep('/')],
  ])('%s', (_name, text) => {
    const lines = text.split('\n');
    const started = performance.now();
    linesInsideComments(lines);
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
  });
});
