import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AppConfig } from '../config.ts';
import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import { AppError, GitHubAuthRequiredError, RepoNotApprovedError, ValidationError } from '../core/errors.ts';
import type { AuthorizedRepos, CommitInfo, GitHubProvider, RepoRef, Store } from '../core/ports.ts';
import type { CommitRelation } from '../core/types.ts';
import { API_TIMEOUT_MS, USER_AGENT, apiHeaders, githubUnavailable, requestUserToken } from './client.ts';
import { createTokenVault } from './token-vault.ts';

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const SNAPSHOT_ID_PATTERN = /^[0-9a-f]{64}$/;
const FULL_NAME_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_INSTALLATIONS = 20;
const MAX_REPOS = 1000;
const PAGE_SIZE = 100;
/** Hard page bounds, so full pages of duplicates can never loop forever. */
const MAX_INSTALLATION_PAGES = Math.ceil(MAX_INSTALLATIONS / PAGE_SIZE) + 1;
const MAX_REPO_PAGES = Math.ceil(MAX_REPOS / PAGE_SIZE) + 1;
const REFRESH_MARGIN_MS = 60_000;
const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const installationsSchema = z.object({ installations: z.array(z.unknown()) });
const installationSchema = z.object({ id: z.number().int().positive() });
const repositoriesSchema = z.object({ repositories: z.array(z.unknown()) });
const repositorySchema = z.object({
  id: z.number().int().positive(),
  full_name: z.string().regex(FULL_NAME_PATTERN).max(200),
  private: z.boolean(),
  default_branch: z.string().min(1).max(255),
});
const commitSchema = z.object({
  sha: z.string().regex(SHA_PATTERN),
  commit: z.object({
    message: z.string(),
    author: z.object({ name: z.string().nullable().optional() }).nullable().optional(),
    committer: z.object({ date: z.string().min(1).max(64) }),
  }),
});
const compareSchema = z.object({ status: z.string() });

function validFullName(fullName: string): boolean {
  if (!FULL_NAME_PATTERN.test(fullName)) return false;
  return fullName.split('/').every((part) => part !== '.' && part !== '..');
}

function repoPath(repo: RepoRef): string {
  if (typeof repo.fullName !== 'string' || !validFullName(repo.fullName)) throw new ValidationError('Invalid repository name');
  return `/repos/${repo.fullName}`;
}

function toCommitInfo(data: z.infer<typeof commitSchema>): CommitInfo {
  const firstLine = data.commit.message.split(/\r?\n/, 1)[0] ?? '';
  const authorName = data.commit.author?.name?.trim() || 'unknown';
  return {
    sha: data.sha,
    summary: firstLine.slice(0, 200),
    authorName: authorName.slice(0, 100),
    committedAt: data.commit.committer.date,
  };
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 30;
  return Math.min(PAGE_SIZE, Math.max(1, Math.floor(limit)));
}

