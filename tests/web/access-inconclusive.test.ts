import { afterEach, describe, expect, it } from 'vitest';
import { GitHubAccessInconclusiveError } from '../../src/core/errors.ts';
import type { GitHubProvider } from '../../src/core/ports.ts';
import { createFixtureGitHubProvider } from '../../src/github/index.ts';
import { C1, SHOP, addProject, closeWorlds, makeWorld, reviewForm, signIn, userIdOf } from './helpers.ts';

afterEach(closeWorlds);

/** The fixture provider, whose access check can be switched to a walk cut short by its bounds. */
function cutShortGitHub() {
  const base = createFixtureGitHubProvider();
  const state = { cutShort: false };
  const provider: GitHubProvider = {
    ...base,
    async checkRepoAccess(userId, repoId) {
      if (state.cutShort) throw new GitHubAccessInconclusiveError();
      return base.checkRepoAccess(userId, repoId);
    },
  };
  return { provider, state };
}

const REASON = 'access to this repository could not be confirmed';

describe('a repository beyond the discovery walk is told why, not "try again"', () => {
  it('on the project page, on the recheck and when starting a review, and access is never recorded as revoked', async () => {
    const { provider, state } = cutShortGitHub();
    const world = makeWorld({ github: provider });
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    const form = await reviewForm(alex, projectId, C1);
    state.cutShort = true;

    const page = await alex.get(`/projects/${projectId}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain(REASON);
    expect(page.body).not.toContain('GitHub is unavailable right now');

    const recheck = await alex.post(`/projects/${projectId}/access/refresh`, { _csrf: form._csrf });
    expect(recheck.body).toContain(REASON);
    expect(recheck.body).not.toContain('GitHub could not be reached');

    const review = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    expect(review.body).toContain(REASON);
    expect(review.body).not.toContain('GitHub could not be reached');

    expect(world.services.store.getProject(userId, projectId)!.accessState).not.toBe('revoked');
  });

  it('the API says why too, with the github_unavailable code', async () => {
    const { provider, state } = cutShortGitHub();
    const world = makeWorld({ github: provider });
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const csrf = await alex.csrf();
    state.cutShort = true;
    const res = await alex.request('POST', `/api/v1/projects/${projectId}/reviews`, {
      json: { commitSha: C1, checks: [{ id: 'session-cookie-httponly', version: '1' }], requestToken: 'rt_inconclusive_0001' },
      headers: { 'x-csrf-token': csrf },
    });
    expect(res.status).toBe(502);
    expect(res.json()).toMatchObject({ error: { code: 'github_unavailable' } });
    expect(res.body).toContain(REASON);
  });

  it('is still a github_unavailable error, so every caller that never revokes on it keeps doing so', () => {
    const err = new GitHubAccessInconclusiveError();
    expect(err.code).toBe('github_unavailable');
    expect(err.message).toContain(REASON);
  });
});
