import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { RepoNotApprovedError } from '../../src/core/errors.ts';
import { openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { approvalInstance, createRealGitHubProvider } from '../../src/github/real.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import { fakeFetch, json, memoryStore, tempDir, testConfig } from './helpers.ts';
import type { Handler } from './helpers.ts';

function repo(id: number, fullName: string) {
  return { id, full_name: fullName, private: true, default_branch: 'main' };
}

function setup(handler: Handler, options: { approveAnyRepo?: boolean } = {}) {
  const { store, clock } = memoryStore();
  const config = testConfig({ mode: 'live', ...(options.approveAnyRepo ? { approveAnyRepo: true, approvedRepos: [], allowedLogins: ['example-dev'] } : {}) });
  const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'Example' });
  createTokenVault({ config, store, clock }).save(user.id, { accessToken: 'ghu_FAKEaccess', refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null });
  const gh = fakeFetch(handler);
  return { store, config, user, gh, provider: createRealGitHubProvider({ config, store, clock, fetch: gh.fetch }) };
}

/** One installation holding the given repositories. */
function oneInstallation(repos: () => unknown[]): Handler {
  return (req) => {
    if (req.url.pathname === '/user/installations') return json({ installations: [{ id: 1 }] });
    if (req.url.pathname === '/user/installations/1/repositories') return json({ repositories: repos() });
    return json({ message: 'Not Found' }, 404);
  };
}