export function createRealGitHubProvider(deps: { config: AppConfig; store: Store; clock?: Clock; fetch?: typeof fetch }): GitHubProvider {
  const { config } = deps;
  const clock = deps.clock ?? systemClock;
  const doFetch = deps.fetch ?? globalThis.fetch;
  const vault = createTokenVault({ config, store: deps.store, clock });
  const apiBase = config.github.apiBaseUrl;
  const apiOrigin = new URL(apiBase).origin;
  const allowHttp = new URL(apiBase).protocol === 'http:';
  const approved = new Set(config.github.approvedRepos.map((r) => r.toLowerCase()));
  const refreshing = new Map<string, Promise<string>>();

  function authRequired(userId: string): GitHubAuthRequiredError {
    vault.remove(userId);
    return new GitHubAuthRequiredError();
  }

  async function refresh(userId: string, refreshToken: string, previousRefreshExpiresAt: string | null): Promise<string> {
    try {
      const tokens = await requestUserToken({ config, fetch: doFetch, now: () => clock.now() }, { refreshToken });
      vault.save(userId, {
        ...tokens,
        refreshToken: tokens.refreshToken ?? refreshToken,
        refreshExpiresAt: tokens.refreshToken === null ? previousRefreshExpiresAt : tokens.refreshExpiresAt,
      });
      return tokens.accessToken;
    } catch (err) {
      if (err instanceof GitHubAuthRequiredError) throw authRequired(userId);
      throw err;
    }
  }

  async function accessToken(userId: string): Promise<string> {
    const pending = refreshing.get(userId);
    if (pending) return pending;
    let tokens;
    try {
      tokens = vault.load(userId);
    } catch {
      throw authRequired(userId);
    }
    if (tokens === null) throw new GitHubAuthRequiredError();
    const nowMs = clock.now().getTime();
    const expiresAt = tokens.accessExpiresAt === null ? null : Date.parse(tokens.accessExpiresAt);
    if (expiresAt === null || Number.isNaN(expiresAt) || expiresAt - nowMs > REFRESH_MARGIN_MS) return tokens.accessToken;
    if (tokens.refreshToken === null) {
      if (expiresAt <= nowMs) throw authRequired(userId);
      return tokens.accessToken;
    }
    if (tokens.refreshExpiresAt !== null && Date.parse(tokens.refreshExpiresAt) <= nowMs) throw authRequired(userId);
    const promise = refresh(userId, tokens.refreshToken, tokens.refreshExpiresAt).finally(() => refreshing.delete(userId));
    refreshing.set(userId, promise);
    return promise;
  }

  /** GET on the API with the user's token. Statuses in `pass` are returned to the caller. */
  async function apiGet(userId: string, pathAndQuery: string, pass: number[] = []): Promise<Response> {
    const token = await accessToken(userId);
    let response: Response;
    try {
      response = await doFetch(`${apiBase}${pathAndQuery}`, {
        headers: apiHeaders(token),
        redirect: 'error',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch {
      throw githubUnavailable();
    }
    if (response.status === 401) throw authRequired(userId);
    if (response.ok || pass.includes(response.status)) return response;
    if (response.status === 403 || response.status === 429) throw githubUnavailable('GitHub is limiting requests right now. Try again shortly.');
    throw githubUnavailable();
  }

  async function readJson<S extends z.ZodType>(response: Response, schema: S): Promise<z.infer<S>> {
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw githubUnavailable('GitHub returned an unreadable response.');
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw githubUnavailable('GitHub returned an unexpected response.');
    return parsed.data;
  }

  async function listInstallationIds(userId: string): Promise<number[]> {
    const ids: number[] = [];
    for (let page = 1; ids.length < MAX_INSTALLATIONS && page <= MAX_INSTALLATION_PAGES; page += 1) {
      const body = await readJson(await apiGet(userId, `/user/installations?per_page=${PAGE_SIZE}&page=${page}`), installationsSchema);
      for (const item of body.installations) {
        // One malformed item makes the whole answer untrustworthy: an outage must never look like "no access".
        const parsed = installationSchema.safeParse(item);
        if (!parsed.success) throw githubUnavailable('GitHub returned an unexpected response.');
        if (!ids.includes(parsed.data.id) && ids.length < MAX_INSTALLATIONS) ids.push(parsed.data.id);
      }
      if (body.installations.length < PAGE_SIZE) break;
    }
    return ids;
  }

  /** Walks every installed repository (within the caps). `visit` returning true stops the walk. */
  async function walkRepos(userId: string, visit: (repo: RepoRef) => boolean): Promise<number> {
    const installationIds = await listInstallationIds(userId);
    const seen = new Set<number>();
    outer: for (const installationId of installationIds) {
      for (let page = 1; seen.size < MAX_REPOS && page <= MAX_REPO_PAGES; page += 1) {
        const response = await apiGet(userId, `/user/installations/${installationId}/repositories?per_page=${PAGE_SIZE}&page=${page}`);
        const body = await readJson(response, repositoriesSchema);
        // Validate the whole page before visiting any of it: one malformed item → outage, never "no access".
        const items: z.infer<typeof repositorySchema>[] = [];
        for (const item of body.repositories) {
          const parsed = repositorySchema.safeParse(item);
          if (!parsed.success || !validFullName(parsed.data.full_name)) throw githubUnavailable('GitHub returned an unexpected response.');
          items.push(parsed.data);
        }
        for (const data of items) {
          if (seen.has(data.id)) continue;
          if (seen.size >= MAX_REPOS) break outer;
          seen.add(data.id);
          const ref: RepoRef = {
            id: data.id,
            fullName: data.full_name,
            private: data.private,
            defaultBranch: data.default_branch,
            installationId,
          };
          if (visit(ref)) break outer;
        }
        if (body.repositories.length < PAGE_SIZE) break;
      }
      if (seen.size >= MAX_REPOS) break;
    }
    return installationIds.length;
  }

  function isApproved(repo: RepoRef): boolean {
    return config.github.approveAnyRepo || approved.has(repo.fullName.toLowerCase());
  }

  async function download(userId: string, firstUrl: URL): Promise<Response> {
    let url = firstUrl;
    for (let hop = 0; ; hop += 1) {
      // The token goes only on the first request (to the API origin). After any redirect it is never
      // sent again, even if a later hop points back at the API origin on a path another host chose.
      const authed = hop === 0 && url.origin === apiOrigin;
      const headers: Record<string, string> = authed
        ? apiHeaders(await accessToken(userId))
        : { Accept: 'application/octet-stream', 'User-Agent': USER_AGENT };
      let response: Response;
      try {
        response = await doFetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      } catch {
        throw githubUnavailable();
      }
      if (!REDIRECT_STATUSES.has(response.status)) {
        if (response.status === 401 && authed) throw authRequired(userId);
        if ((response.status === 404 || response.status === 422) && authed) {
          throw new ValidationError('The commit could not be downloaded from GitHub');
        }
        if (!response.ok || response.body === null) throw githubUnavailable();
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      if (hop >= MAX_REDIRECTS) throw githubUnavailable('GitHub redirected the download too many times.');
      const location = response.headers.get('location');
      let next: URL;
      try {
        if (location === null) throw new Error('missing location');
        next = new URL(location, url);
      } catch {
        throw githubUnavailable('GitHub returned an invalid download redirect.');
      }
      if (next.protocol !== 'https:' && !(allowHttp && next.protocol === 'http:')) {
        throw githubUnavailable('GitHub returned an invalid download redirect.');
      }
      url = next;
    }
  }

  async function writeSnapshot(response: Response): Promise<string> {
    const max = config.github.maxSnapshotBytes;
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > max) {
      await response.body?.cancel().catch(() => undefined);
      throw new ValidationError('The repository snapshot is too large');
    }
    await fs.mkdir(config.snapshotDir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(config.snapshotDir, `.download-${randomBytes(12).toString('hex')}.part`);
    const handle = await fs.open(tmpPath, 'wx', 0o600);
    let closed = false;
    try {
      const hash = createHash('sha256');
      let bytes = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        bytes += chunk.byteLength;
        if (bytes > max) throw new ValidationError('The repository snapshot is too large');
        hash.update(chunk);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
          offset += bytesWritten;
        }
      }
      await handle.close();
      closed = true;
      const snapshotId = hash.digest('hex');
      await fs.rename(tmpPath, path.join(config.snapshotDir, `${snapshotId}.tar.gz`));
      return snapshotId;
    } catch (err) {
      if (!closed) await handle.close().catch(() => undefined);
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      if (err instanceof AppError) throw err;
      throw githubUnavailable('The repository snapshot could not be downloaded.');
    }
  }

  return {
    mode: 'live',

    installUrl() {
      return config.github.appSlug === null ? null : `${config.github.webBaseUrl}/apps/${encodeURIComponent(config.github.appSlug)}/installations/new`;
    },

    async listAuthorizedRepos(userId): Promise<AuthorizedRepos> {
      const repos: RepoRef[] = [];
      const notApproved: RepoRef[] = [];
      const installationCount = await walkRepos(userId, (repo) => {
        (isApproved(repo) ? repos : notApproved).push(repo);
        return false;
      });
      return { installationCount, repos, notApproved };
    },

    async checkRepoAccess(userId, repoId) {
      let found: RepoRef | null = null;
      await walkRepos(userId, (repo) => {
        if (repo.id !== repoId) return false;
        found = repo;
        return true;
      });
      const repo = found as RepoRef | null;
      if (repo === null) return null;
      if (!isApproved(repo)) throw new RepoNotApprovedError();
      return repo;
    },

    async listCommits(userId, repo, options) {
      const base = repoPath(repo);
      const query = new URLSearchParams({ sha: repo.defaultBranch, per_page: String(clampLimit(options?.limit)) });
      const body = await readJson(await apiGet(userId, `${base}/commits?${query.toString()}`), z.array(z.unknown()));
      const commits: CommitInfo[] = [];
      for (const item of body) {
        const parsed = commitSchema.safeParse(item);
        if (parsed.success) commits.push(toCommitInfo(parsed.data));
      }
      return commits;
    },

    async getCommit(userId, repo, sha) {
      if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) return null;
      const base = repoPath(repo);
      const response = await apiGet(userId, `${base}/commits/${sha}`, [404, 422]);
      if (response.status === 404 || response.status === 422) return null;
      const data = await readJson(response, commitSchema);
      if (data.sha !== sha) throw githubUnavailable('GitHub returned a different commit than requested.');
      return toCommitInfo(data);
    },

    async compareCommits(userId, repo, baseSha, headSha): Promise<CommitRelation> {
      if (!SHA_PATTERN.test(baseSha) || !SHA_PATTERN.test(headSha)) return 'unknown';
      if (baseSha === headSha) return 'identical';
      const base = repoPath(repo);
      const response = await apiGet(userId, `${base}/compare/${baseSha}...${headSha}`, [404, 422]);
      if (!response.ok) return 'unknown';
      let json: unknown;
      try {
        json = await response.json();
      } catch {
        return 'unknown';
      }
      const parsed = compareSchema.safeParse(json);
      if (!parsed.success) return 'unknown';
      const status = parsed.data.status;
      return status === 'ahead' || status === 'behind' || status === 'identical' || status === 'diverged' ? status : 'unknown';
    },

    async prepareSnapshot(userId, repo, sha) {
      if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) throw new ValidationError('Invalid commit id');
      const base = repoPath(repo);
      const response = await download(userId, new URL(`${apiBase}${base}/tarball/${sha}`));
      return { snapshotId: await writeSnapshot(response) };
    },

    async discardSnapshot(snapshotId) {
      if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId)) return;
      await fs.rm(path.join(config.snapshotDir, `${snapshotId}.tar.gz`), { force: true });
    },
  };
}
