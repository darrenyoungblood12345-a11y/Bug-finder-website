import { describe, expect, it } from 'vitest';
import type { RepoRef } from '../../src/core/ports.ts';
import { createRealGitHubProvider } from '../../src/github/real.ts';
import { exportIgnoreIn } from '../../src/github/archive-files.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import { API, fakeFetch, json, memoryStore, testConfig } from './helpers.ts';
import { withinMs } from '../lab-checks/time-limit.ts';

/*
 * GitHub leaves files marked `export-ignore` out of the archive a review reads, the .gitattributes
 * file that says so included. So whether the archive had a file is read from the commit itself.
 */

const SHA = '1'.repeat(40);
const REPO: RepoRef = { id: 11, fullName: 'example-org/approved-repo', private: true, defaultBranch: 'main', installationId: 1 };

type Dir = { [name: string]: string | Dir | null };

/** A provider for one commit. A string is a file, an object a directory, null a submodule. */
function commit(root: Dir, options: { broken?: string; truncated?: boolean } = {}) {
  const ids = new Map<string, string | Dir>([[SHA, root]]);
  let next = 0;
  const idOf = (value: string | Dir | null): string => {
    next += 1;
    const id = next.toString(16).padStart(40, 'a');
    if (value !== null) ids.set(id, value);
    return id;
  };
  const { store, clock } = memoryStore();
  const config = testConfig({ mode: 'live' });
  const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'Example' });
  createTokenVault({ config, store, clock }).save(user.id, { accessToken: 'ghu_FAKE', refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null });
  const gh = fakeFetch(({ url }) => {
    const [, kind, id] = /^\/repos\/example-org\/approved-repo\/git\/(trees|blobs)\/([0-9a-f]{40})$/.exec(url.pathname) ?? [];
    const value = id === undefined ? undefined : ids.get(id);
    if (value === undefined || kind === options.broken) return json({ message: 'Not Found' }, 404);
    if (typeof value === 'string') return json({ content: Buffer.from(value).toString('base64'), encoding: 'base64' });
    const tree = Object.entries(value).map(([name, v]) => ({ path: name, mode: '100644', type: v === null ? 'commit' : typeof v === 'string' ? 'blob' : 'tree', sha: idOf(v), ...(typeof v === 'string' ? { size: v.length } : {}) }));
    return json({ sha: id, tree, truncated: options.truncated ?? false });
  });
  const provider = createRealGitHubProvider({ config, store, clock, fetch: gh.fetch });
  return { gh, ask: async (...paths: string[]) => Object.fromEntries(await provider.filesInArchive!(user.id, REPO, SHA, paths)) };
}

describe('whether the archive of a commit had a file', () => {
  it('tells a deleted file from one that is there and one that was left out', async () => {
    const { ask, gh } = commit({ '.gitattributes': '.gitattributes export-ignore\n/tests export-ignore\n', src: { 'a.js': 'x' }, tests: { 'b.js': 'x' }, lib: null });
    expect(await ask('src/a.js', 'src/gone.js', 'gone/c.js', 'tests/b.js', 'lib/d.js', 'src/a.js/e.js')).toEqual({
      'src/a.js': 'in_archive', 'src/gone.js': 'deleted', 'gone/c.js': 'deleted', 'tests/b.js': 'left_out', 'lib/d.js': 'left_out', 'src/a.js/e.js': 'deleted',
    });
    expect(gh.calls.map((c) => c.url.origin)).toEqual(gh.calls.map(() => API));
    expect(gh.calls).toHaveLength(3); // the root, its .gitattributes and src, once each
  });

  it('reads the file of a directory for what is below it, and lets it take a mark back', async () => {
    const { ask } = commit({ '.gitattributes': 'fixtures export-ignore\n', src: { '.gitattributes': 'fixtures -export-ignore\nsecret.js export-ignore\n', fixtures: { 'a.js': 'x' }, 'secret.js': 'x' }, 'secret.js': 'x' });
    expect(await ask('src/fixtures/a.js', 'src/secret.js', 'secret.js')).toEqual({ 'src/fixtures/a.js': 'in_archive', 'src/secret.js': 'left_out', 'secret.js': 'in_archive' });
  });

  it('says unknown when GitHub cannot say', async () => {
    const tree = { '.gitattributes': 'x export-ignore', 'a.js': 'x' };
    expect(await commit(tree, { broken: 'trees' }).ask('a.js')).toEqual({ 'a.js': 'unknown' });
    expect(await commit(tree, { broken: 'blobs' }).ask('a.js')).toEqual({ 'a.js': 'unknown' });
    expect(await commit(tree, { truncated: true }).ask('b.js')).toEqual({ 'b.js': 'unknown' });
  });

  it('does not read a very large .gitattributes: it may leave out anything', async () => {
    expect(await commit({ '.gitattributes': '#'.repeat(30_000), 'a.js': 'x' }).ask('a.js')).toEqual({ 'a.js': 'left_out' });
  });
});