describe('operator approval is bound to the repository id a name was first seen with', () => {
  it('refuses a different repository that later takes an approved name, until the operator forgets the binding', async () => {
    let current = [repo(11, 'example-org/approved-repo')];
    const { provider, store, config, user } = setup(oneInstallation(() => current));
    expect((await provider.checkRepoAccess(user.id, 11))?.id).toBe(11);

    // The original repository is renamed away and a new one is created under the approved name.
    current = [repo(11, 'example-org/renamed-away'), repo(33, 'example-org/Approved-Repo')];
    await expect(provider.checkRepoAccess(user.id, 33)).rejects.toThrow(RepoNotApprovedError);
    const listed = await provider.listAuthorizedRepos(user.id);
    expect(listed.repos).toEqual([]);
    expect(listed.notApproved.map((r) => r.id)).toEqual([11, 33]);

    expect(store.forgetApprovedRepo(approvalInstance(config), 'example-org/approved-repo')).toBe(true);
    expect((await provider.checkRepoAccess(user.id, 33))?.id).toBe(33);
    await expect(provider.checkRepoAccess(user.id, 11)).rejects.toThrow(RepoNotApprovedError);
  });

  it('binds per GitHub instance', () => {
    const { store } = memoryStore();
    expect(store.bindApprovedRepo('https://api.example.com', 'o/n', 1)).toBe(1);
    expect(store.bindApprovedRepo('https://api.example.com', 'o/n', 2)).toBe(1);
    expect(store.bindApprovedRepo('https://ghe.example.com/api/v3', 'o/n', 2)).toBe(2);
  });

  it('keeps the binding when the same instance is spelled another way in the settings', async () => {
    let current = [repo(11, 'example-org/approved-repo')];
    const { store, config, user } = setup(oneInstallation(() => current));
    const spelled = (apiBaseUrl: string) =>
      createRealGitHubProvider({ config: { ...config, github: { ...config.github, apiBaseUrl } }, store, fetch: fakeFetch(oneInstallation(() => current)).fetch });
    expect((await spelled('https://API.example.com').checkRepoAccess(user.id, 11))?.id).toBe(11);

    // Another repository takes the name. No project was made from the first one.
    current = [repo(33, 'example-org/approved-repo')];
    for (const address of ['https://api.example.com', 'https://api.example.com:443', 'HTTPS://Api.Example.com']) {
      await expect(spelled(address).checkRepoAccess(user.id, 33)).rejects.toThrow(RepoNotApprovedError);
    }
  });

  it('honours and forgets a binding stored under another spelling of the instance', () => {
    const { store } = memoryStore();
    // Earlier versions stored the address as it was typed.
    expect(store.bindApprovedRepo('https://API.example.com:443', 'o/n', 1)).toBe(1);
    expect(store.bindApprovedRepo('https://api.example.com', 'o/n', 2)).toBe(1);
    // The path is part of the instance, and its case matters.
    expect(store.bindApprovedRepo('https://api.example.com/api/v3', 'o/n', 3)).toBe(3);
    expect(store.forgetApprovedRepo('https://api.example.com', 'o/n')).toBe(true);
    expect(store.bindApprovedRepo('https://api.example.com', 'o/n', 2)).toBe(2);
    expect(store.bindApprovedRepo('https://API.example.com:443', 'o/n', 1)).toBe(2);
    expect(store.bindApprovedRepo('https://api.example.com/api/v3', 'o/n', 4)).toBe(3);
  });

  it('"*" still approves whatever the app can see, and binds nothing', async () => {
    let current = [repo(11, 'example-org/approved-repo')];
    const { provider, store, config, user } = setup(oneInstallation(() => current), { approveAnyRepo: true });
    expect((await provider.checkRepoAccess(user.id, 11))?.id).toBe(11);
    current = [repo(33, 'example-org/approved-repo')];
    expect((await provider.checkRepoAccess(user.id, 33))?.id).toBe(33);
    expect(store.forgetApprovedRepo(approvalInstance(config), 'example-org/approved-repo')).toBe(false);
  });

  it('the migration upgrades an existing database and keeps its rows', () => {
    const dir = tempDir('bf-mig');
    const file = path.join(dir, 'app.db');
    const db = new Database(file);
    db.exec(MIGRATIONS[0] as string);
    db.pragma('user_version = 1');
    db.prepare(`INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at) VALUES ('usr_old', 5, 'old', 'Old', 0, '2026-01-01T00:00:00.000Z')`).run();
    db.prepare(
      `INSERT INTO github_tokens (user_id, access_token_enc, refresh_token_enc, access_expires_at, refresh_expires_at, updated_at) VALUES ('usr_old', 'v1.a.b.c', NULL, NULL, NULL, '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.close();
    const store = openStore({ path: file });
    expect(store.getUser('usr_old')?.login).toBe('old');
    expect(store.getGitHubToken('usr_old')?.accessTokenEnc).toBe('v1.a.b.c');
    expect(store.deleteGitHubTokenIf('usr_old', 'v1.other')).toBe(false);
    expect(store.bindApprovedRepo('https://api.example.com', 'o/n', 9)).toBe(9);
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('a discovery walk cut short by its bounds', () => {
  /** 21 installations: more than the walk visits. The wanted repository is in the last one. */
  const manyInstallations: Handler = (req) => {
    if (req.url.pathname === '/user/installations') return json({ installations: Array.from({ length: 21 }, (_, i) => ({ id: i + 1 })) });
    if (req.url.pathname === '/user/installations/21/repositories') return json({ repositories: [repo(11, 'example-org/approved-repo')] });
    const id = Number(req.url.pathname.split('/')[3]);
    return json({ repositories: [repo(100 + id, `example-org/r${id}`)] });
  };

  it('answers "could not tell" for a repository it did not reach, never "no access"', async () => {
    const { provider, user } = setup(manyInstallations);
    await expect(provider.checkRepoAccess(user.id, 11)).rejects.toMatchObject({ code: 'github_unavailable' });
    await expect(provider.checkRepoAccess(user.id, 101)).rejects.toThrow(RepoNotApprovedError);
  });

  it('marks the repository list as partial', async () => {
    const { provider, user } = setup(manyInstallations);
    const listed = await provider.listAuthorizedRepos(user.id);
    expect(listed.partial).toBe(true);
    expect(listed.installationCount).toBe(20);
  });

  it('more than 1000 repositories also make the walk partial', async () => {
    const handler: Handler = (req) => {
      if (req.url.pathname === '/user/installations') return json({ installations: [{ id: 1 }] });
      const page = Number(req.url.searchParams.get('page'));
      return json({ repositories: Array.from({ length: 100 }, (_, i) => repo(page * 1000 + i, `example-org/p${page}-${i}`)) });
    };
    const { provider, user } = setup(handler);
    await expect(provider.checkRepoAccess(user.id, 5)).rejects.toMatchObject({ code: 'github_unavailable' });
    expect((await provider.listAuthorizedRepos(user.id)).partial).toBe(true);
  });

  it('a complete walk still answers null for a missing repository', async () => {
    const { provider, user } = setup(oneInstallation(() => [repo(11, 'example-org/approved-repo')]));
    expect(await provider.checkRepoAccess(user.id, 999)).toBeNull();
    expect((await provider.listAuthorizedRepos(user.id)).partial).toBeUndefined();
  });
});
