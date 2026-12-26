import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppError, GitHubAuthRequiredError, RepoNotApprovedError, ValidationError } from '../../src/core/errors.ts';
import type { RepoRef } from '../../src/core/ports.ts';
import { createRealGitHubProvider } from '../../src/github/real.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import { API, WEB, fakeFetch, json, memoryStore, tempDir, testConfig } from './helpers.ts';
import type { Handler } from './helpers.ts';

const ACCESS = 'ghu_FAKEaccessTOKENforTESTSonly0001';
const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);

function repo(id: number, fullName: string) {
  return { id, full_name: fullName, private: true, default_branch: 'main', owner: { login: 'ignored' } };
}

const APPROVED: RepoRef = { id: 11, fullName: 'example-org/approved-repo', private: true, defaultBranch: 'main', installationId: 1 };

function setup(handler: Handler, options: { tokens?: Partial<{ accessExpiresAt: string | null; refreshToken: string | null }>; maxSnapshotBytes?: number; approveAnyRepo?: boolean } = {}) {
  const { store, clock } = memoryStore();
  const snapshotDir = path.join(tempDir('bf-gh'), 'snapshots');
  const config = testConfig({ mode: 'live', snapshotDir, maxSnapshotBytes: options.maxSnapshotBytes, ...(options.approveAnyRepo ? { approveAnyRepo: true, approvedRepos: [], allowedLogins: ['example-dev'] } : {}) });
  const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'Example' });
  const vault = createTokenVault({ config, store, clock });
  vault.save(user.id, {
    accessToken: ACCESS,
    refreshToken: options.tokens?.refreshToken ?? null,
    accessExpiresAt: options.tokens?.accessExpiresAt ?? null,
    refreshExpiresAt: null,
  });
  const gh = fakeFetch(handler);
  const provider = createRealGitHubProvider({ config, store, clock, fetch: gh.fetch });
  return { store, clock, config, user, vault, gh, provider, snapshotDir };
}

/** Two installations; the first has 150 repos across two pages, the second one repo. */
const installed: Handler = (req) => {
  const page = Number(req.url.searchParams.get('page') ?? '1');
  if (req.url.pathname === '/user/installations') {
    return json({ total_count: 2, installations: page === 1 ? [{ id: 1, account: {} }, { id: 2 }] : [] });
  }
  if (req.url.pathname === '/user/installations/1/repositories') {
    if (page === 1) return json({ repositories: [repo(11, 'example-org/Approved-Repo'), ...Array.from({ length: 99 }, (_, i) => repo(1000 + i, `example-org/other-${i}`))] });
    return json({ repositories: Array.from({ length: 50 }, (_, i) => repo(2000 + i, `example-org/more-${i}`)) });
  }
  if (req.url.pathname === '/user/installations/2/repositories') return json({ repositories: [repo(22, 'someone/not-approved')] });
  return json({ message: 'Not Found' }, 404);
};

