import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURE_REPOS_DIR } from '../../fixtures/manifest.ts';
import { CHECK_COOKIE_FLAGS_SOURCE } from '../../src/checks/catalog.ts';
import { cookieFlagsSourceResult, findCookieRuleHits, observationKey } from '../../src/lab/checks/cookie-flags-source.ts';
import type { CookieFlagsSourceOptions } from '../../src/lab/checks/cookie-flags-source.ts';
import { expectValidResult } from './helpers.ts';
import { withinMs } from './time-limit.ts';

async function check(files: Array<{ path: string; content: string }>, options: CookieFlagsSourceOptions = {}) {
  const result = await cookieFlagsSourceResult(files, options);
  expectValidResult(result);
  expect(result.check).toEqual(CHECK_COOKIE_FLAGS_SOURCE);
  expect(result.kind).toBe('source_review');
  return result;
}

const rules = (content: string, file = 'app.js') => findCookieRuleHits({ path: file, content }).map((hit) => `${hit.line}:${hit.rule}`);

describe('cookie-flags-source on the demo apps', () => {
  const read = (rev: string) => readFileSync(path.join(FIXTURE_REPOS_DIR, 'demo-shop', rev, 'server.js'), 'utf8');

  it('flags the Set-Cookie line in rev-1', async () => {
    const content = read('rev-1-missing-httponly');
    const line = content.split('\n').findIndex((l) => l.includes("'Set-Cookie'")) + 1;
    const result = await check([{ path: 'server.js', content }, { path: 'README.md', content: 'sid=1; Path=/' }]);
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

  it('flags nothing in rev-2', async () => {
    const result = await check([{ path: 'server.js', content: read('rev-2-httponly-set') }]);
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

  it('ignores files that are not JavaScript or TypeScript and is unsupported with none', async () => {
    const result = await check([{ path: 'app.py', content: "resp.set_cookie('sid', v)" }, { path: 'README.md', content: 'x' }]);
    expect(result.outcome).toBe('unsupported');
    expect(result.reason).toContain('.js');
  });

  it('covers every listed extension', async () => {
    for (const ext of ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'jsx', 'tsx']) {
      const result = await check([{ path: `src/a.${ext}`, content: "res.cookie('sid', id);" }]);
      expect(result.outcome).toBe('flagged');
    }
  });

  it('caps observations at 25 and keeps keys unique for identical lines', async () => {
    const content = Array.from({ length: 40 }, () => "res.cookie('sid', id);").join('\n');
    const result = await check([{ path: 'many.js', content }]);
    expect(result.observations).toHaveLength(25);
    expect(new Set(result.observations.map((o) => o.key)).size).toBe(25);
    expect(result.summary).toContain('at least 25');
    expect(result.summary).toContain('stopped after the first 25');
  });
});

describe('cookie-flags-source cost and limits (regression: quadratic scan)', () => {
  const timed = async (files: Array<{ path: string; content: string }>, options: CookieFlagsSourceOptions = {}) => {
    const started = performance.now();
    const result = await check(files, options);
    return { result, ms: performance.now() - started };
  };

  it("a 250 KB line of 'x.cookie(' finishes fast and the summary says the line was skipped", async () => {
    const { result, ms } = await timed([{ path: 'big.js', content: 'x.cookie('.repeat(28444) }]);
    expect(ms).toBeLessThan(withinMs(500));
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.summary).toContain('longer than 2000 characters');
    expect(result.summary).toContain('1 line(s)');
  });

  it("a 300 KB line of 'a=', literals finishes fast", async () => {
    const { result, ms } = await timed([{ path: 'big.js', content: "'a=',".repeat(51200) }]);
    expect(ms).toBeLessThan(withinMs(500));
    expect(result.summary).toContain('skipped');
  });

  it('many short lines of literals and escapes are read in full, fast', async () => {
    const literals = Array.from({ length: 30_000 }, () => "'a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=','a=',").join('\n');
    const escapes = Array.from({ length: 2_000 }, () => "'" + "\\'".repeat(600)).join('\n');
    const { result, ms } = await timed([
      { path: 'literals.js', content: `${literals}\nres.cookie('sid', id);` },
      { path: 'escapes.js', content: escapes },
    ]);
    expect(ms).toBeLessThan(withinMs(1500));
    // Nothing is capped per line or per file any more: the real call after 30,000 busy lines is found.
    expect(result.outcome).toBe('flagged');
    expect(result.observations.map((o) => o.location)).toEqual([{ type: 'source', path: 'literals.js', line_start: 30_001, line_end: 30_001 }]);
  });

  // The input that kept the event loop busy for 26 s: 5,000 small files (20 MB), each full of
  // unclosed calls that all have to be read 2,000 characters ahead.
  const hostile = (opener: string) => {
    const line = opener.repeat(Math.floor(180 / opener.length));
    const content = Array.from({ length: Math.floor(4096 / (line.length + 1)) }, () => line).join('\n');
    return Array.from({ length: 5_000 }, (_, i) => ({ path: `src/f${i}.js`, content }));
  };

  for (const opener of ["'.cookie({'", 'x.cookie((', '.cookie(', "x.cookie('a',"]) {
    it(`5,000 files of ${JSON.stringify(opener)} stop at the work budget and say so, not "nothing flagged"`, async () => {
      const { result, ms } = await timed(hostile(opener));
      expect(ms).toBeLessThan(withinMs(2500));
      expect(result.outcome).toBe('error');
      expect(result.reason).toContain('not fully read');
      expect(result.reason).toMatch(/of 5000 JavaScript\/TypeScript file\(s\)/);
    });
  }

  it('running out of budget after a hit still reports the hit and says the review stopped early', async () => {
    const files = [{ path: 'a.js', content: "res.cookie('sid', id);" }, ...hostile('x.cookie((').slice(0, 200)];
    const result = await check(files, { callScanChars: 50_000 });
    expect(result.outcome).toBe('flagged');
    expect(result.observations).toHaveLength(1);
    expect(result.summary).toContain('at least 1');
    expect(result.summary).toContain('stopped early');
    expect(result.summary).toContain('not fully read');
  });

  it('a large ordinary codebase stays inside the budget', async () => {
    const file = Array.from({ length: 60 }, (_, i) => `app.post('/r${i}', (req, res) => {\n  res.cookie('sid', id, { httpOnly: true, secure: true });\n  res.setHeader('Set-Cookie', \`a=\${v}; Path=/; HttpOnly\`);\n  res.json({ ok: true });\n});`).join('\n');
    const files = Array.from({ length: 2_000 }, (_, i) => ({ path: `routes/r${i}.js`, content: file }));
    const { result, ms } = await timed(files);
    expect(ms).toBeLessThan(withinMs(2500));
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.summary).toContain('Read 2000');
  });

  it('lets other work run and honours an abort while many files are read', async () => {
    const files = hostile('const a = 1; ').map((f) => ({ ...f, content: f.content.repeat(4) }));
    const controller = new AbortController();
    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
      if (ticks === 2) controller.abort(new Error('stop now'));
    }, 1);
    try {
      await expect(cookieFlagsSourceResult(files, { signal: controller.signal })).rejects.toThrow('stop now');
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThanOrEqual(2);
    await expect(cookieFlagsSourceResult(files.slice(0, 1), { signal: controller.signal })).rejects.toThrow('stop now');
  });

  it('stops after 25 hits across files', async () => {
    const files = Array.from({ length: 50 }, (_, i) => ({ path: `f${i}.js`, content: "res.cookie('sid', id);\nres.cookie('a', b);" }));
    const result = await check(files);
    expect(result.observations).toHaveLength(25);
    expect(result.summary).toContain('were not read');
  });
});

