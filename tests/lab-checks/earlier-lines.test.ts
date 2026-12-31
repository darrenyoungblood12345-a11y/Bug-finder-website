import { describe, expect, it } from 'vitest';
import type { EarlierFindingV1 } from '../../src/lab/contract.ts';
import { copiesElsewhere, excerptPattern, fingerprintWith, locateEarlier, locateFindings, normalizeSpace } from '../../src/lab/checks/earlier-lines.ts';
import type { SearchedFile } from '../../src/lab/checks/earlier-lines.ts';

const QUERY = "db.query('SELECT * FROM users WHERE name = ' + req.query.name)";
const print = fingerprintWith('the secret of the lab');
let count = 0;

/** A finding of an earlier version, which has nothing but the excerpt. */
function old(overrides: Partial<EarlierFindingV1> = {}): EarlierFindingV1 {
  return { key: `m:${(count += 1)}`, title: 'SQL injection', severity: 'high', path: 'src/users.js', line: 2, excerpt: QUERY, ...overrides };
}

/** A finding about `line`. */
function known(line: string = QUERY, overrides: Partial<EarlierFindingV1> = {}): EarlierFindingV1 {
  return old({ excerpt: hide(line), line_id: print(line), ...overrides });
}

/** A redactor that knows the values of two kinds of settings, references included, and hides texts with a space in them. */
function hide(line: string): string {
  return line.replace(/(PASSWORD=)(.+)/, '$1[redacted]').replace(/(password[:=] ?["']?)([^"',]+)/, '$1[redacted]').replace(/'[a-z]+ [a-z ]+'/gi, "'[redacted]'");
}

function files(content: Record<string, string>): Map<string, SearchedFile> {
  return new Map(
    Object.entries(content).map(([path, text]) => {
      const lines = text.split('\n').map(normalizeSpace);
      return [path, { content: text, lines: () => lines, linesWith: (token) => lines.flatMap((line, i) => (line.includes(token) ? [i + 1] : [])), excerptOf: (line) => hide(text.split('\n')[line - 1]!) }];
    }),
  );
}

const locate = (findings: EarlierFindingV1[], source: Map<string, SearchedFile>, leftOut: string[] = []) => locateEarlier(findings, source, leftOut, print, async () => {});

async function where(finding: EarlierFindingV1, content: Record<string, string>, leftOut: string[] = []) {
  const spot = (await locate([finding], files(content), leftOut)).get(finding.key);
  return spot ? `${spot.path}:${spot.line}` : spot;
}

describe('the fingerprint of a line', () => {
  it('is the same with other spaces around and in the line, and only then', () => {
    expect(print('  if (a  === b) {')).toBe(print('if (a === b) {'));
    expect(print('if (a === c) {')).not.toBe(print('if (a === b) {'));
  });

  it('is another one in every project', () => {
    expect(fingerprintWith('s', 'one')(QUERY)).not.toBe(fingerprintWith('s', 'two')(QUERY));
  });

  it('cannot be made without the secret, and tells which one it was made with', () => {
    const other = fingerprintWith('another secret');
    expect(other(QUERY)).not.toBe(print(QUERY));
    expect(other(QUERY).split('.')[0]).toBe(other('x').split('.')[0]);
    expect(other(QUERY).split('.')[0]).not.toBe(print(QUERY).split('.')[0]);
  });
});

describe('the excerpt of a line as a pattern', () => {
  it.each([
    ['the same line with other spaces', 'if (a  ===  b) return true;', 'if (a === b) return true;', true],
    ['a line that only starts the same', 'return res.send(html);', 'return res.send(html); // escaped', false],
    ['another value where one was removed', "const key = '[redacted]';", "const key = 'rotated-since';", true],
    ['the value read from the environment', "const key = '[redacted]';", 'const key = process.env.KEY;', false],
    ['no value where one was removed', 'DB_PASSWORD=[redacted]', 'DB_PASSWORD=', false],
    ['several removed values', "connect('[redacted]', '[redacted]', 'db')", "connect('root', 'pw', 'db')", true],
    ['removed values with the rest in another order', "a('[redacted]') + b('[redacted]')", "b('x') + a('y')", false],
    ['a removed email address', 'notify([redacted email]);', 'notify(ops@example.com);', true],
    ['the start of a line that was cut', `${'x = 1; '.repeat(40)}...`, `${'x = 1; '.repeat(60)}`, true],
    ['a bracket left behind a value', 'CONNECTION_STRING=[redacted]]@db.example.com/shop', 'CONNECTION_STRING=postgres://app:s3cretPw9@db.example.com/shop', true],
    ['a quote left behind a value', 'read -p "Password: "[redacted]"', 'read -p "Password: " DB_PASS', true],
  ])('%s', (_name, excerpt, line, expected) => {
    expect(excerptPattern(excerpt).valuesIn(normalizeSpace(line)) !== null).toBe(expected);
  });

  it('does not let one stretch of the line stand for two parts of the excerpt', () => {
    expect(excerptPattern('abcabc[redacted]abc').valuesIn('abcabc')).toBeNull();
  });
});

describe('where a flagged line is now', () => {
  it('is found after lines were added above it, at the place nearest to where it was', async () => {
    expect(await where(known(), { 'src/users.js': ['a', 'b', 'c', `  ${QUERY}`, 'd', 'e', 'f', QUERY].join('\n') })).toBe('src/users.js:4');
  });

  it('is nowhere once anything in the line was changed, also next to a hidden value', async () => {
    expect(await where(known(), { 'src/users.js': "db.query('SELECT * FROM users WHERE name = ?', [req.query.name])" })).toBeNull();
    const cookie = "res.cookie('sid', 'two words');";
    expect(await where(known(cookie), { 'src/users.js': "res.cookie('sid', 'two words', { httpOnly: true });" })).toBeNull();
  });

  it('is not a line that only looks the same once its value is hidden', async () => {
    const [signIn, health] = ["console.log('User signed in', req.body);", "console.log('Health check done', req.body);"];
    expect(hide(signIn)).toBe(hide(health));
    expect(await where(known(signIn), { 'src/users.js': ['a', 'b', health, 'c', 'd', 'e', signIn].join('\n') })).toBe('src/users.js:7');
    expect(await where(known(signIn), { 'src/users.js': `a\n${health}` })).toBeNull();
  });

  it('is found when it is hidden in another way than before, as long as it is the same line', async () => {
    expect(await where(known('// sign in as admin', { excerpt: '// sign in as [redacted]' }), { 'src/users.js': '// sign in as admin' })).toBe('src/users.js:1');
  });

  it('is in another file when it was moved there, whether its own file is gone or not', async () => {
    expect(await where(known(), { 'src/db/users.js': `x\n${QUERY}` })).toBe('src/db/users.js:2');
    expect(await where(known(), { 'src/users.js': 'x', 'src/db/users.js': `x\n${QUERY}` })).toBe('src/db/users.js:2');
    expect(await where(known('eval(q);', { path: 'a.js' }), { 'lib/a.js': 'eval(q);' })).toBe('lib/a.js:1');
  });

  it('is found in another file when nothing of it can be searched for', async () => {
    const line = "'AKIA two words',";
    expect(excerptPattern(hide(line)).token).toBe('');
    expect(await where(known(line, { path: 'config.js' }), { 'src/config.js': `const keys = [\n${line}\n]` })).toBe('src/config.js:2');
  });

  it('is in another file when its own is gone, however many copies there were', async () => {
    const a = known(QUERY, { path: 'a.js', copies: 1 });
    expect(await where(a, { 'src/a.js': QUERY, 'b.js': 'fixed' })).toBe('src/a.js:1');
    expect(await where(a, { 'src/a.js': QUERY, 'b.js': QUERY })).toBe('src/a.js:1');
    const b = known(QUERY, { path: 'b.js', copies: 1 });
    const spots = await locate([b, a], files({ 'y/a.js': QUERY, 'y/b.js': 'fixed' }));
    expect([spots.get(a.key)?.path, spots.get(b.key)]).toEqual(['y/a.js', null]);
  });

  it('is there for every problem that was found in it, also after it was moved', async () => {
    const [one, other] = [known(), known(QUERY, { title: 'No sign-in' })];
    const spots = await locate([one, other], files({ 'lib/users.js': QUERY }));
    expect([spots.get(one.key)?.path, spots.get(other.key)?.path]).toEqual(['lib/users.js', 'lib/users.js']);
  });

  it('is not known for sure when several files have it and none has the name of its own', async () => {
    const at = async (content: Record<string, string>) => {
      const finding = known(QUERY, { path: 'pub/routes.js', copies: 1 });
      return (await locate([finding], files(content))).get(finding.key);
    };
    expect(await at({ 'admin/list.js': QUERY, 'pub/open.js': QUERY })).toMatchObject({ sure: false });
    expect(await at({ 'admin/list.js': QUERY, 'src/routes.js': QUERY })).toMatchObject({ path: 'src/routes.js', sure: true });
    expect(await at({ 'pub/open.js': QUERY })).toMatchObject({ sure: true });
  });

  it('is not one of the copies that other files had before', async () => {
    const source = { 'src/users.js': 'fixed', 'src/admin.js': QUERY };
    expect(copiesElsewhere(files({ ...source, 'src/users.js': QUERY }), 'src/users.js', QUERY, QUERY)).toBe(1);
    expect(await where(known(QUERY, { copies: 1 }), source)).toBeNull();
    expect(await where(known(QUERY, { copies: 1 }), { ...source, 'src/moved.js': QUERY })).not.toBeNull();
  });

  it('is told apart for two files that were moved together', async () => {
    const [a, b] = [known(QUERY, { path: 'src/a.js', copies: 1 }), known(QUERY, { path: 'src/b.js', copies: 1 })];
    const spots = await locate([b, a], files({ 'lib/a.js': QUERY, 'lib/b.js': QUERY }));
    expect([spots.get(a.key)?.path, spots.get(b.key)?.path]).toEqual(['lib/a.js', 'lib/b.js']);
  });

  it('is not known when its file was not read', async () => {
    expect(await where(known(), { 'other.js': 'x' }, ['src/users.js'])).toBeUndefined();
    expect(await where(known(), { 'other.js': 'x' }, ['src'])).toBeUndefined();
    expect(await where(known(), { 'other.js': 'x' }, ['dist/users.js'])).toBeNull();
  });

  it.each([
    ['DB_PASSWORD=second-one', '.env:1'],
    ['DB_PASSWORD=$ecretPassw0rd', '.env:1'],
    ['DB_PASSWORD=${DB_PASSWORD:-hunter2}', '.env:1'],
    ['DB_PASSWORD=${DB_PASSWORD}', null],
    ['DB_PASSWORD=${DB_PASSWORD:?set it}', null],
    ['DB_PASSWORD=$DB_PASSWORD', null],
    ['DB_PASSWORD=$(cat /run/secrets/db)', null],
    ['DB_PASSWORD={{ vault_password }}', null],
    ['DB_PASSWORD=${{ secrets.DB_PASSWORD }}', null],
    ['DB_PASSWORD=!Ref DbPassword', null],
    ['DB_PASSWORD=', null],
  ])('with another secret is still the line, but not with a reference to one: %s', async (now, expected) => {
    expect(await where(known('DB_PASSWORD=first-one', { path: '.env', line: 1, secret: true }), { '.env': now })).toBe(expected);
  });

  it.each([
    ['DB_PASSWORD={{ .Values.password }}', null],
    ['DB_PASSWORD=%DB_PASSWORD%', null],
    ['DB_PASSWORD="$env:DB_PASSWORD"', null],
    ['DB_PASSWORD=op://vault/db/password', null],
    ['DB_PASSWORD=ENC[AES256_GCM,data:x]', null],
    ['DB_PASSWORD=#{DbPassword}#', null],
    ['DB_PASSWORD=!secret db_password', null],
    ['DB_PASSWORD=100%sure', '.env:1'],
  ])('knows the references of other tools: %s', async (now, expected) => {
    expect(await where(known('DB_PASSWORD=first-one', { path: '.env', line: 1, secret: true }), { '.env': now })).toBe(expected);
  });

  it('is still the line when the reference was there all along', async () => {
    const line = 'DB_PASSWORD=${DB_PASSWORD}';
    expect(await where(known(line, { path: '.env', line: 1, secret: true }), { '.env': line })).toBe('.env:1');
  });

  it('is not in an example of a deleted settings file', async () => {
    expect(await where(known('DB_PASSWORD=first-one', { path: '.env', line: 1, secret: true }), { '.env.example': 'DB_PASSWORD=changeme' })).toBeNull();
  });

  it('goes by the excerpt when the fingerprint was made with another secret of the lab', async () => {
    const finding = known(QUERY, { line_id: fingerprintWith('another secret')(QUERY) });
    expect(await where(finding, { 'src/users.js': `x\n${QUERY}` })).toBe('src/users.js:2');
    expect(await where(finding, { 'src/users.js': 'x' })).toBeNull();
  });
});

describe('where the line of a finding of an earlier version is now', () => {
  it('goes by the excerpt', async () => {
    expect(await where(old(), { 'src/users.js': `x\ny\n${QUERY}` })).toBe('src/users.js:3');
    expect(await where(old(), { 'src/users.js': 'x' })).toBeNull();
    expect(await where(old(), { 'lib/users.js': QUERY })).toBe('lib/users.js:1');
  });

  it.each(['DB_PASSWORD=${DB_PASSWORD}', 'DB_PASSWORD=$UPER9SECRET', 'DB_PASSWORD=second-one'])('is still there when it cannot be told whether it changed: %s', async (now) => {
    const finding = old({ path: '.env', line: 1, excerpt: 'DB_PASSWORD=[redacted]' });
    expect((await locate([finding], files({ '.env': now }))).get(finding.key)).toMatchObject({ path: '.env', changed: now !== 'DB_PASSWORD=second-one' });
    expect(await where(finding, { '.env': 'DB_PASSWORD=' })).toBeNull();
  });

  it('is another file when the whole line is known and stands there', async () => {
    expect(await where(old(), { 'src/users.js': 'x', 'src/db.js': QUERY })).toBe('src/db.js:1');
    expect(await where(old({ excerpt: 'eval(q);' }), { 'lib/users.js': 'eval(q);' })).toBe('lib/users.js:1');
  });

  it('goes by the stored form alone when hardly anything of the line is left in it', async () => {
    const entry = old({ path: 'a.js', line: 1, excerpt: "'[redacted]'," });
    expect(await where(entry, { 'a.js': "'eu-west-1'," })).toBeNull();
    expect(await where(entry, { 'a.js': "'two words'," })).toBe('a.js:1');
    expect(await where(entry, { 'b.js': "'two words'," })).toBeNull();
  });
});

describe('where the lines of several findings that read the same are now', () => {
  const flaggedAt = (path: string, copies: number, ...before: string[]): EarlierFindingV1 => {
    const lines = before.map((other) => ({ path: other, line: 1, excerpt: QUERY, line_id: print(QUERY), copies }));
    return known(QUERY, { path, line: 1, copies, ...(lines.length > 0 ? { other_lines: lines } : {}) });
  };
  async function placesOf(findings: EarlierFindingV1[], content: Record<string, string>) {
    const found = await locateFindings(findings, files(content), [], print, async () => {});
    return findings.map(({ key }) => found.get(key)!.spot?.path ?? null);
  }

  it('regression: a place where one was before is not taken from another one that can be there', async () => {
    const [a, b] = [flaggedAt('service/work.js', 1, 'archive/task.js'), flaggedAt('old/task.js', 1)];
    for (const findings of [[a, b], [b, a]]) expect(await placesOf(findings, { 'archive/task.js': QUERY })).toEqual(['archive/task.js', 'archive/task.js']);
    // Also when the files of both are still there without the line.
    expect(await placesOf([a, b], { 'archive/task.js': QUERY, 'service/work.js': 'x', 'old/task.js': 'x' })).toEqual(['archive/task.js', 'archive/task.js']);
  });

  it('is one place for both when only one is left of two that were moved', async () => {
    const [a, b] = [flaggedAt('a/one.js', 1), flaggedAt('b/two.js', 1)];
    for (const findings of [[a, b], [b, a]]) expect(await placesOf(findings, { 'lib/three.js': QUERY })).toEqual(['lib/three.js', 'lib/three.js']);
    expect(await placesOf([a, b], { 'a/one.js': 'x', 'b/two.js': 'x', 'lib/three.js': QUERY })).toEqual(['lib/three.js', 'lib/three.js']);
  });

  it('is not the place where another one was flagged last', async () => {
    const [a, b] = [flaggedAt('service/work.js', 1, 'archive/task.js'), flaggedAt('old/task.js', 1)];
    expect(await placesOf([a, b], { 'service/work.js': QUERY })).toEqual(['service/work.js', null]);
    expect(await placesOf([a, b], { 'old/task.js': QUERY, 'service/work.js': 'x' })).toEqual([null, 'old/task.js']);
  });

  it('is not the place of another one that kept the name of its file', async () => {
    const [a, b] = [flaggedAt('a/one.js', 1), flaggedAt('b/two.js', 1)];
    for (const findings of [[a, b], [b, a]]) expect((await placesOf(findings, { 'lib/one.js': QUERY })).sort()).toEqual(['lib/one.js', null].sort());
  });

  it('is not hidden by a finding that is resolved', async () => {
    const resolved = { ...flaggedAt('lib/users.js', 0), resolved: true as const };
    const open = flaggedAt('src/users.js', 0);
    expect((await placesOf([resolved, open], { 'lib/users.js': QUERY }))[1]).toBe('lib/users.js');
  });
});