describe('what a line of .gitattributes says about a path', () => {
  it.each([
    ['tests export-ignore', 'src/tests', true],
    ['/tests export-ignore', 'src/tests', null],
    ['tests/ export-ignore', 'tests', true],
    ['src/*.js export-ignore', 'src/a.js', true],
    ['src/*.js export-ignore', 'src/lib/a.js', null],
    ['src/**/a.js export-ignore', 'src/a.js', true],
    ['src/**/a.js export-ignore', 'src/x/y/a.js', true],
    ['**/a.js export-ignore', 'a.js', true],
    ['src/** export-ignore', 'src/x/a.js', true],
    ['src/** export-ignore', 'src', null],
    ['a?.js export-ignore', 'ab.js', true],
    ['a?.js export-ignore', 'a.js', null],
    ['s**r.js export-ignore', 'server.js', true],
    ['s**c export-ignore', 'server.js', null],
    ['* export-ignore\nserver.js -export-ignore', 'server.js', false],
    ['server.js -export-ignore\n* text export-ignore', 'server.js', true],
    ['# tests export-ignore', 'tests', null],
    ['*.js text eol=lf', 'a.js', null],
    // What is not worked out counts as a match, and never as one that takes a mark back.
    ['"a b" export-ignore', 'server.js', true],
    ['[a-c].js export-ignore', 'server.js', true],
    ['[attr]internal export-ignore', 'server.js', true],
    ['* export-ignore\n[a-z]erver.js -export-ignore', 'server.js', true],
  ])('%j about %s', (content, path, marked) => {
    expect(exportIgnoreIn(content)(path)).toBe(marked);
  });

  it('regression: is told in a fraction of a second for a file made to be slow, and in doubt as marked', () => {
    const slow = [`${'*a'.repeat(9_990)} export-ignore`, `${'*?'.repeat(9_990)} export-ignore`, Array.from({ length: 1_000 }, (_, i) => `*${i}*b export-ignore`).join('\n'), '\n'.repeat(20_000), ' '.repeat(20_000), `"${'\\'.repeat(19_000)}`];
    const deep = `${'a/'.repeat(2_000)}a.js`;
    for (const content of slow) {
      const marks = exportIgnoreIn(content.slice(0, 20_000));
      const started = performance.now();
      for (let i = 0; i < 200; i++) marks(i % 2 ? deep : 'server.js');
      expect(performance.now() - started, content.slice(0, 20)).toBeLessThan(withinMs(500));
    }
    expect(exportIgnoreIn(`/${'*b'.repeat(9_990)} export-ignore`)(deep)).toBe(true);
    // Ordinary rules stay exact, however many paths are asked about.
    const ordinary = exportIgnoreIn('*.md export-ignore\ndocs/** export-ignore\ntests export-ignore\n');
    for (let i = 0; i < 2_000; i++) expect(ordinary(`src/file${i}.js`)).toBe(null);
  });
});
