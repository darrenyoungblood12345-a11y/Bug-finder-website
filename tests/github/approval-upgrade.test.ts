import { describe, expect, it } from 'vitest';
import { RepoNotApprovedError } from '../../src/core/errors.ts';
import { approvalInstance, createRealGitHubProvider } from '../../src/github/real.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import { fakeFetch, json, memoryStore, testConfig } from './helpers.ts';
import type { Handler } from './helpers.ts';

function repo(id: number, fullName: string) {
  return { id, full_name: fullName, private: true, default_branch: 'main' };
}

function oneInstallation(repos: unknown[]): Handler {
  return (req) => {
    if (req.url.pathname === '/user/installations') return json({ installations: [{ id: 1 }] });
    if (req.url.pathname === '/user/installations/1/repositories') return json({ repositories: repos });
    return json({ message: 'Not Found' }, 404);
  };
}

/**
 * A database from before approvals were bound: a project made from the approved repository (id 11),
 * whose name has since been taken by another repository (id 33). No binding exists yet.
 */
function upgraded(options: { approveAnyRepo?: boolean; repos?: unknown[] } = {}) {
  const { store, clock } = memoryStore();
  const config = testConfig({ mode: 'live', ...(options.approveAnyRepo ? { approveAnyRepo: true, approvedRepos: [], allowedLogins: ['example-dev'] } : {}) });
  const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'Example' });
  createTokenVault({ config, store, clock }).save(user.id, { accessToken: 'ghu_FAKEaccess', refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null });
  const project = store.createProject({ userId: user.id, mode: 'live', repoId: 11, repoFullName: 'example-org/approved-repo', installationId: 1, defaultBranch: 'main' });
  /** Starts the site, with these repositories to be seen on GitHub. */
  const start = (repos = options.repos ?? [repo(11, 'example-org/renamed-away'), repo(33, 'example-org/approved-repo')]) =>
    createRealGitHubProvider({ config, store, clock, fetch: fakeFetch(oneInstallation(repos)).fetch });
  return {
    store, config, user, project, start,
    get provider() {
      return start();
    },
  };
}

describe('an approved name with no binding yet, after an upgrade', () => {
  it('binds the repository an existing project was made from, not a newcomer that took the name', async () => {
    const { provider, store, config, user } = upgraded();
    // The newcomer is seen first, but the existing project's repository keeps the approval.
    await expect(provider.checkRepoAccess(user.id, 33)).rejects.toThrow(RepoNotApprovedError);
    expect(store.bindApprovedRepo(approvalInstance(config), 'example-org/approved-repo', 33)).toBe(11);
  });

  it('keeps approving the original repository under the approved name', async () => {
    const { store, config, user } = upgraded();
    const gh = fakeFetch(oneInstallation([repo(11, 'example-org/approved-repo'), repo(33, 'example-org/other-name')]));
    const provider = createRealGitHubProvider({ config, store, fetch: gh.fetch });
    // Seen first as 33 under a different name, then 11 under the approved name: 11 is bound.
    await expect(provider.checkRepoAccess(user.id, 33)).rejects.toThrow(RepoNotApprovedError);
    expect((await provider.checkRepoAccess(user.id, 11))?.id).toBe(11);
  });

  it('after the operator forgets the binding, the next repository seen is approved, not the project\'s again', async () => {
    const { provider, store, config, user } = upgraded();
    await expect(provider.checkRepoAccess(user.id, 33)).rejects.toThrow(RepoNotApprovedError);
    expect(store.forgetApprovedRepo(approvalInstance(config), 'example-org/approved-repo')).toBe(true);
    expect((await provider.checkRepoAccess(user.id, 33))?.id).toBe(33);
  });

  it('forgetting before the name was ever seen also approves the next repository seen', async () => {
    const { provider, store, config, user } = upgraded();
    // The start of the site already bound it to the project's repository.
    expect(store.forgetApprovedRepo(approvalInstance(config), 'example-org/approved-repo')).toBe(true);
    expect((await provider.checkRepoAccess(user.id, 33))?.id).toBe(33);
  });

  it('a start does not bind a name again that the operator had forgotten before it', async () => {
    const { store, config, user, start } = upgraded();
    expect(store.forgetApprovedRepo(approvalInstance(config), 'example-org/approved-repo')).toBe(false);
    expect((await start().checkRepoAccess(user.id, 33))?.id).toBe(33);
    await expect(start().checkRepoAccess(user.id, 11)).rejects.toThrow(RepoNotApprovedError);
  });

  it('keeps the approval with the original when its stored name is refreshed before the newcomer is seen', async () => {
    const { store, user, config, project, start } = upgraded({ repos: [repo(11, 'example-org/renamed-away')] });
    const { notApproved } = await start().listAuthorizedRepos(user.id);
    expect(notApproved.map((r) => r.id)).toEqual([11]);
    // As the projects page does with every repository it was told of, approved or not.
    store.updateProjectRepo(project.id, { repoFullName: notApproved[0]!.fullName, defaultBranch: 'main', installationId: 1 });
    const later = start([repo(11, 'example-org/renamed-away'), repo(33, 'example-org/approved-repo')]);
    await expect(later.checkRepoAccess(user.id, 33)).rejects.toThrow(RepoNotApprovedError);
    expect((await later.listAuthorizedRepos(user.id)).repos).toEqual([]);
    expect(store.bindApprovedRepo(approvalInstance(config), 'example-org/approved-repo', 33)).toBe(11);
  });

  it('binds the first repository seen when no project has the name', () => {
    const { store } = memoryStore();
    expect(store.bindApprovedRepo('https://api.example.com', 'o/n', 5)).toBe(5);
  });

  it('"*" still binds nothing', async () => {
    const { provider, store, config, user } = upgraded({ approveAnyRepo: true });
    expect((await provider.checkRepoAccess(user.id, 33))?.id).toBe(33);
    expect((await provider.checkRepoAccess(user.id, 11))?.id).toBe(11);
    expect(store.forgetApprovedRepo(approvalInstance(config), 'example-org/approved-repo')).toBe(false);
  });
});
