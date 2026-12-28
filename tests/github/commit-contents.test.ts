import { describe, expect, it } from 'vitest';
import { createRealGitHubProvider } from '../../src/github/real.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import type { RepoRef } from '../../src/core/ports.ts';
import { fakeFetch, json, memoryStore, testConfig } from './helpers.ts';
import { withinMs } from '../lab-checks/time-limit.ts';

const SHA = 'a'.repeat(40);
const REPO: RepoRef = { id: 1, fullName: 'example-org/approved-repo', private: true, defaultBranch: 'main', installationId: 11 };

interface File {
  path: string;
  text?: string;
  size?: number;
  mode?: string;
  type?: 'tree' | 'commit';
}

/** A commit with these entries, given in full with `recursive` unless GitHub cuts that list to `cutTo` entries. */
function commit(entries: File[], cutTo?: number) {
  const { store, clock } = memoryStore();
  const config = testConfig({ mode: 'live' });
  const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'Example' });
  createTokenVault({ config, store, clock }).save(user.id, { accessToken: 'ghu_FAKE', refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null });
  const idOf = (index: number) => (index + 1).toString(16).padStart(40, 'b');
  const listed = entries.map((e, i) => ({ path: e.path, mode: e.mode ?? '100644', type: e.type ?? 'blob', sha: idOf(i), ...(e.type ? {} : { size: e.size ?? e.text?.length ?? 1 }) }));
  const gh = fakeFetch(({ url }) => {
    const path = url.pathname.replace('/repos/example-org/approved-repo/git/', '');
    if (path === `trees/${SHA}`) {
      if (url.searchParams.get('recursive') !== '1') return json({ tree: listed.filter((e) => !e.path.includes('/')), truncated: false });
      return json({ tree: listed.slice(0, cutTo), truncated: cutTo !== undefined });
    }
    const text = entries[listed.findIndex((e) => path === `blobs/${e.sha}`)]?.text;
    return text === undefined ? json({ message: 'Not Found' }, 404) : json({ content: Buffer.from(text).toString('base64'), encoding: 'base64' });
  });
  const provider = createRealGitHubProvider({ config, store, clock, fetch: gh.fetch });
  return { gh, read: (...names: string[]) => provider.commitContents!(user.id, REPO, SHA, names), look: (...names: string[]) => provider.commitContents!(user.id, REPO, SHA, [], names) };
}

describe('what a commit holds, before a review', () => {
  it('lists the files and reads only those asked for at the root', async () => {
    const { read, gh } = commit([{ path: 'package.json', text: '{"a":1}' }, { path: 'server.js' }, { path: 'src', type: 'tree' }, { path: 'src/package.json', text: 'no' }, { path: 'sub', type: 'commit' }]);
    const contents = await read('package.json', 'bugfinder.json');
    expect(contents.files).toEqual(['package.json', 'server.js', 'src/package.json']);
    expect(contents.complete).toBe(true);
    expect(Object.fromEntries(contents.root)).toEqual({
      'package.json': { regular: true, size: 7, text: '{"a":1}' },
    });
    expect(gh.calls).toHaveLength(2);
  });

  it('looks up others at the root without reading them, whatever they are', async () => {
    const { look, gh } = commit([{ path: 'server.js', text: 'x' }, { path: 'src', type: 'tree' }, { path: 'sub', type: 'commit' }, { path: 'other.js' }]);
    expect(Object.fromEntries((await look('server.js', 'src', 'sub', 'none')).root)).toEqual({ 'server.js': { regular: true, size: 1 }, src: { regular: false, size: 0 }, sub: { regular: false, size: 0 } });
    expect(gh.calls).toHaveLength(1);
  });

  it('regression: a root with thousands of files and a full .gitattributes does not keep the website from anything else', async () => {
    const rules = Array.from({ length: 900 }, (_, i) => `*a*b${i}*c export-ignore`).join('\n').slice(0, 20_000);
    const { read } = commit([{ path: '.gitattributes', text: rules }, { path: 'package.json', text: '{}' }, ...Array.from({ length: 8_000 }, (_, i) => ({ path: `some-file-of-the-root-${i}.js` }))]);
    let last = performance.now();
    let longest = 0;
    const beat = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 1);
    const { files, root } = await read('package.json', 'server.js');
    await new Promise((resolve) => setTimeout(resolve, 5));
    clearInterval(beat);
    expect(files).toHaveLength(8_002);
    expect([...root.keys()]).toEqual(['package.json']);
    expect(longest).toBeLessThan(withinMs(400));
  });

  it('takes a symbolic link for no file, and does not read a very large one', async () => {
    const { read } = commit([{ path: 'server.js', mode: '120000' }, { path: 'package.json', size: 2 * 1024 * 1024 }]);
    const contents = await read('server.js', 'package.json');
    expect(contents.files).toEqual(['package.json']);
    expect(Object.fromEntries(contents.root)).toEqual({ 'server.js': { regular: false, size: 1 }, 'package.json': { regular: true, size: 2 * 1024 * 1024 } });
  });

  it('marks what .gitattributes may keep out of the archive', async () => {
    const { look } = commit([{ path: '.gitattributes', text: 'server.js export-ignore\n' }, { path: 'server.js' }, { path: 'app.js' }]);
    const { root } = await look('server.js', 'app.js');
    expect(root.size).toBe(2);
    expect([...root].filter(([, file]) => file.mayBeLeftOut).map(([name]) => name)).toEqual(['server.js']);
  });

  it('is not sure of any file when .gitattributes is too large to read', async () => {
    const { look, gh } = commit([{ path: '.gitattributes', size: 30_000 }, { path: 'server.js' }]);
    expect((await look('server.js')).root.get('server.js')).toMatchObject({ mayBeLeftOut: true });
    expect(gh.calls).toHaveLength(1);
  });

  it('asks for the root by itself when the whole list was cut short', async () => {
    const { look } = commit([{ path: 'a', type: 'tree' }, { path: 'a/b.txt' }, { path: 'server.js' }], 2);
    const contents = await look('server.js');
    expect(contents.complete).toBe(false);
    expect(contents.root.get('server.js')).toEqual({ regular: true, size: 1 });
  });

  it('throws when GitHub does not know the commit', async () => {
    const { store, clock } = memoryStore();
    const provider = createRealGitHubProvider({ config: testConfig({ mode: 'live' }), store, clock, fetch: fakeFetch(() => json({}, 404)).fetch });
    await expect(provider.commitContents!('usr_x', REPO, SHA, [])).rejects.toThrow();
    await expect(provider.commitContents!('usr_x', REPO, '../../x', [])).rejects.toThrow('Invalid commit id');
  });
});
