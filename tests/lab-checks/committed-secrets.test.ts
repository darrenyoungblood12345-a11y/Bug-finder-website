import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CHECK_COMMITTED_SECRETS } from '../../src/checks/catalog.ts';
import { committedSecretsResult } from '../../src/lab/checks/committed-secrets.ts';
import type { CommittedSecretsOptions } from '../../src/lab/checks/committed-secrets.ts';
import { EXPORT_IGNORE } from '../../src/lab/checks/common.ts';
import { findSecrets } from '../../src/lab/checks/secret-rules.ts';
import { expectValidResult } from './helpers.ts';
import { withinMs } from './time-limit.ts';

/*
 * Every value here is made up. Keys in the format of a service are put together from pieces, so that
 * no file of this repository holds one: a scanner, this check included, would take it for real.
 */
const HEX = '9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const MIX = 'q7Rt2LmX9vKc4WzB8nHd3FsJ6pYg5TuA1eQo0ZiN';
const key = (prefix: string, body: string): string => [prefix, body].join('');
const BASE64 = 'MIIEowIBAAKCAQEA7bq9xKpZQ3vTf8LmN2sWcRdYhG5uJ1oE4iXa6PkBtMzVnCq0';
const pem = (kind: string, body = `${BASE64}\n${BASE64}`): string => `-----BEGIN ${kind}PRIVATE${' '}KEY-----\n${body}\n-----END ${kind}PRIVATE${' '}KEY-----`;
const jwt = (claims: object): string => ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify(claims)).toString('base64url'), MIX].join('.');

async function check(files: Record<string, string>, options: CommittedSecretsOptions = {}) {
  const result = await committedSecretsResult(Object.entries(files).map(([path, content]) => ({ path, content })), options);
  expectValidResult(result);
  expect(result.check).toEqual(CHECK_COMMITTED_SECRETS);
  expect(result.kind).toBe('source_review');
  return result;
}

const found = (path: string, content: string) => findSecrets({ path, content }).map((hit) => ({ rule: hit.rule, value: content.slice(hit.start, hit.end) }));
const rules = (path: string, content: string) => found(path, content).map((hit) => hit.rule);

const TOKENS: Array<[string, string]> = [
  ['aws-access-key', key('AKIA', 'Q3EGRZ7TXNL2WVKB')],
  ['github-token', key('ghp_', MIX.slice(0, 36))],
  ['github-token', key('ghs_', `1234567_${jwt({ iss: 'app' })}`)],
  ['github-token', key('github_pat_', `${MIX}_${MIX}`)],
  ['gitlab-token', key('glpat-', MIX.slice(0, 20))],
  ['slack-token', key('xoxb-', `482913750612-${MIX.slice(0, 24)}`)],
  ['slack-token', key('xapp-', `1-A0B1C2D3E4F-4829137506128-${HEX}`)],
  ['stripe-live-key', key('sk_live_', MIX.slice(0, 24))],
  ['stripe-test-key', key('sk_test_', MIX.slice(0, 24))],
  ['stripe-webhook-secret', key('whsec_', MIX.slice(0, 32))],
  ['anthropic-key', key('sk-ant-', `api03-${MIX}${MIX}`)],
  ['openrouter-key', key('sk-or-v1-', HEX + HEX)],
  ['openai-key', key('sk-proj-', `${MIX}${MIX}`)],
  ['openai-key', key('sk-', `${MIX.slice(0, 20)}T3BlbkFJ${MIX.slice(20)}`)],
  ['google-oauth-secret', key('GOCSPX-', MIX.slice(0, 28))],
  ['google-api-key', key('AIza', MIX.slice(0, 35))],
  ['npm-token', key('npm_', MIX.slice(0, 36))],
  ['pypi-token', key('pypi-AgEI', `cHlwaS5vcmc${MIX}`)],
  ['huggingface-token', key('hf_', MIX.slice(0, 34))],
  ['sendgrid-key', key('SG.', `${MIX.slice(0, 22)}.${MIX}abc`)],
  ['digitalocean-token', key('dop_v1_', HEX + HEX)],
  ['databricks-token', key('dapi', HEX)],
  ['shopify-token', key('shpat_', HEX)],
  ['supabase-key', key('sb_secret_', MIX.slice(0, 31))],
  ['supabase-key', jwt({ iss: 'supabase', role: 'service_role' })],
  ['atlassian-token', key('ATATT3', `${MIX}${MIX}`)],
  ['linear-key', key('lin_api_', MIX)],
  ['telegram-token', key('482913750:AA', MIX.slice(0, 33))],
  ['age-key', key('AGE-SECRET-KEY-1', `${MIX}${MIX}`.toUpperCase().slice(0, 58))],
];

