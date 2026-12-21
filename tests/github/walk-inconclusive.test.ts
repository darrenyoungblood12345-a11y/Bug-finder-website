import { describe, expect, it } from 'vitest';
import { GitHubAccessInconclusiveError } from '../../src/core/errors.ts';
import { createRealGitHubProvider } from '../../src/github/real.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import { fakeFetch, json, memoryStore, testConfig } from './helpers.ts';
import type { Handler } from './helpers.ts';

/** 21 installations: more than the walk visits. The wanted repository is in the last one. */
const manyInstallations: Handler = (req) => {
  if (req.url.pathname === '/user/installations') return json({ installations: Array.from({ length: 21 }, (_, i) => ({ id: i + 1 })) });
  const id = Number(req.url.pathname.split('/')[3]);
  return json({ repositories: [{ id: 100 + id, full_name: `example-org/r${id}`, private: true, default_branch: 'main' }] });
};

describe('a walk cut short by its bounds', () => {
  it('is told apart from an outage: a GitHubAccessInconclusiveError that says why', async () => {
    const { store, clock } = memoryStore();
    const config = testConfig({ mode: 'live' });
    const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'Example' });
    createTokenVault({ config, store, clock }).save(user.id, { accessToken: 'ghu_FAKEaccess', refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null });
    const provider = createRealGitHubProvider({ config, store, clock, fetch: fakeFetch(manyInstallations).fetch });
    const err = await provider.checkRepoAccess(user.id, 121).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubAccessInconclusiveError);
    expect(err).toMatchObject({ code: 'github_unavailable' });
  });
});