describe('cookie-flags-source never hides code silently (regression)', () => {
  it('a regular expression containing slash-star is not a comment', () => {
    expect(rules("const p = url.replace(/\\/*$/, '');\napp.post('/login', (req, res) => {\n  res.cookie('sid', token);\n});")).toEqual(['3:cookie-call']);
    expect(rules("const p = url.replace(/^\\/*/, '');\nres.cookie('sid', token);")).toEqual(['2:cookie-call']);
    expect(rules("const re = /[/*]+/g;\nres.cookie('sid', token);")).toEqual(['2:cookie-call']);
    expect(rules("if (ok) return /a\\/*b/.test(s);\nres.cookie('sid', token);\n/* res.cookie('x', y); */")).toEqual(['2:cookie-call']);
  });

  it('quotes inside a regular expression do not start a string', () => {
    expect(rules("const q = s.split(/'/); res.cookie('sid', token);")).toEqual(['1:cookie-call']);
  });

  it('division is still division, and comments after it are still comments', () => {
    expect(rules("const half = total / 2; /* res.cookie('sid', id); */")).toEqual([]);
    expect(rules("const r = a / b / c; res.cookie('sid', id); // x")).toEqual(['1:cookie-call']);
  });

  it('a comment that never closes does not hide the rest of the file, and the summary says so', async () => {
    const content = "const a = b /c/* d;\nres.cookie('sid', token);\n";
    expect(rules(content)).toEqual(['2:cookie-call']);
    const clean = await check([{ path: 'a.js', content: "const x = 1; /* never closed\nconst y = 2;\n" }]);
    expect(clean.outcome).toBe('nothing_flagged');
    expect(clean.summary).toContain('comment that never closes');
  });

  it('a slash-star inside a template literal that spans lines is not a comment', () => {
    const content = "const cmd = `\n  rm -rf dist/*\n`;\napp.get('/', (req, res) => {\n  res.cookie('sid', token);\n});\n/** docs */";
    expect(rules(content)).toEqual(['5:cookie-call']);
    expect(rules("const html = `\n  <p>Don't // do that</p>\n`; res.cookie('sid', token);")).toEqual(['3:cookie-call']);
  });

  it('a division after ++ or -- is not the start of a regular expression', () => {
    expect(rules("n = i++ / 2; const g = 'src/**/*.js';\nres.cookie('sid', token);\n/* c */")).toEqual(['2:cookie-call']);
  });

  it('a comment that closes on a skipped long line does not hide the lines after it', async () => {
    const content = `/* header\n${'x'.repeat(2100)} */\nres.cookie('sid', token);\n/* c */`;
    expect(rules(content)).toEqual(['3:cookie-call']);
  });

  it('an options object longer than eight lines is still read', () => {
    const props = Array.from({ length: 12 }, (_, i) => `  p${i}: ${i},`).join('\n');
    expect(rules(`res.cookie('sid', token, {\n${props}\n});`)).toEqual(['1:cookie-call']);
    expect(rules(`res.cookie('sid', token, {\n${props}\n  httpOnly: true,\n});`)).toEqual([]);
  });

  describe('regression: when the time of the check is up between two files', () => {
    const flagged = { path: 'src/a.js', content: "res.cookie('sid', id);\n" };
    const rest = ['src/b.js', 'src/c.js'].map((name) => ({ path: name, content: "res.cookie('other', id);\n" }));
    /** Time for the first `files` files. */
    const timeFor = (files: number) => () => (files-- > 0 ? 100 : 0);

    it('keeps what it found and names every file it did not read', async () => {
      const result = await cookieFlagsSourceResult([flagged, ...rest], { leftMs: timeFor(1) });
      expectValidResult(result);
      expect(result.outcome).toBe('flagged');
      expect(result.observations.map((o) => o.location)).toEqual([{ type: 'source', path: 'src/a.js', line_start: 1, line_end: 1 }]);
      expect(result.summary).toContain('at least 1 place(s)');
      expect(result.summary).toContain('the time for this check ran out, and 2 of 3 file(s) were not read');
      expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['src/b.js', 'src/c.js'], indeterminate: false });
    });

    it('has no verdict when it found nothing by then', async () => {
      const clean = { path: 'src/a.js', content: 'const a = 1;\n' };
      const result = await cookieFlagsSourceResult([clean, ...rest], { leftMs: timeFor(1) });
      expectValidResult(result);
      expect(result).toMatchObject({ outcome: 'error', observations: [], summary: 'The time for this check ran out, so it has no verdict.' });
      expect(result.coverage).toBeUndefined();
    });

    it('is not affected when the time runs out after the last file, and still stops with the job', async () => {
      const result = await cookieFlagsSourceResult([flagged, ...rest], { leftMs: timeFor(3) });
      expect(result).toMatchObject({ outcome: 'flagged', coverage: { complete: true } });
      await expect(cookieFlagsSourceResult([flagged], { signal: AbortSignal.abort(new Error('stopped')), leftMs: () => 0 })).rejects.toThrow('stopped');
    });
  });

  it('an already aborted signal rejects', async () => {
    await expect(cookieFlagsSourceResult([], { signal: AbortSignal.abort(new Error('gone')) })).rejects.toThrow('gone');
  });

  it('hostile paths still give a valid result', async () => {
    for (const p of ['a\u0000\u202eb.js', `${'d/'.repeat(2500)}x.js`, '😀/\ud800.js', '../..//x y$.js', 'a\nb\t.js']) {
      const result = await check([{ path: p, content: "res.cookie('sid', id);" }]);
      expect(result.outcome).toBe('flagged');
    }
  });

  it('one file cannot spend the whole shared budget in one stretch', async () => {
    const filler = Array.from({ length: 70 }, (_, i) => ({ path: `pad${i}.js`, content: '\n'.repeat(256 * 1024) }));
    const line = 'x.cookie('.repeat(222);
    const hog = { path: 'hog.js', content: Array.from({ length: 128 }, () => line).join('\n') };
    let longest = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const t = performance.now();
      longest = Math.max(longest, t - last);
      last = t;
    }, 1);
    try {
      const result = await check([...filler, hog]);
      expect(result.outcome).toBe('error');
    } finally {
      clearInterval(timer);
    }
    expect(longest).toBeLessThan(withinMs(250));
  });

  it('a real call after many matches on the same line is found', () => {
    expect(rules(`${"'x'; ".repeat(20)}res.setHeader('Set-Cookie', 'sid=' + id + '; Path=/');`)).toEqual(['1:set-cookie-literal']);
    expect(rules(`${"x.cookie('a', b, {httpOnly: true}); ".repeat(20)}res.cookie('sid', token);`)).toEqual(['1:cookie-call']);
  });

  it('a real call on the last line after 2,000 matches is found', () => {
    expect(rules(`${"'x';\n".repeat(1999)}'x'; res.cookie('sid', token);`)).toEqual(['2000:cookie-call']);
  });

  it('lone carriage returns end lines', () => {
    const content = `${'const a = 1;\r'.repeat(300)}res.cookie('sid', token);\rconst b = 2;`;
    expect(rules(content)).toEqual(['301:cookie-call']);
  });

  it('a cookie value built over several lines is flagged', () => {
    expect(rules("const cookie = 'sid=' + id +\n  '; Path=/' +\n  ';';\nres.setHeader('Set-Cookie', cookie);")).toEqual(['1:set-cookie-literal']);
    expect(rules("const cookie = 'sid=' + id +\n  '; Path=/' +\n  '; HttpOnly';\nres.setHeader('Set-Cookie', cookie);")).toEqual([]);
  });

  it('a generator method is code, not a comment line', () => {
    expect(rules("class A {\n  *run(res) { res.cookie('sid', id); }\n}")).toEqual(['2:cookie-call']);
  });

  it('says when source files were left out of the snapshot', async () => {
    const omitted = [{ path: 'dist/bundle.js', reason: 'larger than 256 KB' }, { path: 'logo.png', reason: 'binary file' }];
    const result = await check([{ path: 'a.js', content: 'const a = 1;' }], { omitted });
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.summary).toContain('1 JavaScript/TypeScript file(s) were left out');
    const none = await check([{ path: 'README.md', content: 'x' }], { omitted });
    expect(none.outcome).toBe('error');
    expect(none.reason).toContain('none was reviewed');
    const over = await check([{ path: 'a.js', content: 'const a = 1;' }], { omitted: [{ path: 'z/last.txt', reason: 'source budget reached (5000 files or 20 MB); this and later files were not read' }] });
    expect(over.summary).toContain('larger than the source budget');
  });

  it('control and text-direction characters in a flagged line are shown as plain text', async () => {
    const result = await check([{ path: 'a.js', content: "res.cookie('sid', id); // \u202e\u0000x" }]);
    const text = String(result.observations[0]?.evidence[0]?.data.text);
    expect(text).not.toMatch(/[\u0000\u202e]/);
    expect(text).toContain("res.cookie('sid', id);");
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