describe('keys in the format of a service', () => {
  it.each(TOKENS)('%s', (rule, token) => {
    for (const [path, content] of [['lib/api.ex', `  call("${token}")`], ['notes', token], ['config.yml', `value: ${token}\n`]] as const) {
      expect(found(path, content), path).toEqual([{ rule, value: token }]);
    }
  });

  it('is one secret when the name says so too', () => {
    expect(found('a.js', `const apiKey = '${TOKENS[7]![1]}';`)).toEqual([{ rule: 'stripe-live-key', value: TOKENS[7]![1] }]);
  });

  it('finds webhook addresses', () => {
    expect(rules('a.py', `URL = "https://hooks.slack.com/services/${key('T0B1C2D3E/B0F1G2H3J/', MIX.slice(0, 24))}"`)).toEqual(['slack-webhook']);
    expect(rules('a.py', `URL = "https://discord.com/api/webhooks/${key('482913750612839475/', MIX + MIX.slice(0, 28))}"`)).toEqual(['discord-webhook']);
  });

  it('leaves alone what was typed in and not given out, and keys that are made to be seen', () => {
    for (const text of [
      key('ghp_', 'x'.repeat(36)),
      key('ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789'),
      key('AKIA', 'IOSFODNN7EXAMPLE'),
      key('sk_live_', '0'.repeat(24)),
      key('pk_live_', MIX.slice(0, 24)),
      key('sb_publishable_', MIX.slice(0, 31)),
      jwt({ iss: 'supabase', role: 'anon' }),
    ]) {
      expect(rules('a.txt', text), text).toEqual([]);
    }
  });

  it('is one step less serious in a test, an example or a document', async () => {
    const token = TOKENS[1]![1];
    const result = await check({ 'src/a.js': `f('${token}')`, 'tests/a.js': `f('${token}')`, 'README.md': token });
    expect(result.observations.map((o) => [o.location.type === 'source' && o.location.path, o.severity])).toEqual([['src/a.js', 'high'], ['tests/a.js', 'medium'], ['README.md', 'medium']]);
    expect(result.observations[0]!.observed).not.toContain('may be made up');
    expect(result.observations[1]!.observed).toContain('may be made up');
  });
});

describe('private keys', () => {
  it.each(['', 'RSA ', 'EC ', 'OPENSSH '])('finds a "%s" key as one value', (kind) => {
    const block = pem(kind);
    expect(found('deploy/key.pem', `# deploy\n${block}\n`)).toEqual([{ rule: 'private-key', value: block }]);
  });

  it('finds one in JSON on a single line, and one put together in code', () => {
    const line = pem('').replaceAll('\n', '\\n');
    expect(found('sa.json', `{"private_key": "${line}\\n", "client_email": "a@b.c"}`)).toEqual([{ rule: 'private-key', value: line }]);
    expect(rules('a.js', pem('').split('\n').map((l) => `'${l}\\n'`).join(' +\n  '))).toEqual(['private-key']);
  });

  it('says when it is locked with a password', async () => {
    const result = await check({ a: pem('ENCRYPTED '), b: pem('RSA ', `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF\n\n${BASE64}`) });
    expect(result.observations.map((o) => [o.severity, o.title])).toEqual(['a', 'b'].map((file) => ['medium', `A private key that is locked with a password in ${file} (suspected from source)`]));
  });

  it('is no key without a body: code that looks for one, a sample, a public key', () => {
    expect(rules('a.js', `if (text.startsWith('-----BEGIN PRIVATE${' '}KEY-----')) return parse(text);`)).toEqual([]);
    expect(rules('a.js', pem('RSA ', '...'))).toEqual([]);
    expect(rules('a.js', pem('RSA ', 'x'.repeat(64)))).toEqual([]);
    expect(rules('a.pem', `-----BEGIN PUBLIC KEY-----\n${BASE64}\n-----END PUBLIC KEY-----`)).toEqual([]);
  });
});