describe('real GitHub provider: repositories and access', () => {
  it('paginates and splits approved from not approved', async () => {
    const { provider, gh, user } = setup(installed);
    const result = await provider.listAuthorizedRepos(user.id);
    expect(result.installationCount).toBe(2);
    expect(result.repos.map((r) => r.id)).toEqual([11]);
    expect(result.repos[0]).toEqual({ id: 11, fullName: 'example-org/Approved-Repo', private: true, defaultBranch: 'main', installationId: 1 });
    expect(result.notApproved).toHaveLength(150);
    expect(result.notApproved.at(-1)?.installationId).toBe(2);
    expect(gh.calls.every((c) => c.url.origin === API && c.headers.get('authorization') === `Bearer ${ACCESS}`)).toBe(true);
    expect(gh.calls.every((c) => c.url.searchParams.get('per_page') === '100')).toBe(true);
    expect(gh.calls.filter((c) => c.url.pathname === '/user/installations/1/repositories')).toHaveLength(2);
  });

  it('with every repository approved, lists and accepts all the app can see, and still nothing else', async () => {
    const { provider, user } = setup(installed, { approveAnyRepo: true });
    const result = await provider.listAuthorizedRepos(user.id);
    expect(result.repos).toHaveLength(151);
    expect(result.notApproved).toEqual([]);
    expect((await provider.checkRepoAccess(user.id, 22))?.fullName).toBe('someone/not-approved');
    expect(await provider.checkRepoAccess(user.id, 999_999)).toBeNull();
  });

  it('reports installationCount 0 when the app is not installed', async () => {
    const { provider, user } = setup(() => json({ total_count: 0, installations: [] }));
    expect(await provider.listAuthorizedRepos(user.id)).toEqual({ installationCount: 0, repos: [], notApproved: [] });
  });

  it('install URL points to the app', () => {
    const { provider } = setup(installed);
    expect(provider.installUrl()).toBe(`${WEB}/apps/example-app/installations/new`);
  });

  it('checkRepoAccess: approved, not approved, not installed, fresh each time', async () => {
    const { provider, gh, user } = setup(installed);
    expect((await provider.checkRepoAccess(user.id, 11))?.fullName).toBe('example-org/Approved-Repo');
    const first = gh.calls.length;
    expect(first).toBeGreaterThan(0);
    expect((await provider.checkRepoAccess(user.id, 11))?.id).toBe(11);
    expect(gh.calls.length).toBe(first * 2);
    await expect(provider.checkRepoAccess(user.id, 22)).rejects.toThrow(RepoNotApprovedError);
    expect(await provider.checkRepoAccess(user.id, 999_999)).toBeNull();
    expect(gh.calls.some((c) => c.url.pathname.startsWith('/repositories/'))).toBe(false);
  });

  it('no stored token means GitHub sign-in is required', async () => {
    const { provider, vault, user, gh } = setup(installed);
    vault.remove(user.id);
    await expect(provider.listAuthorizedRepos(user.id)).rejects.toThrow(GitHubAuthRequiredError);
    expect(gh.calls).toHaveLength(0);
  });

  it('a 401 deletes the stored token', async () => {
    const { provider, store, user } = setup(() => json({ message: 'Bad credentials' }, 401));
    await expect(provider.checkRepoAccess(user.id, 11)).rejects.toThrow(GitHubAuthRequiredError);
    expect(store.getGitHubToken(user.id)).toBeNull();
  });

  it('a 500, a rate limit or a network failure is an outage, not "no access"', async () => {
    for (const handler of [() => json({}, 500), () => json({ message: 'rate limited' }, 403), () => json({}, 429), () => Promise.reject(new TypeError('down'))] as Handler[]) {
      const { provider, store, user } = setup(handler);
      const err = await provider.checkRepoAccess(user.id, 11).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppError);
      expect(err).not.toBeInstanceOf(GitHubAuthRequiredError);
      expect((err as AppError).code).toBe('github_unavailable');
      expect(String((err as Error).message)).not.toContain(ACCESS);
      expect(store.getGitHubToken(user.id)).not.toBeNull();
    }
  });

  it('a malformed installation or repository item is an outage, not "no access"', async () => {
    const variants: Handler[] = [
      (req) => (req.url.pathname === '/user/installations' ? json({ installations: [{ id: 1 }, { bogus: true }] }) : installed(req)),
      (req) => (req.url.pathname === '/user/installations/2/repositories' ? json({ repositories: [repo(22, 'someone/not-approved'), { id: 'bad' }] }) : installed(req)),
      (req) => (req.url.pathname === '/user/installations/2/repositories' ? json({ repositories: [repo(23, 'someone/..')] }) : installed(req)),
      (req) => (req.url.pathname === '/user/installations' ? json({ installations: [{ id: 1 }] }) : json({ repositories: [{ unexpected: 'shape' }] })),
    ];
    for (const handler of variants) {
      const { provider, store, user } = setup(handler);
      for (const call of [() => provider.checkRepoAccess(user.id, 999_999), () => provider.listAuthorizedRepos(user.id)]) {
        const err = await call().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).code).toBe('github_unavailable');
      }
      expect(store.getGitHubToken(user.id)).not.toBeNull();
    }
  });

  it('bounds pagination when GitHub keeps returning full pages of duplicates', async () => {
    const handler: Handler = (req) => {
      if (req.url.pathname === '/user/installations') return json({ installations: Array.from({ length: 100 }, () => ({ id: 1 })) });
      return json({ repositories: Array.from({ length: 100 }, () => repo(11, 'example-org/approved-repo')) });
    };
    const { provider, gh, user } = setup(handler);
    // The walk was cut short by its bounds, so a missing repository is "could not tell", not "no access".
    await expect(provider.checkRepoAccess(user.id, 999_999)).rejects.toMatchObject({ code: 'github_unavailable' });
    expect(gh.calls.filter((c) => c.url.pathname === '/user/installations')).toHaveLength(2);
    expect(gh.calls.filter((c) => c.url.pathname === '/user/installations/1/repositories')).toHaveLength(11);
    const listed = await provider.listAuthorizedRepos(user.id);
    expect(listed).toMatchObject({ installationCount: 1, notApproved: [] });
    expect(listed.repos.map((r) => r.id)).toEqual([11]);
  });

  it('refreshes a token that is about to expire', async () => {
    let refreshBody: Record<string, string> | null = null;
    const handler: Handler = (req) => {
      if (req.url.href === `${WEB}/login/oauth/access_token`) {
        refreshBody = JSON.parse(req.body ?? '{}');
        return json({ access_token: 'ghu_FAKEnewACCESS', expires_in: 28800, refresh_token: 'ghr_FAKEnewREFRESH', refresh_token_expires_in: 1000 });
      }
      return json({ installations: [] });
    };
    const clockStart = new Date('2026-12-19T12:00:00.000Z').getTime();
    const { provider, gh, user, vault } = setup(handler, {
      tokens: { accessExpiresAt: new Date(clockStart + 30_000).toISOString(), refreshToken: 'ghr_FAKEoldREFRESH' },
    });
    await provider.listAuthorizedRepos(user.id);
    expect(refreshBody).toEqual({ client_id: 'Iv1.fakeclientid', client_secret: 'fake-client-secret-value', grant_type: 'refresh_token', refresh_token: 'ghr_FAKEoldREFRESH' });
    expect(gh.calls[1]?.headers.get('authorization')).toBe('Bearer ghu_FAKEnewACCESS');
    expect(vault.load(user.id)).toMatchObject({ accessToken: 'ghu_FAKEnewACCESS', refreshToken: 'ghr_FAKEnewREFRESH' });
  });

  it('does not refresh a token that is still good', async () => {
    const { provider, gh, user } = setup(() => json({ installations: [] }), {
      tokens: { accessExpiresAt: '2026-12-19T13:00:00.000Z', refreshToken: 'ghr_FAKEoldREFRESH' },
    });
    await provider.listAuthorizedRepos(user.id);
    expect(gh.calls.map((c) => c.url.origin)).toEqual([API]);
  });

  it('a refused refresh deletes the token', async () => {
    const { provider, store, user } = setup((req) => (req.url.origin === WEB ? json({ error: 'bad_refresh_token' }) : json({ installations: [] })), {
      tokens: { accessExpiresAt: '2026-12-19T12:00:10.000Z', refreshToken: 'ghr_FAKEoldREFRESH' },
    });
    await expect(provider.listAuthorizedRepos(user.id)).rejects.toThrow(GitHubAuthRequiredError);
    expect(store.getGitHubToken(user.id)).toBeNull();
  });

  it('a rate limit, 404 or other unexpected status from the token endpoint during refresh keeps the token', async () => {
    for (const status of [403, 404, 409, 429, 500, 502]) {
      const { provider, store, user } = setup((req) => (req.url.origin === WEB ? json({ message: 'nope' }, status) : json({ installations: [] })), {
        tokens: { accessExpiresAt: '2026-12-19T12:00:10.000Z', refreshToken: 'ghr_FAKEoldREFRESH' },
      });
      const err = await provider.listAuthorizedRepos(user.id).catch((e: unknown) => e);
      expect(err, `status ${status}`).toBeInstanceOf(AppError);
      expect(err, `status ${status}`).not.toBeInstanceOf(GitHubAuthRequiredError);
      expect((err as AppError).code).toBe('github_unavailable');
      expect(store.getGitHubToken(user.id), `status ${status}`).not.toBeNull();
    }
  });

  it('a 400/401 or a 2xx body without a token from the token endpoint during refresh deletes the token', async () => {
    const answers = [() => json({ error: 'bad_request' }, 400), () => json({ message: 'Bad credentials' }, 401), () => json({ token_type: 'bearer' }), () => json({ access_token: '' })];
    for (const answer of answers) {
      const { provider, store, user } = setup((req) => (req.url.origin === WEB ? answer() : json({ installations: [] })), {
        tokens: { accessExpiresAt: '2026-12-19T12:00:10.000Z', refreshToken: 'ghr_FAKEoldREFRESH' },
      });
      await expect(provider.listAuthorizedRepos(user.id)).rejects.toThrow(GitHubAuthRequiredError);
      expect(store.getGitHubToken(user.id)).toBeNull();
    }
  });
});

