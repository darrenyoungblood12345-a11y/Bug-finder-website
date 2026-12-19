import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURE_REPOS_DIR } from '../../fixtures/manifest.ts';
import { CHECK_COOKIE_FLAGS_SOURCE } from '../../src/checks/catalog.ts';
import { cookieFlagsSourceResult, findCookieRuleHits, observationKey } from '../../src/lab/checks/cookie-flags-source.ts';
import { expectValidResult } from './helpers.ts';

function check(files: Array<{ path: string; content: string }>) {
  const result = cookieFlagsSourceResult(files);
  expectValidResult(result);
  expect(result.check).toEqual(CHECK_COOKIE_FLAGS_SOURCE);
  expect(result.kind).toBe('source_review');
  return result;
}

const rules = (content: string, file = 'app.js') => findCookieRuleHits({ path: file, content }).map((hit) => `${hit.line}:${hit.rule}`);

describe('cookie-flags-source on the demo apps', () => {
  const read = (rev: string) => readFileSync(path.join(FIXTURE_REPOS_DIR, 'demo-shop', rev, 'server.js'), 'utf8');

  it('flags the Set-Cookie line in rev-1', () => {
    const content = read('rev-1-missing-httponly');
    const line = content.split('\n').findIndex((l) => l.includes("'Set-Cookie'")) + 1;
    const result = check([{ path: 'server.js', content }, { path: 'README.md', content: 'sid=1; Path=/' }]);
    expect(result.outcome).toBe('flagged');
    expect(result.observations).toHaveLength(1);
    const obs = result.observations[0]!;
    expect(obs.status).toBe('suspected');
    expect(obs.severity).toBe('low');
    expect(obs.location).toEqual({ type: 'source', path: 'server.js', line_start: line, line_end: line });
    expect(obs.key).toMatch(/^server\.js:set-cookie-literal:[0-9a-f]{12}$/);
    expect(obs.observed).toContain('suspicion');
    expect(obs.evidence[0]?.type).toBe('source_excerpt');
    expect(String(obs.evidence[0]?.data.text)).toContain('Set-Cookie');
  });

  it('flags nothing in rev-2', () => {
    const result = check([{ path: 'server.js', content: read('rev-2-httponly-set') }]);
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.observations).toEqual([]);
  });
});

describe('cookie rules', () => {
  it('(a) setHeader with a cookie literal and no HttpOnly', () => {
    expect(rules("res.setHeader('Set-Cookie', 'token=' + t);")).toEqual(['1:set-cookie-literal']);
    expect(rules("res.setHeader('Set-Cookie', `sid=${id}; Path=/; Secure`);")).toEqual(['1:set-cookie-literal']);
    expect(rules('const c = "session=" + id + "; Path=/";')).toEqual(['1:set-cookie-literal']);
    expect(rules("headers['Set-Cookie'] = `a=${v}`;")).toEqual(['1:set-cookie-literal']);
  });

  it('(a) negatives', () => {
    expect(rules("res.setHeader('Set-Cookie', `sid=${id}; Path=/; HttpOnly`);")).toEqual([]);
    expect(rules("res.setHeader('Set-Cookie', [\n  `sid=${id}; Path=/`,\n  'x'\n].map(c => c + '; httponly'));")).toEqual([]);
    expect(rules("const q = 'a=1&b=2';")).toEqual([]);
    expect(rules("// res.setHeader('Set-Cookie', 'sid=1; Path=/');")).toEqual([]);
    expect(rules(" * sid=1; Path=/ example")).toEqual([]);
  });

  it('(b) .cookie() calls without httpOnly: true', () => {
    expect(rules("res.cookie('sid', id);")).toEqual(['1:cookie-call']);
    expect(rules("res.cookie('sid', id, { secure: true, sameSite: 'lax' });")).toEqual(['1:cookie-call']);
    expect(rules("res.cookie('sid', id, {\n  secure: true,\n  maxAge: 1000,\n});")).toEqual(['1:cookie-call']);
  });

  it('(b) negatives', () => {
    expect(rules("res.cookie('sid', id, { httpOnly: true, secure: true });")).toEqual([]);
    expect(rules("res.cookie('sid', id, {\n  secure: true,\n  httpOnly: true,\n});")).toEqual([]);
    expect(rules("res.cookie('sid', id, cookieOptions);")).toEqual([]);
    expect(rules("res.clearCookie('sid');")).toEqual([]);
    expect(rules('const v = req.cookie("sid");')).toEqual([]);
  });

  it('(c) httpOnly: false', () => {
    expect(rules("res.cookie('sid', id, { httpOnly: false });")).toEqual(['1:httponly-false']);
    expect(rules("const opts = {\n  path: '/',\n  httpOnly: false,\n};")).toEqual(['3:httponly-false']);
    expect(rules("// httpOnly: false")).toEqual([]);
  });

  it('ignores files that are not JavaScript or TypeScript and is unsupported with none', () => {
    const result = check([{ path: 'app.py', content: "resp.set_cookie('sid', v)" }, { path: 'README.md', content: 'x' }]);
    expect(result.outcome).toBe('unsupported');
    expect(result.reason).toContain('.js');
  });

  it('covers every listed extension', () => {
    for (const ext of ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'jsx', 'tsx']) {
      const result = check([{ path: `src/a.${ext}`, content: "res.cookie('sid', id);" }]);
      expect(result.outcome).toBe('flagged');
    }
  });

  it('caps observations at 25 and keeps keys unique for identical lines', () => {
    const content = Array.from({ length: 40 }, () => "res.cookie('sid', id);").join('\n');
    const result = check([{ path: 'many.js', content }]);
    expect(result.observations).toHaveLength(25);
    expect(new Set(result.observations.map((o) => o.key)).size).toBe(25);
    expect(result.summary).toContain('at least 25');
    expect(result.summary).toContain('stopped after the first 25');
  });
});

