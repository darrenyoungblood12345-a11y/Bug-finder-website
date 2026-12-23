import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { cookieFlagsSourceResult } from '../../src/lab/checks/cookie-flags-source.ts';
import { inputLoggingResult } from '../../src/lab/checks/input-logging.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { sessionCookieResult } from '../../src/lab/checks/session-cookie.ts';
import { redactText } from '../../src/lab/redact.ts';
import { fakeModel } from '../assistant/helpers.ts';
import { expectValidResult } from './helpers.ts';

// Regression: the excerpts a check stores went through the shared redactor, but common ways to
// write a secret into a repository, or to print one, still got through it unchanged.

const VALUE = 'hunter2-zq';

describe('cookie-flags-source keeps no value of a flagged cookie', () => {
  it.each([
    `res.setHeader('Set-Cookie', 'sid=${VALUE}');`,
    `res.setHeader('Set-Cookie', 'sid=${VALUE}' + '; Path=/');`,
    `res.setHeader('Set-Cookie', 'sid=' + '${VALUE}' + '; Path=/');`,
    `res.setHeader('Set-Cookie', ['sid=1; Path=/', 'b=${VALUE}']);`,
    `res.cookie('sid', 'x' + '${VALUE}');`,
    `res.cookie('sid', wrap('${VALUE}'));`,
    `cookies.set({ name: 'sid', value: '${VALUE}', httpOnly: false });`,
    `cookies.set({ name: 'sid', value: "${VALUE}", httpOnly: false }); // cut off "${'x'.repeat(180)}`,
  ])('%s', async (line) => {
    const result = await cookieFlagsSourceResult([{ path: 'server.js', content: `${line}\n` }]);
    expectValidResult(result);
    expect(result.outcome).toBe('flagged');
    const evidence = result.observations[0]!.evidence[0]!;
    expect(JSON.stringify(result)).not.toContain('hunter2');
    expect(evidence.data).toMatchObject({ path: 'server.js', line: 1 });
    expect(evidence.redactions.length).toBeGreaterThan(0);
  });

  it('keeps the words that say how the cookie is set', async () => {
    const lines = ["res.cookie('sid', id, { sameSite: 'lax', path: '/' });", "res.setHeader('Set-Cookie', `sid=${id}; Path=/; SameSite=Lax`);", "res.setHeader('Set-Cookie', 'sid=' + id + '; Path=/');"];
    const result = await cookieFlagsSourceResult([{ path: 'server.js', content: `${lines.join('\n')}\n` }]);
    expect(result.observations.map((o) => o.evidence[0]!.data.text)).toEqual(lines);
    expect(result.observations.flatMap((o) => o.evidence[0]!.redactions)).toEqual([]);
  });
});

