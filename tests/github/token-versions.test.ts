import { describe, expect, it } from 'vitest';
import { GitHubAuthRequiredError } from '../../src/core/errors.ts';
import { createRealGitHubProvider } from '../../src/github/real.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import { WEB, fakeFetch, json, memoryStore, testConfig } from './helpers.ts';
import type { Handler } from './helpers.ts';

const OLD_ACCESS = 'ghu_FAKEoldACCESSforTESTSonly0001';
const SIGNED_IN = 'ghu_FAKEsignedINaccessTOKEN0002';
const NOW = new Date('2026-12-19T12:00:00.000Z').getTime();

function setup(handler: Handler, expiring = false) {
  const { store, clock } = memoryStore();
  const config = testConfig({ mode: 'live' });
  const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'Example' });
  const vault = createTokenVault({ config, store, clock });
  vault.save(user.id, {
    accessToken: OLD_ACCESS,
    refreshToken: expiring ? 'ghr_FAKEoldREFRESH' : null,
    accessExpiresAt: expiring ? new Date(NOW + 10_000).toISOString() : null,
    refreshExpiresAt: null,
  });
  const gh = fakeFetch(handler);
  const provider = createRealGitHubProvider({ config, store, clock, fetch: gh.fetch });
  return { store, user, vault, provider };
}

/** What a new sign-in stores while an older request is still out. */
function signInAgain(vault: ReturnType<typeof createTokenVault>, userId: string) {
  vault.save(userId, { accessToken: SIGNED_IN, refreshToken: 'ghr_FAKEsignedIN', accessExpiresAt: null, refreshExpiresAt: null });
}

describe('stored GitHub tokens are versioned', () => {
  it('a late 401 for an old token does not delete the token a new sign-in saved', async () => {
    let ctx: ReturnType<typeof setup> | null = null;
    ctx = setup(() => {
      signInAgain(ctx!.vault, ctx!.user.id);
      return json({ message: 'Bad credentials' }, 401);
    });
    await expect(ctx.provider.listAuthorizedRepos(ctx.user.id)).rejects.toThrow(GitHubAuthRequiredError);
    expect(ctx.vault.load(ctx.user.id)?.accessToken).toBe(SIGNED_IN);
  });

  it('a 401 for the token that is still stored deletes it', async () => {
    const ctx = setup(() => json({ message: 'Bad credentials' }, 401));
    await expect(ctx.provider.listAuthorizedRepos(ctx.user.id)).rejects.toThrow(GitHubAuthRequiredError);
    expect(ctx.store.getGitHubToken(ctx.user.id)).toBeNull();
  });

  it('a refresh that finishes after a new sign-in does not overwrite it', async () => {
    let ctx: ReturnType<typeof setup> | null = null;
    ctx = setup((req) => {
      if (req.url.href === `${WEB}/login/oauth/access_token`) {
        signInAgain(ctx!.vault, ctx!.user.id);
        return json({ access_token: 'ghu_FAKErefreshedACCESS', expires_in: 28800, refresh_token: 'ghr_FAKErefreshed', refresh_token_expires_in: 1000 });
      }
      return json({ installations: [] });
    }, true);
    await ctx.provider.listAuthorizedRepos(ctx.user.id);
    expect(ctx.vault.load(ctx.user.id)?.accessToken).toBe(SIGNED_IN);
  });

  it('a refused refresh that finishes after a new sign-in does not delete it', async () => {
    let ctx: ReturnType<typeof setup> | null = null;
    ctx = setup((req) => {
      if (req.url.origin === WEB) {
        signInAgain(ctx!.vault, ctx!.user.id);
        return json({ error: 'bad_refresh_token' });
      }
      return json({ installations: [] });
    }, true);
    await expect(ctx.provider.listAuthorizedRepos(ctx.user.id)).rejects.toThrow(GitHubAuthRequiredError);
    expect(ctx.vault.load(ctx.user.id)?.accessToken).toBe(SIGNED_IN);
  });

  it('a 401 for the refreshed token deletes exactly that token', async () => {
    let calls = 0;
    const ctx = setup((req) => {
      if (req.url.origin === WEB) return json({ access_token: 'ghu_FAKErefreshedACCESS', expires_in: 28800 });
      calls += 1;
      return json({ message: 'Bad credentials' }, 401);
    }, true);
    await expect(ctx.provider.listAuthorizedRepos(ctx.user.id)).rejects.toThrow(GitHubAuthRequiredError);
    expect(calls).toBe(1);
    expect(ctx.store.getGitHubToken(ctx.user.id)).toBeNull();
  });

  it('a stored value that cannot be decrypted is removed only while it is still the stored one', () => {
    const { store, clock } = memoryStore();
    const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'Example' });
    const vault = createTokenVault({ config: testConfig(), store, clock });
    store.putGitHubToken({ userId: user.id, accessTokenEnc: 'v1.garbage', refreshTokenEnc: null, accessExpiresAt: null, refreshExpiresAt: null, updatedAt: clock.now().toISOString() });
    const loaded = vault.loadVersioned(user.id);
    expect(loaded).toEqual({ version: 'v1.garbage', tokens: null });
    signInAgain(vault, user.id);
    expect(vault.removeIf(user.id, 'v1.garbage')).toBe(false);
    expect(vault.load(user.id)?.accessToken).toBe(SIGNED_IN);
  });
});