describe('cookie-flags-source cost and limits (regression: quadratic scan)', () => {
  const timed = (files: Array<{ path: string; content: string }>) => {
    const started = performance.now();
    const result = check(files);
    return { result, ms: performance.now() - started };
  };

  it("a 250 KB line of 'x.cookie(' finishes fast and the summary says the line was skipped", () => {
    const { result, ms } = timed([{ path: 'big.js', content: 'x.cookie('.repeat(28444) }]);
    expect(ms).toBeLessThan(500);
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.summary).toContain('longer than 2000 characters');
    expect(result.summary).toContain('1 line(s)');
  });

  it("a 300 KB line of 'a=', literals finishes fast", () => {
    const { result, ms } = timed([{ path: 'big.js', content: "'a=',".repeat(51200) }]);
    expect(ms).toBeLessThan(500);
    expect(result.summary).toContain('skipped');
  });

  it('the same inputs split into short lines stay fast and bounded', () => {
    const calls = Array.from({ length: 30_000 }, () => 'x.cookie(').join('\n');
    const literals = Array.from({ length: 30_000 }, () => "'a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=',").join('\n');
    const escapes = Array.from({ length: 2_000 }, () => "'" + "\\'".repeat(600)).join('\n');
    const { result, ms } = timed([
      { path: 'calls.js', content: calls },
      { path: 'literals.js', content: literals },
      { path: 'escapes.js', content: escapes },
    ]);
    expect(ms).toBeLessThan(1500);
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.summary).toContain('only partly read');
  });

  it('stops after 25 hits across files', () => {
    const files = Array.from({ length: 50 }, (_, i) => ({ path: `f${i}.js`, content: "res.cookie('sid', id);\nres.cookie('a', b);" }));
    const result = check(files);
    expect(result.observations).toHaveLength(25);
    expect(result.summary).toContain('were not read');
  });
});

describe('cookie-flags-source comments (regression)', () => {
  it('a trailing // comment mentioning HttpOnly does not count as the attribute', () => {
    expect(rules("res.setHeader('Set-Cookie', `sid=${id}; Path=/`); // TODO add HttpOnly")).toEqual(['1:set-cookie-literal']);
    expect(rules("res.cookie('sid', id, { secure: true }); // httpOnly: true later")).toEqual(['1:cookie-call']);
  });

  it('calls inside a block comment are not flagged', () => {
    expect(rules("/*\nres.cookie('sid', id);\nres.setHeader('Set-Cookie', 'sid=1; Path=/');\n*/")).toEqual([]);
    expect(rules("/* res.cookie('sid', id); */ const a = 1;")).toEqual([]);
    expect(rules("const url = 'http://example.com/x';\nres.cookie('sid', id);")).toEqual(['2:cookie-call']);
    expect(rules("/* old */ res.cookie('sid', id);")).toEqual(['1:cookie-call']);
  });
});

describe('observationKey', () => {
  it('is stable when unrelated lines move and depends on the normalized line', () => {
    const a = findCookieRuleHits({ path: 'server.js', content: "res.cookie('sid', id);" })[0]!;
    const b = findCookieRuleHits({ path: 'server.js', content: "\n\n// moved\n   res.cookie('sid',   id);" })[0]!;
    expect(observationKey(a.path, a.rule, a.text)).toBe(observationKey(b.path, b.rule, b.text));
  });

  it('stays inside the contract charset and length', () => {
    const long = `${'dir with spaces/'.repeat(20)}café (copy).js`;
    const key = observationKey(long, 'cookie-call', "res.cookie('a', b)");
    expect(key).toMatch(/^[A-Za-z0-9_.:\/-]{1,120}$/);
    expect(key.endsWith(':cookie-call:' + key.slice(-12))).toBe(true);
    expect(observationKey('a b/c$.js', 'httponly-false', 'x')).toMatch(/^a_b\/c_\.js:httponly-false:[0-9a-f]{12}$/);
  });
});