describe('model source review keeps no secret of the file it cites', () => {
  async function review(path: string, content: string, quote: string, prose: Record<string, string> = {}) {
    const model = fakeModel({ reply: () => JSON.stringify({ findings: [{ path, line: 1, category: 'secret', title: 'Hard-coded secret', explanation: 'A secret is in the file.', quote, severity: 'high', ...prose }] }) });
    const result = await createModelSourceReviewer({ model })({ check: CHECK_MODEL_SOURCE_REVIEW, files: [{ path, content }], omitted: [], signal: new AbortController().signal });
    expectValidResult(result);
    expect(result.outcome).toBe('flagged');
    return result;
  }

  it.each([
    ['.env', `DB_PASSWORD=${VALUE}`],
    ['config/app.yml', `  password: ${VALUE}`],
    ['deploy.sh', `export API_TOKEN=${VALUE}`],
    ['app.properties', `db.password=${VALUE}`],
    ['auth.js', `if (password === '${VALUE}') return next();`],
    ['auth.py', `if token != "${VALUE}":`],
    ['client.js', `cookies.set('sid', '${VALUE}');`],
    ['page.js', `document.cookie = 'sid=${VALUE}';`],
    ['client.js', `headers.set('x-api-key', '${VALUE}');`],
    ['client.js', `req.setHeader("Authorization", "${VALUE}");`],
    ['config.php', `define('DB_PASSWORD', '${VALUE}');`],
    ['settings.py', `KEY = os.environ.get("SECRET_KEY", "${VALUE}")`],
    ['auth.js', `if ('${VALUE}' === password) return next();`],
    ['auth.js', `if ("${VALUE}" != req.body.token) return;`],
    ['Auth.java', `if (password.equals("${VALUE}")) {`],
    ['Auth.java', `if ("${VALUE}".equals(user.password)) {`],
    ['settings.xml', `<password>${VALUE}</password>`],
    ['settings.xml', `<password type="plain">${VALUE}</password>`],
    ['page.html', `<token>${VALUE}</token>`],
    ['.env', `SIGNER=${VALUE}`],
    ['config/app.yml', `  - signer: ${VALUE} # do not share`],
    ['Dockerfile', `ENV DB_PASSWORD ${VALUE}`],
    ['Dockerfile', `  env API_TOKEN ${VALUE}`],
  ])('%s: %s', async (path, line) => {
    const result = await review(path, `${line}\n`, line.trim(), { title: `Uses ${VALUE}`, explanation: `The value ${VALUE} is in the file.`, remediation: `Rotate ${VALUE}.` });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  // Names no pattern knows, and arguments that have no name at all.
  it.each([
    [`const signer = '${VALUE}';`, "const signer = '[redacted]';"],
    [`if (req.body.code === '${VALUE}') return admin();`, "if (req.body.code === '[redacted]') return admin();"],
    [`const pool = mysql.createPool('localhost', 'svc', '${VALUE}');`, "const pool = mysql.createPool('localhost', 'svc', '[redacted]');"],
    [`login('admin', "${VALUE}");`, `login('admin', "[redacted]");`],
    [`const hash = crypto.createHmac('sha256', '${VALUE}').digest('hex');`, "const hash = crypto.createHmac('sha256', '[redacted]').digest('hex');"],
    [`jwt.sign(payload, '${VALUE}', { algorithm: 'HS256' });`, "jwt.sign(payload, '[redacted]', { algorithm: 'HS256' });"],
    [`res.setHeader('Set-Cookie', ['sid=${VALUE}; Path=/; Secure', '${VALUE}']);`, "res.setHeader('Set-Cookie', ['sid=[redacted]; Path=/; Secure', '[redacted]']);"],
    [`/* don't */ login('admin', '${VALUE}'); // it's bad`, "/* don't */ login('admin', '[redacted]'); // it's bad"],
    ['connect(`${host}/${VALUE}?${q}`);'.replace('${VALUE}', VALUE), 'connect(`${host}[redacted]${q}`);'],
    [`db.query("SELECT id FROM users WHERE name = '" + name + "' AND code = '${VALUE}'");`, `db.query("SELECT id FROM users WHERE name = '" + name + "[redacted]");`],
  ])('hides the value and keeps the line readable: %s', async (line, expected) => {
    const result = await review('server.js', `${line}\n`, line, { title: `Uses ${VALUE}`, explanation: `The value ${VALUE} is in the call.`, remediation: `Rotate "${VALUE}".` });
    const observation = result.observations[0]!;
    expect(JSON.stringify(result)).not.toContain('hunter2');
    expect(observation.evidence[0]!.data.text).toBe(expected);
    expect(observation.evidence[0]!.redactions).toContain("secret-like values in the model's text about this line");
    expect(observation.observed).toBe('The value [redacted] is in the call.');
  });

  // Regression: only the whole of what was removed was taken out of the model's text, so the
  // password of an address, or a value with a comment or another pair after it, stayed in there.
  it.each([
    ['.env', `DATABASE_URL=postgres://app:${VALUE}@db/shop`],
    ['compose.yml', `    BROKER: amqp://app:${VALUE}@mq:5672`],
    ['server.js', `connect(\`mongodb://app:${VALUE}@\${host}/shop\`);`],
    ['config/app.yml', `  password: ${VALUE}  # rotate me`],
    ['config.json', `  "token": ${VALUE}, "port": 8080,`],
  ])('a value the model repeats without what stands around it: %s: %s', async (path, line) => {
    const result = await review(path, `${line}\n`, line, { title: `Uses ${VALUE}`, explanation: `Anyone who can read the file learns that it is ${VALUE}, and can sign in.` });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it.each([
    ['.env', 'DATABASE_URL=postgres://postgres:postgres@db/shop', 'The postgres user has a default password.'],
    ['README.md', 'Password: must be at least 8 characters', 'Nothing says it must be checked.'],
  ])('leaves a word alone that is not the value: %s: %s', async (path, line, explanation) => {
    expect((await review(path, `${line}\n`, line, { explanation })).observations[0]!.observed).toBe(explanation);
  });

  it('a quote in a regular expression does not uncover the literals after it', async () => {
    const line = `const x = s.replace(/'/g, ""); login('admin', '${VALUE}');`;
    expect(JSON.stringify(await review('server.js', line, line))).not.toContain('hunter2');
  });

  it('a value on another line of the cited call, repeated by the model', async () => {
    const result = await review('server.js', `const pool = createPool(\n  'db.internal',\n  '${VALUE}',\n);\n`, 'const pool = createPool(', { explanation: `The pool is opened with ${VALUE} on the db.internal host.` });
    expect(result.observations[0]!.observed).toBe('The pool is opened with [redacted] on the db.internal host.');
  });

  it.each([
    ['server.js', "app.post('/api/v1/users/:id', requireAuth('admin'), save);"],
    ['server.js', "res.setHeader('Access-Control-Allow-Origin', '*');"],
    ['server.js', "const vm = require('node:vm'); vm.run(req.body['snippet'], req.get('origin'));"],
    ['server.js', "return res.status(401).json({ error: 'Invalid username or password' });"],
    ['server.js', 'db.query(`SELECT * FROM orders WHERE owner = \'${req.query.owner}\'`);'],
    ['server.js', "el.innerHTML = '<b>' + location.hash + '</b>';"],
    ['config.json', '"allowOrigins": "*", "debug": true'],
    ['compose.yml', '    privileged: true'],
    // Regression: what these findings are about was hidden, in the line and in the explanation.
    ['package.json', '    "lodash": "^4.17.4",'],
    ['Gemfile', "ruby '2.7.1'"],
    ['compose.yml', '      - "5432:5432"'],
    ['compose.yml', '    image: postgres:9.6-alpine'],
    ['deploy.yaml', '          image: "registry.example.com/shop:v1.2"'],
    ['ci.yml', '      - uses: some/action@v35'],
    ['main.tf', '  cidr_blocks = ["0.0.0.0/0", "10.0.0.0/8"]'],
    ['main.tf', '  acl           = "public-read"'],
    ['server.js', "tls.createServer({ minVersion: 'TLSv1.1', ciphers: 'RC4-SHA' });"],
    ['server.js', "jwt.sign(payload, key, { expiresIn: '365d' }); app.use(json({ limit: '500mb' }));"],
    ['server.js', "fetch('http://pay.example.com:8080/v1/charge'); connect('db.internal');"],
    ['server.js', "res.sendFile(path.join(__dirname, 'uploads', req.params.name));"],
    ['server.js', "window.addEventListener('message', run); if (process.env.NODE_ENV !== 'production') debug();"],
    ['server.js', "res.writeHead(200, { 'Set-Cookie': `sid=${id}; Path=/; SameSite=Lax` });"],
    ['server.js', "res.setHeader('Set-Cookie', 'sid=' + id + '; Path=/; Max-Age=3600; Secure');"],
    ['users.ts', "@Get('users/:id') find(id: string) { return this.users.find(id); }"],
  ])('keeps names, routes and fixed words: %s: %s', async (path, line) => {
    const result = await review(path, line, line, { explanation: `This is a problem: ${line.trim()}` });
    expect(result.observations[0]!.evidence[0]!.data.text).toBe(line);
    expect(result.observations[0]!.evidence[0]!.redactions).toEqual([]);
    expect(result.observations[0]!.observed).toBe(`This is a problem: ${line.trim()}`);
  });

  it.each([
    ["notify('https://hooks.example.com/services/T02AB3CDE/B04FGH5JK/a1b2c3d4e5f6a7b8');", 'a1b2c3d4e5f6a7b8'],
    ["fetch('https://api.example.com/v1/users?key=abc123xyz');", 'abc123xyz'],
    ["unlock('471199');", '471199'],
    ["login('root', '4.17-hunter2');", '4.17-hunter2'],
    ["login('root', '; Path=aZ3kP9qL2mN8xR4tV7wY1b');", 'aZ3kP9qL2mN8xR4tV7wY1b'],
    ["login('root', 'c2VjcmV0LWtleQ=');", 'c2VjcmV0LWtleQ'],
  ])('hides a value that only starts like an address or a version: %s', async (line, value) => {
    expect(JSON.stringify(await review('server.js', line, line, { explanation: `The value ${value} is in the file.` }))).not.toContain(value);
  });

  it('removes a value of several words whole', () => {
    expect(redactText('<password>one two</password>', 'output').text).toBe('<password>[redacted]</password>');
    expect(redactText('FROM node:22\nENV DB_PASSWORD one two\nENV NODE_ENV production\nENV DB_PASSWORD $FROM_BUILD', 'output').text).toBe(
      'FROM node:22\nENV DB_PASSWORD [redacted]\nENV NODE_ENV production\nENV DB_PASSWORD $FROM_BUILD',
    );
  });

  it('a value on the line after its name', async () => {
    const result = await review('auth.js', `const password =\n  '${VALUE}-long';\n`, `'${VALUE}-long';`);
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  // Regression: such a line has no quotes of its own, so its values were kept.
  it('a value in the middle of a text over several lines', async () => {
    const content = `const seed = \`\n  INSERT INTO users VALUES ('ada', ${VALUE})\n  \${VALUE_OF_ROW} is kept\n\`;\n`;
    const result = await review('seed.js', content, `INSERT INTO users VALUES ('ada', ${VALUE})`, { explanation: `The row holds ${VALUE}.` });
    expect(result.observations[0]!.evidence[0]!.data.text).toBe("  INSERT INTO users VALUES ('ada', [redacted])");
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('keeps the query a text over several lines is cited for', async () => {
    const cited = "  WHERE owner = '${req.query.owner}' AND id = ${req.query.id}";
    const result = await review('list.js', `db.query(\`\n  SELECT * FROM orders\n${cited}\n\`);\n`, cited, { explanation: 'req.query.owner is put into the query.' });
    expect(result.observations[0]!.evidence[0]!.data.text).toBe(cited);
    expect(result.observations[0]!.observed).toBe('req.query.owner is put into the query.');
  });

  it('one line of a private key, cited or repeated alone', async () => {
    const body = 'abcdefghijklmnopqrstuvwxyzabcdef';
    const result = await review('key.js', `const k = \`-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\`;\n`, body, { explanation: `The key holds ${body}.` });
    expect(JSON.stringify(result)).not.toContain(body);
  });

  it.each(['password', 'x-api-key', 'accessToken', 'new password'])('a value that is only a field name (%s) does not blank that word on other lines', async (name) => {
    const cited = `if (!check(req.body["${name}"])) return fail(\`${name} is wrong\`);`;
    const result = await review('auth.js', `${cited}\nconst names = { password: '${name}' };\n`, cited, { explanation: `The ${name} is read from the body.` });
    expect(result.observations[0]!.evidence[0]!.data.text).toBe(cited);
    expect(JSON.stringify(result)).toContain(`The ${name} is read from the body.`);
    // Where it stands as a value it is still removed.
    expect(redactText(`const names = { password: '${name}' };`, 'source').text).not.toContain(`'${name}'`);
  });

  it('still spreads a value that has more in it than field names', async () => {
    const cited = 'login("password-zq81x");';
    const result = await review('auth.js', `${cited}\nconst password = 'password-zq81x';\n`, cited);
    expect(JSON.stringify(result)).not.toContain('zq81x');
  });

  it('a category used as the title', async () => {
    const result = await review('auth.js', `const password = '${VALUE}';\n`, `const password = '${VALUE}';`, { title: '', category: `password ${VALUE}` });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });
});

describe('text the app chose', () => {
  const TOKEN = 'ghp_0123456789abcdefghijABCDEFGHIJ0123';

  it('session-cookie: names and attributes are redacted', () => {
    const cookie = { name: TOKEN, valueLength: 3, attributes: [`Path=/${TOKEN}`], unknownAttributes: 0, httpOnly: false, secure: false, sameSite: TOKEN };
    const result = sessionCookieResult({
      probe: { reachable: true, signIn: { status: 302, cookieCount: 1, withoutHttpOnly: 1, cookies: [cookie] }, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 }, error: null },
      startupTimeoutMs: 1000,
      durationMs: 1,
    });
    expectValidResult(result);
    expect(result.outcome).toBe('fail');
    expect(JSON.stringify(result)).not.toContain('ghp_');
  });

  it('input-logging: an error of the probe is redacted', () => {
    const result = inputLoggingResult({
      manifest: { signIn: { path: '/login', usernameField: 'u', passwordField: 'p' }, inputs: [{ path: '/notes', label: 'Note', fields: ['body'] }] },
      writings: [],
      submissions: [],
      probe: { reachable: true, signIn: null, submissions: [], error: `sign-in request failed: Error: bad header ${TOKEN}` },
      output: '',
      outputComplete: true,
      password: 'synthetic-password',
      startupTimeoutMs: 1000,
      durationMs: 1,
    });
    expectValidResult(result);
    expect(result.reason).toContain('bad header [redacted]');
  });
});

describe('ordinary code is still readable', () => {
  it.each(["if (typeof token === 'string') return;", "fetch('/items?page=1', { mode: 'cors' });", "const type = 'charset=utf-8';", "if (session !== null) next();", 'const token = readToken();', "t('session.title', 'Welcome back');", "if ('string' === typeof token) return;", '<AuthButton>Sign in</AuthButton>', '<Token>{token}</Token>', "headers.set('content-type', 'text/html');", 'if (password.equals(other)) {'])('%s', (line) => {
    expect(redactText(line, 'source')).toMatchObject({ text: line, redactions: [] });
  });
});
