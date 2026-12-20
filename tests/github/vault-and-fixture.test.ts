import { describe, expect, it } from 'vitest';
import { FIXTURE_REPOS, fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { ValidationError } from '../../src/core/errors.ts';
import { createFixtureGitHubProvider, createGitHubProvider, createTokenVault } from '../../src/github/index.ts';
import { memoryStore, testConfig } from './helpers.ts';

describe('token vault', () => {
  function vault() {
    const { store, clock } = memoryStore();
    const user = store.upsertGitHubUser({ githubUserId: 1, login: 'example-dev', displayName: 'Example' });
    return { store, user, vault: createTokenVault({ config: testConfig(), store, clock }) };
  }

  it('round-trips with a fresh IV each time', () => {
    const { vault: v } = vault();
    const a = v.encrypt('ghu_FAKEtoken');
    const b = v.encrypt('ghu_FAKEtoken');
    expect(a).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(v.decrypt(a)).toBe('ghu_FAKEtoken');
    expect(v.decrypt(b)).toBe('ghu_FAKEtoken');
  });

  it('detects tampering and malformed values', () => {
    const { vault: v } = vault();
    const enc = v.encrypt('ghu_FAKEtoken');
    const [ver, iv, tag, data] = enc.split('.') as [string, string, string, string];
    const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    for (const bad of [`${ver}.${iv}.${tag}.${flip(data)}`, `${ver}.${iv}.${flip(tag)}.${data}`, `${ver}.${flip(iv)}.${tag}.${data}`, `v2.${iv}.${tag}.${data}`, 'garbage', '']) {
      expect(() => v.decrypt(bad)).toThrow();
    }
    const { store, clock } = memoryStore();
    const otherKey = createTokenVault({ config: { ...testConfig(), tokenEncryptionKey: Buffer.alloc(32, 9).toString('base64') }, store, clock });
    expect(() => otherKey.decrypt(enc)).toThrow();
  });

  it('saves and loads through the store', () => {
    const { store, user, vault: v } = vault();
    v.save(user.id, { accessToken: 'ghu_FAKEaccess', refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null });
    expect(store.getGitHubToken(user.id)?.accessTokenEnc).not.toContain('ghu_FAKEaccess');
    expect(v.load(user.id)).toEqual({ accessToken: 'ghu_FAKEaccess', refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null });
    v.remove(user.id);
    expect(v.load(user.id)).toBeNull();
  });
});

describe('fixture provider', () => {
  const shop = FIXTURE_REPOS[0]!;
  const shopRef = { id: shop.id, fullName: shop.fullName, private: false, defaultBranch: 'main', installationId: null };
  const [c1, c2, c3] = shop.commits as [(typeof shop.commits)[0], (typeof shop.commits)[0], (typeof shop.commits)[0]];

  it('is chosen in fixture mode', () => {
    const { store } = memoryStore();
    expect(createGitHubProvider({ config: testConfig({ mode: 'fixture' }), store }).mode).toBe('fixture');
    expect(createGitHubProvider({ config: testConfig({ mode: 'live' }), store }).mode).toBe('live');
  });

  it('lists every fixture repo as approved', async () => {
    const gh = createFixtureGitHubProvider();
    expect(gh.installUrl()).toBeNull();
    const repos = await gh.listAuthorizedRepos('usr_any');
    expect(repos.installationCount).toBe(1);
    expect(repos.notApproved).toEqual([]);
    expect(repos.repos.map((r) => r.fullName)).toEqual(['fixture-lab/demo-shop', 'fixture-lab/demo-notes', 'fixture-lab/team-notes']);
    expect(repos.repos.every((r) => r.installationId === null && r.private === false)).toBe(true);
  });

  it('lists commits newest first and looks them up', async () => {
    const gh = createFixtureGitHubProvider();
    const commits = await gh.listCommits('usr_any', shopRef);
    expect(commits.map((c) => c.sha)).toEqual([c3.sha, c2.sha, c1.sha]);
    expect(await gh.listCommits('usr_any', shopRef, { limit: 1 })).toHaveLength(1);
    expect((await gh.getCommit('usr_any', shopRef, c2.sha))?.summary).toBe(c2.summary);
    expect(await gh.getCommit('usr_any', shopRef, 'f'.repeat(40))).toBeNull();
  });

  it('compares by position in the history', async () => {
    const gh = createFixtureGitHubProvider();
    expect(await gh.compareCommits('u', shopRef, c1.sha, c2.sha)).toBe('ahead');
    expect(await gh.compareCommits('u', shopRef, c3.sha, c1.sha)).toBe('behind');
    expect(await gh.compareCommits('u', shopRef, c2.sha, c2.sha)).toBe('identical');
    expect(await gh.compareCommits('u', shopRef, c1.sha, 'f'.repeat(40))).toBe('unknown');
  });

  it('snapshot ids match fixtureSnapshotId', async () => {
    const gh = createFixtureGitHubProvider();
    expect(await gh.prepareSnapshot('u', shopRef, c1.sha)).toEqual({ snapshotId: fixtureSnapshotId(shop.fullName, c1.sha) });
    await expect(gh.prepareSnapshot('u', shopRef, 'f'.repeat(40))).rejects.toThrow(ValidationError);
    await expect(gh.discardSnapshot(fixtureSnapshotId(shop.fullName, c1.sha))).resolves.toBeUndefined();
  });

  it('setAccess revokes and restores access per user', async () => {
    const gh = createFixtureGitHubProvider();
    expect((await gh.checkRepoAccess('usr_a', shop.id))?.fullName).toBe(shop.fullName);
    gh.setAccess('usr_a', shop.id, false);
    expect(await gh.checkRepoAccess('usr_a', shop.id)).toBeNull();
    expect(await gh.checkRepoAccess('usr_b', shop.id)).not.toBeNull();
    gh.setAccess('usr_a', shop.id, true);
    expect(await gh.checkRepoAccess('usr_a', shop.id)).not.toBeNull();
    expect(await gh.checkRepoAccess('usr_a', 123)).toBeNull();
  });
});
