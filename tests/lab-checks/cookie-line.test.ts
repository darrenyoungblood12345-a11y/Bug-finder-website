import { describe, expect, it } from 'vitest';
import { cookieFlagsSourceResult } from '../../src/lab/checks/cookie-flags-source.ts';
import { cookieLineShapes } from '../../src/lab/checks/cookie-line.ts';
import { expectValidResult } from './helpers.ts';

// Regression: the line a cookie source rule cites was redacted by itself and by patterns, so a
// value in a shape no pattern knows, or one whose context stood on another line, was stored.

const VALUE = 'hunter2-zq';

/** The stored text of the observation on the last line of `content` that was flagged. */
async function stored(content: string): Promise<{ text: string; redactions: string[]; all: string }> {
  const result = await cookieFlagsSourceResult([{ path: 'server.js', content }]);
  expectValidResult(result);
  expect(result.outcome).toBe('flagged');
  const evidence = result.observations.at(-1)!.evidence[0]!;
  return { text: evidence.data.text as string, redactions: evidence.redactions, all: JSON.stringify(result) };
}

describe('regression: the cited line keeps the shape of the call and no value', () => {
  it.each([
    ['a comment', `res.cookie('sid', id); // the old password was ${VALUE}`, "res.cookie('sid', id);"],
    ['a comment before the call', `/* ${VALUE} */ res.cookie('sid', id);`, "res.cookie('sid', id);"],
    ['the end of a comment over two lines', `/* old:\n ${VALUE} */ res.cookie('sid', id);`, "res.cookie('sid', id);"],
    ['a comment that never closes', `res.cookie('sid', id); /* ${VALUE}`, "res.cookie('sid', id);"],
    ['a number as the value', "res.cookie('pin', 471199);", "res.cookie('pin', [redacted]);"],
    ['a short number as the value', "res.cookie('pin', 471);", "res.cookie('pin', [redacted]);"],
    ['a number elsewhere', "check(471199); res.cookie('sid', id, { maxAge: 3600 * 1000 });", "check([redacted]); res.cookie('sid', id, { maxAge: 3600 * 1000 });"],
    ['a regular expression', `if (/^${VALUE}$/.test(p)) res.cookie('sid', id);`, "if (/[redacted]/.test(p)) res.cookie('sid', id);"],
    ['an attribute', `res.setHeader('Set-Cookie', 'sid=' + id + '; Path=/${VALUE}; Domain=${VALUE}.example.com');`, "res.setHeader('Set-Cookie', 'sid=' + id + '; Path=[redacted]; Domain=[redacted]');"],
    ['an option', `res.cookie('sid', id, { sameSite: 'lax', path: '/', secret: '${VALUE}' });`, "res.cookie('sid', id, { sameSite: 'lax', path: '/', secret: '[redacted]' });"],
    ['a word with the = of base64 at its end', "res.cookie('sid', 'hunter=');", "res.cookie('sid', '[redacted]');"],
    ['such a word passed to a function', "res.setHeader('Set-Cookie', 'sid=' + sign('hunter=') + '; Path=/');", "res.setHeader('Set-Cookie', 'sid=' + sign('[redacted]') + '; Path=/');"],
    ['a random name', "res.cookie('c2VjcmV0LWtleQ9x', id);", "res.cookie('[redacted]', id);"],
    ['another header', `res.writeHead(200, { 'X-Key': '${VALUE}', 'Set-Cookie': 'sid=' + id });`, "res.writeHead(200, { '[redacted]': '[redacted]', 'Set-Cookie': 'sid=' + id });"],
    ['a quote that does not close', `res.cookie('sid', id); note('${VALUE}`, "res.cookie('sid', id); note('[redacted]"],
  ])('%s', async (_, content, expected) => {
    const evidence = await stored(`${content}\n`);
    expect(evidence.text).toBe(expected);
    expect(evidence.redactions.length).toBeGreaterThan(0);
    expect(evidence.all).not.toMatch(/hunter|4711|471\b/);
  });

  // What such a line is can only be told from the lines above it.
  it.each([
    ['a key over several lines', `const key = \`-----BEGIN PRIVATE KEY-----\n${VALUE}\nMIIBVgIBADANBg\`; res.cookie('sid', id);\n`, "[redacted]`; res.cookie('sid', id);"],
    ['a text continued with a backslash', `const text = 'one \\\n${VALUE}'; res.cookie('sid', id);\n`, "[redacted]'; res.cookie('sid', id);"],
    ['a template opened inside a placeholder', `const a = \`\${x ? \`\n${VALUE}\` : ''}\n${VALUE}\`; res.cookie('sid', id);\n`, "[redacted]`; res.cookie('sid', id);"],
  ])('the end of %s', async (_, content, expected) => {
    const evidence = await stored(content);
    expect(evidence.text).toBe(expected);
    expect(evidence.all).not.toContain('hunter');
    expect(evidence.all).not.toContain('MIIB');
  });

  it('reads templates inside templates', () => {
    const line = "setHeader(`sid`, `v.${id}.hunter2`, `sid=${a ? `hunter2` : 'hunter2'}; Path=/`);";
    expect(cookieLineShapes(line, new Set([1])).get(1)!.text).toBe("setHeader(`[redacted]`, `[redacted]${id}[redacted]`, `sid=${a ? `[redacted]` : '[redacted]'}; Path=/`);");
  });

  it('says what was taken out, by kind', async () => {
    const evidence = await stored(`res.setHeader('Set-Cookie', ['a=${VALUE}; Path=/', 'b=${VALUE}', '${VALUE}']); // ${VALUE}\n`);
    expect(evidence.text).toBe("res.setHeader('Set-Cookie', ['a=[redacted]; Path=/', 'b=[redacted]', '[redacted]']);");
    expect(evidence.redactions).toEqual(['2 cookie values', '1 other value written in the line', 'a comment']);
  });
});