describe('real GitHub provider: commits', () => {
  const commit = (sha: string, message: string) => ({
    sha,
    commit: { message, author: { name: 'A'.repeat(150), email: 'dev@example.com' }, committer: { date: '2026-12-18T10:00:00Z' } },
    author: { login: 'x' },
  });

  it('maps the commit list', async () => {
    const { provider, gh, user } = setup(() => json([commit(SHA2, `Fix it\n\nLonger body`), commit(SHA1, 'x'.repeat(300)), { sha: 'nope' }]));
    const commits = await provider.listCommits(user.id, APPROVED, { limit: 500 });
    expect(commits).toEqual([
      { sha: SHA2, summary: 'Fix it', authorName: 'A'.repeat(100), committedAt: '2026-12-18T10:00:00Z' },
      { sha: SHA1, summary: 'x'.repeat(200), authorName: 'A'.repeat(100), committedAt: '2026-12-18T10:00:00Z' },
    ]);
    const url = gh.calls[0]!.url;
    expect(url.pathname).toBe('/repos/example-org/approved-repo/commits');
    expect(url.searchParams.get('sha')).toBe('main');
    expect(url.searchParams.get('per_page')).toBe('100');
    await provider.listCommits(user.id, APPROVED);
    expect(gh.calls[1]!.url.searchParams.get('per_page')).toBe('30');
  });

  it('rejects an invalid repository name before any request', async () => {
    const { provider, gh, user } = setup(() => json([]));
    for (const fullName of ['example-org/../x', 'a/b/c', '../..', 'https://evil.example.com/x']) {
      await expect(provider.listCommits(user.id, { ...APPROVED, fullName })).rejects.toThrow(ValidationError);
    }
    expect(gh.calls).toHaveLength(0);
  });

  it('getCommit validates the sha and maps 404 to null', async () => {
    const { provider, gh, user } = setup((req) => (req.url.pathname.endsWith(SHA1) ? json(commit(SHA1, 'One')) : json({ message: 'No commit' }, 422)));
    expect(await provider.getCommit(user.id, APPROVED, 'main')).toBeNull();
    expect(await provider.getCommit(user.id, APPROVED, 'A'.repeat(40))).toBeNull();
    expect(gh.calls).toHaveLength(0);
    expect((await provider.getCommit(user.id, APPROVED, SHA1))?.summary).toBe('One');
    expect(await provider.getCommit(user.id, APPROVED, SHA2)).toBeNull();
  });

  it('getCommit refuses a response for a different sha', async () => {
    const { provider, user } = setup(() => json(commit(SHA2, 'Other')));
    await expect(provider.getCommit(user.id, APPROVED, SHA1)).rejects.toThrow(AppError);
  });

  it('maps compare statuses', async () => {
    let status: unknown = 'ahead';
    const { provider, gh, user } = setup((req) => (req.url.pathname.includes('/compare/') ? (status === 404 ? json({}, 404) : json({ status, ahead_by: 1 })) : json({}, 404)));
    expect(await provider.compareCommits(user.id, APPROVED, SHA1, SHA1)).toBe('identical');
    expect(gh.calls).toHaveLength(0);
    for (const s of ['ahead', 'behind', 'diverged', 'identical']) {
      status = s;
      expect(await provider.compareCommits(user.id, APPROVED, SHA1, SHA2)).toBe(s);
    }
    expect(gh.calls[0]!.url.pathname).toBe(`/repos/example-org/approved-repo/compare/${SHA1}...${SHA2}`);
    status = 'weird';
    expect(await provider.compareCommits(user.id, APPROVED, SHA1, SHA2)).toBe('unknown');
    status = 404;
    expect(await provider.compareCommits(user.id, APPROVED, SHA1, SHA2)).toBe('unknown');
    expect(await provider.compareCommits(user.id, APPROVED, 'bad', SHA2)).toBe('unknown');
  });

  it('counts the commits since another one, without asking for the changed files', async () => {
    let answer: () => Response = () => json({ status: 'ahead', ahead_by: 3 });
    const { provider, gh, user } = setup(() => answer());
    expect(await provider.commitsSince(user.id, APPROVED, SHA1, SHA1)).toEqual({ relation: 'identical', count: 0 });
    expect(await provider.commitsSince(user.id, APPROVED, 'bad', SHA2)).toEqual({ relation: 'unknown', count: null });
    expect(gh.calls).toHaveLength(0);
    expect(await provider.commitsSince(user.id, APPROVED, SHA1, SHA2)).toEqual({ relation: 'ahead', count: 3 });
    expect(gh.calls[0]!.url.pathname).toBe(`/repos/example-org/approved-repo/compare/${SHA1}...${SHA2}`);
    expect(gh.calls[0]!.url.searchParams.get('page')).toBe('2');
    answer = () => json({}, 404);
    expect(await provider.commitsSince(user.id, APPROVED, SHA1, SHA2)).toEqual({ relation: 'unknown', count: null });
    answer = () => json({ status: 'weird' });
    await expect(provider.commitsSince(user.id, APPROVED, SHA1, SHA2)).rejects.toThrow(AppError);
  });
});

