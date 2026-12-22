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
    ['Dockerfile', `ENV DB_PASSWORD ${VALUE}`],
    ['Dockerfile', `  env API_TOKEN ${VALUE}`],
  ])('%s: %s', async (path, line) => {
    const result = await review(path, `${line}\n`, line.trim(), { title: `Uses ${VALUE}`, explanation: `The value ${VALUE} is in the file.`, remediation: `Rotate ${VALUE}.` });
    expect(JSON.stringify(result)).not.toContain('hunter2');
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
      probe: { reachable: true, signIn: { status: 302, cookieCount: 1, withoutHttpOnly: 1, cookies: [cookie] }, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, error: null },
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