describe('values given to a name that says what they are', () => {
  it.each<[string, string, string]>([
    ['.env', 'DB_PASSWORD=hunter2horse', 'hunter2horse'],
    ['.env.production', 'export SESSION_SECRET=justsomeletters # keep', 'justsomeletters'],
    ['config.yml', 'db:\n  password: Winter2026!\n  user: app', 'Winter2026!'],
    ['compose.yaml', 'environment:\n  - POSTGRES_PASSWORD=Winter2026!\r\n', 'Winter2026!'],
    ['Dockerfile', 'ENV DB_PASSWORD Winter2026!', 'Winter2026!'],
    ['app.properties', 'spring.datasource.password=Winter2026!', 'Winter2026!'],
    ['settings.xml', '<server><password>Winter2026!</password></server>', 'Winter2026!'],
    ['a.js', "const JWT_SECRET = process.env.JWT_SECRET || 'super-secret-key-123';", 'super-secret-key-123'],
    ['a.js', "app.use(session({ secret: 'keyboard cat', resave: false }));", 'keyboard cat'],
    ['a.js', "const token = jwt.sign({ id: user.id }, 'super-secret-key-123', { expiresIn: '1h' });", 'super-secret-key-123'],
    ['a.js', "auth: { user: 'me', pass: 'abcd efgh ijkl mnop' }", 'abcd efgh ijkl mnop'],
    ['a.ts', 'const password: string = "Winter2026!";', 'Winter2026!'],
    ['a.ts', "if (req.body.password === 'Winter2026!') return next();", 'Winter2026!'],
    ['a.ts', `headers.set('x-api-key', '${HEX}');`, HEX],
    ['a.js', `const UPLOAD_KEY = 'up_live_${HEX}';`, `up_live_${HEX}`],
    ['a.py', 'SECRET_KEY = "words-with-dashes"', 'words-with-dashes'],
    ['a.py', 'password = os.environ.get("DB_PASS", "Tr0ub4dor&3")', 'Tr0ub4dor&3'],
    ['a.php', "define('DB_PASSWORD', 'w0rdpr3ss!x');", 'w0rdpr3ss!x'],
    ['a.php', "'password' => 'w0rdpr3ss!x',", 'w0rdpr3ss!x'],
    ['a.go', 'dbPassword := "Winter2026!"', 'Winter2026!'],
    ['A.java', 'private static final String DB_PASSWORD = "Winter2026!";', 'Winter2026!'],
    ['a.rs', `let api_key: &str = "${HEX}";`, HEX],
    ['a.rb', `config.secret_key_base = '${HEX}${HEX}'`, HEX + HEX],
    ['a.cs', 'var cs = "Server=db;Database=x;User Id=sa;Password=Winter2026!;";', 'Winter2026!'],
    ['a.js', "connect('postgres://app:s3cr3tPw9@db.acme.io:5432/app')", 's3cr3tPw9'],
    ['a.js', "connect('postgres://app:p@ssw0rd9@db.acme.io/app')", 'p@ssw0rd9'],
    ['a.js', "connect('mongodb+srv://app:correcthorse@cluster0.acme.net/app')", 'correcthorse'],
    ['a.js', `fetch(url, { headers: { Authorization: 'Bearer ${MIX}' } });`, MIX],
  ])('%s: %s', (path, content, value) => {
    expect(found(path, content).map((hit) => hit.value)).toEqual([value]);
  });

  it.each<[string, string]>([
    // Read from somewhere else.
    ['a.js', 'const secret = process.env.SECRET; const apiKey = config.apiKey; const token = `Bearer ${t}`;'],
    ['a.py', 'password = os.environ["DB_PASSWORD"]\ntoken = os.getenv("API_TOKEN", "")'],
    ['a.yml', 'password: ${DB_PASSWORD}\nsecret: "{{ .Values.secret }}"\ntoken: !Ref Token1\nsecretName: abc-123-def\npasswordRef: *ref1'],
    ['a.sh', 'PASSWORD=$(cat /run/secrets/db)\nTOKEN=$1'],
    ['a.tf', 'password = var.db_password1'],
    // A placeholder, or what everybody has on their own machine.
    ['.env', 'DB_PASSWORD=\nA_SECRET=changeme\nB_SECRET=<your secret>\nC_TOKEN=your-token-goes-here-1\nD_PASSWORD=xxxxxxxx\nE_PASSWORD=postgres'],
    ['.env', 'DATABASE_URL=postgres://postgres:postgres@localhost:5432/app\nREDIS_URL=redis://redis:6379\nX_URL=https://user:password@host/x'],
    // Made to be seen.
    ['.env', `NEXT_PUBLIC_API_KEY=${HEX}\nVITE_SUPABASE_ANON_KEY=${MIX}`],
    // Names, texts and types.
    ['a.ts', "const labels = { password: 'Password', newPassword: 'Enter 2 passwords', token: 'GITHUB_TOKEN', secret: 'auth.secret.label2' };"],
    ['a.ts', "const fields = { passwordField: 'password1', tokenType: 'bearer2', tokenUrl: 'https://a.example/t1' };"],
    ['a.ts', "if (typeof token === 'string' && password !== 'undefined') {}"],
    ['a.ts', 'password: z.string().min(8), secret: string, token: await sign(user1)'],
    ['a.ts', "const cacheKey = 'user-profile-v2'; const primaryKey = 'id1234567';"],
    // The manual that is quoted in a comment.
    ['a.js', "/**\n *     app.use(session({ secret: 'keyboard cat' }));\n */"],
    // Tests, examples and documents are full of such values.
    ['.env.example', 'DB_PASSWORD=Winter2026!'],
    ['README.md', 'DB_PASSWORD=Winter2026!'],
    ['tests/login.test.js', "login({ password: 'Winter2026!' })"],
    ['src/locales/de.json', '{ "password": "Passwort2!" }'],
  ])('leaves alone %s: %s', (path, content) => {
    expect(found(path, content)).toEqual([]);
  });
});