describe('real GitHub provider: snapshots', () => {
  const tarball = Buffer.from('fake tarball bytes '.repeat(100));
  const CODELOAD = 'https://codeload.example.net';

  function redirecting(body: Buffer | (() => Response) = tarball): Handler {
    return (req) => {
      if (req.url.origin === API && req.url.pathname === `/repos/example-org/approved-repo/tarball/${SHA1}`) {
        return new Response(null, { status: 302, headers: { location: `${CODELOAD}/archive/${SHA1}.tar.gz?token=signed` } });
      }
      if (req.url.origin === CODELOAD) return typeof body === 'function' ? body() : new Response(body, { status: 200 });
      return json({}, 404);
    };
  }

  it('follows a redirect without sending the token to the other origin', async () => {
    const { provider, gh, user, snapshotDir } = setup(redirecting());
    const { snapshotId } = await provider.prepareSnapshot(user.id, APPROVED, SHA1);
    const file = path.join(snapshotDir, `${snapshotId}.tar.gz`);
    const written = fs.readFileSync(file);
    expect(snapshotId).toBe(createHash('sha256').update(written).digest('hex'));
    expect(written.subarray(0, tarball.length).equals(tarball)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(snapshotDir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(snapshotDir)).toEqual([`${snapshotId}.tar.gz`]);

    expect(gh.calls).toHaveLength(2);
    expect(gh.calls[0]!.headers.get('authorization')).toBe(`Bearer ${ACCESS}`);
    expect(gh.calls[0]!.redirect).toBe('manual');
    expect(gh.calls[1]!.url.origin).toBe(CODELOAD);
    expect(gh.calls[1]!.headers.get('authorization')).toBeNull();
    expect(gh.calls[1]!.headers.has('authorization')).toBe(false);

    await provider.discardSnapshot(snapshotId);
    expect(fs.existsSync(file)).toBe(false);
    await expect(provider.discardSnapshot(snapshotId)).resolves.toBeUndefined();
    await expect(provider.discardSnapshot('../etc/passwd')).resolves.toBeUndefined();
  });

  it('enforces the size limit and cleans up', async () => {
    const big = Buffer.alloc(4096, 1);
    const streamed = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < 4; i += 1) controller.enqueue(new Uint8Array(big));
            controller.close();
          },
        }),
        { status: 200 },
      );
    const { provider, user, store, snapshotDir } = setup(redirecting(streamed), { maxSnapshotBytes: 10_000 });
    await expect(provider.prepareSnapshot(user.id, APPROVED, SHA1)).rejects.toThrow('The repository snapshot is too large');
    expect(fs.readdirSync(snapshotDir)).toEqual([]);
    expect(store.listSnapshotArchives()).toEqual([]);
  });

  it('refuses a declared size over the limit', async () => {
    const { provider, user } = setup(redirecting(() => new Response(Buffer.alloc(10), { headers: { 'content-length': '999999' } })), { maxSnapshotBytes: 1024 });
    await expect(provider.prepareSnapshot(user.id, APPROVED, SHA1)).rejects.toThrow(ValidationError);
  });

  it('cleans up when the download fails midway', async () => {
    const failing = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(10));
            controller.error(new Error('connection reset'));
          },
        }),
      );
    const { provider, user, snapshotDir } = setup(redirecting(failing));
    const err = await provider.prepareSnapshot(user.id, APPROVED, SHA1).catch((e: unknown) => e);
    expect((err as AppError).code).toBe('github_unavailable');
    expect(fs.readdirSync(snapshotDir)).toEqual([]);
  });

  it('refuses non-https redirects and too many hops', async () => {
    const { provider, user } = setup(() => new Response(null, { status: 302, headers: { location: 'http://codeload.example.net/x' } }));
    await expect(provider.prepareSnapshot(user.id, APPROVED, SHA1)).rejects.toMatchObject({ code: 'github_unavailable' });

    const loop = setup((req) => new Response(null, { status: 302, headers: { location: `${CODELOAD}/hop${req.url.pathname.length}` } }));
    await expect(loop.provider.prepareSnapshot(loop.user.id, APPROVED, SHA1)).rejects.toMatchObject({ code: 'github_unavailable' });
    expect(loop.gh.calls).toHaveLength(4);
  });

  it('never sends the token after a redirect, even when a later hop points back at the API origin', async () => {
    const handler: Handler = (req) => {
      if (req.url.origin === API && req.url.pathname === `/repos/example-org/approved-repo/tarball/${SHA1}`) {
        return new Response(null, { status: 302, headers: { location: `${CODELOAD}/bounce` } });
      }
      if (req.url.origin === CODELOAD) return new Response(null, { status: 302, headers: { location: `${API}/chosen/by/other/host` } });
      if (req.url.origin === API && req.url.pathname === '/chosen/by/other/host') return new Response(tarball, { status: 200 });
      return json({}, 404);
    };
    const { provider, gh, user } = setup(handler);
    await provider.prepareSnapshot(user.id, APPROVED, SHA1);
    expect(gh.calls).toHaveLength(3);
    expect(gh.calls[0]!.headers.get('authorization')).toBe(`Bearer ${ACCESS}`);
    expect(gh.calls[1]!.headers.has('authorization')).toBe(false);
    expect(gh.calls[2]!.url.origin).toBe(API);
    expect(gh.calls[2]!.headers.has('authorization')).toBe(false);
  });

  it('a 401 after a redirect does not delete the stored token', async () => {
    const handler: Handler = (req) =>
      req.url.pathname.includes('/tarball/') ? new Response(null, { status: 302, headers: { location: `${API}/elsewhere` } }) : json({ message: 'Bad credentials' }, 401);
    const { provider, store, user } = setup(handler);
    await expect(provider.prepareSnapshot(user.id, APPROVED, SHA1)).rejects.toMatchObject({ code: 'github_unavailable' });
    expect(store.getGitHubToken(user.id)).not.toBeNull();
  });

  it('validates the sha before any request', async () => {
    const { provider, gh, user } = setup(redirecting());
    await expect(provider.prepareSnapshot(user.id, APPROVED, '../../x')).rejects.toThrow(ValidationError);
    expect(gh.calls).toHaveLength(0);
  });
});