describe('what a reader needs to follow the line stays', () => {
  it.each([
    "res.cookie('connect.sid', signed(id), { sameSite: 'strict', secure: true, 'maxAge': 86400000, path: '/' });",
    "res.cookie('__Host-session_id', id, { httpOnly: false, expires: new Date(Date.now() + 86400000) });",
    'res.setHeader(\'Set-Cookie\', `${name}=${value}; Path=/; Max-Age=${60 * 60}; SameSite=Lax; Secure`);',
    "res.setHeader('Set-Cookie', 'sid=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0');",
    "return new Response(null, { headers: { 'Set-Cookie': 'sid=' + id + '; Path=/' } });",
    "app.get('/', (req, res) => { const total = a / b / c; res.cookie('sid', id); });",
    "const cookie = [name + '=' + value, 'Path=/', 'SameSite=Lax'].join('; '); res.append('Set-Cookie', cookie);",
    "headers.append('set-cookie', ('sid=' + id));",
  ])('%s', async (line) => {
    expect(await stored(`${line}\n`)).toMatchObject({ text: line, redactions: [] });
  });

  it('reads on correctly after brackets that do not match', () => {
    const shapes = cookieLineShapes(`)]} f(a]; g[b); h({)\nres.cookie('sid', '${VALUE}');\nconst x = '${VALUE}';`, new Set([2, 3]));
    expect(shapes.get(2)!.text).toBe("res.cookie('sid', '[redacted]');");
    expect(shapes.get(3)!.text).toBe("const x = '[redacted]';");
  });

  it.each([
    ['open brackets', '('.repeat(100_000) + ']'.repeat(100_000)],
    ['open placeholders', '`${'.repeat(60_000)],
    ['comments', '/* a\n*/ '.repeat(50_000)],
    ['comments that never close', '/* a\n'.repeat(80_000)],
    ['slashes', '= / '.repeat(50_000)],
    ['words', 'a'.repeat(200_000)],
    ['spaces', ' '.repeat(100_000) + '('.repeat(1000)],
  ])('takes time in proportion to the file: %s', (_, text) => {
    const started = performance.now();
    cookieLineShapes(`${text}\nres.cookie('sid', id);`, new Set([text.split('\n').length + 1]));
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