describe('what a result holds', () => {
  const values = {
    '.env': ['DB_PASSWORD=hunter2horse and more7words', 'A_PASSWORD="first1one" B_PASSWORD="second2two"', `API_TOKEN=${TOKENS[1]![1]}`],
    'src/db.js': ["const url = 'postgres://app:p@ssw0rd9@db.acme.io/app';", `const k = "${pem('').replaceAll('\n', '\\n')}";`],
    'conn.cs': ['var cs = "Server=db;User Id=sa;Password=Zomer!2026;Encrypt=true";'],
  };
  const secrets = ['hunter2horse', 'more7words', 'first1one', 'second2two', TOKENS[1]![1], 'ssw0rd9', BASE64, 'Zomer!2026'];

  it('never holds a value, a part of one, or a digest that would confirm a guess', async () => {
    const result = await check(Object.fromEntries(Object.entries(values).map(([path, lines]) => [path, lines.join('\n')])));
    const text = JSON.stringify(result);
    expect(result.observations.length).toBeGreaterThanOrEqual(6);
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
      for (let i = 0; i + 6 <= Math.min(secret.length, 80); i++) expect(text, 'a part of a value').not.toContain(secret.slice(i, i + 6));
      for (const line of [secret, ...Object.values(values).flat()]) expect(text).not.toContain(createHash('sha256').update(line).digest('hex').slice(0, 12));
    }
  });

  it('says where it is, what it looks like, and what to do', async () => {
    const result = await check({ 'src/config.js': "module.exports = {\n  port: 3000,\n  jwtSecret: 'super-secret-key-123',\n};\n" });
    expect(result.outcome).toBe('flagged');
    expect(result.summary).toContain('Found 1 place(s)');
    const [o] = result.observations;
    expect(o).toMatchObject({ status: 'suspected', severity: 'medium', location: { type: 'source', path: 'src/config.js', line_start: 3, line_end: 3 } });
    expect(o!.title).toBe('A secret in config.js: jwtSecret (suspected from source)');
    expect(o!.observed).toContain('Line 3 of src/config.js has what looks like a secret, under the name jwtSecret.');
    expect(o!.observed).toContain('was not tried');
    expect(o!.remediation).toContain('revoke it');
    expect(o!.remediation).toContain('history');
    expect(o!.evidence[0]!.data).toEqual({ path: 'src/config.js', line: 3, text: "jwtSecret: '[redacted]", block: expect.stringMatching(/^[0-9a-f]{16}$/) });
  });

  it('keeps its key when the line moves or the secret is replaced by another one', async () => {
    const keyOf = async (content: string) => (await check({ 'a.js': content })).observations.map((o) => o.key);
    const first = await keyOf("const dbPassword = 'Winter2026!';");
    expect(first[0]).toMatch(/^a\.js:named-password:[0-9a-f]{12}$/);
    expect(await keyOf("\n\n  const dbPassword = 'Summer2027!';")).toEqual(first);
    expect(await keyOf("const mailPassword = 'Winter2026!';")).not.toEqual(first);
    expect(await keyOf("dbPassword = 'Winter2026!';\ndbPassword = 'Summer2027!';")).toEqual([first[0], `${first[0]}-2`]);
  });

  it('reports the most serious first, and at most 50', async () => {
    const weak = Array.from({ length: 60 }, (_, i) => `  password${i}: 'Winter2026!',`).join('\n');
    const result = await check({ 'a.js': weak, 'z.js': `f('${TOKENS[1]![1]}')` });
    expect(result.observations).toHaveLength(50);
    expect(result.observations[0]!.severity).toBe('high');
    expect(result.summary).toContain('Found 61 place(s)');
    expect(result.summary).toContain('Only the 50 most serious are listed.');
    // What is not listed is not known to be gone.
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: [], indeterminate: true });
  });
});

describe('what was read', () => {
  it('says so when nothing was recognized, and that the history was not read', async () => {
    const result = await check({ 'main.zig': 'const x = 1;' });
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.summary).toContain('Read 1 text file(s)');
    expect(result.summary).toContain('not the history');
    expect(result.coverage).toEqual({ complete: true, unreviewed_paths: [], indeterminate: false });
  });

  it('names files that were left out, but not images and lock files', async () => {
    const omitted = [
      { path: 'big.json', reason: 'larger than 256 KB' },
      { path: 'logo.png', reason: 'binary file' },
      { path: 'package-lock.json', reason: 'lock file' },
      { path: 'node_modules', reason: 'node_modules directory skipped' },
    ];
    const result = await check({ 'a.js': 'x' }, { omitted });
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['big.json'], indeterminate: false });
    expect(result.summary).toContain('1 file(s) were left out');
    const hidden = await check({ 'a.js': 'x' }, { omitted: [{ path: '**/*.key', reason: EXPORT_IGNORE }] });
    expect(hidden.coverage?.indeterminate).toBe(true);
    expect(hidden.summary).toContain('.gitattributes');
  });

  it('has no verdict without a file, or when the time ran out before anything was found', async () => {
    expect((await check({})).outcome).toBe('unsupported');
    expect((await check({}, { omitted: [{ path: 'big.json', reason: 'larger than 256 KB' }] })).outcome).toBe('error');
    expect((await check({ 'a.js': 'x' }, { leftMs: () => 0 })).outcome).toBe('error');
  });

  it('keeps what it found when the time ran out, and names what it did not read', async () => {
    let files = 0;
    const result = await check({ 'a.js': "password = 'Winter2026!'", 'b.js': 'x' }, { leftMs: () => (files++ === 0 ? 1 : 0) });
    expect(result.outcome).toBe('flagged');
    expect(result.summary).toContain('at least 1 place(s)');
    expect(result.coverage?.unreviewed_paths).toEqual(['b.js']);
  });

  it('stops when the job is stopped', async () => {
    const stop = new AbortController();
    stop.abort(new Error('stopped'));
    await expect(check({ 'a.js': 'x' }, { signal: stop.signal })).rejects.toThrow('stopped');
  });
});

describe('the time it takes', () => {
  // The largest file the reader hands over, shaped against each kind of pattern.
  const size = 256 * 1024;
  it.each<[string, string]>([
    ['quotes that do not close', 'password="'],
    ['names without a value', 'password = '],
    ['one long name', 'password'],
    ['addresses without an end', 'x://a:'],
    ['defaults without an end', 'token=process.env.A,'],
    ['calls without an end', 'jwt.sign(a, '],
    ['keys without an end', `-----BEGIN PRIVATE${' '}KEY-----`],
    ['prefixes', 'glpat-ghp_SG.eyJ'],
    ['backslashes', 'secret="\\'],
    ['spaces', 'secret           '],
    ['elements', '<password>'],
    ['connection strings', ';password=;host='],
    ['bearer', 'Bearer aA1'],
    ['findings', "password='Winter2026!';"],
  ])('%s', (_name, piece) => {
    for (const path of ['a.js', 'a.yml']) {
      const content = piece.repeat(Math.ceil(size / piece.length)).slice(0, size);
      const started = performance.now();
      findSecrets({ path, content }, 1000);
      expect(performance.now() - started).toBeLessThan(withinMs(1000));
    }
  });
});
