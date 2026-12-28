import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { assertHolderProtected, assertOpenedDirShareable, assertShareableWithGroup, assertSharedSnapshotSetup, githubIssuer, notOwnDirectoryError } from '../config.ts';
import type { AppConfig } from '../config.ts';
import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import { AppError, GitHubAccessInconclusiveError, GitHubAuthRequiredError, RepoNotApprovedError, ValidationError } from '../core/errors.ts';
import type { ArchiveFileState, AuthorizedRepos, CommitContents, CommitInfo, GitHubProvider, RepoRef, Store } from '../core/ports.ts';
import type { CommitRelation } from '../core/types.ts';
import { MAX_ATTRIBUTES_BYTES, archiveFileState, exportIgnoreIn } from './archive-files.ts';
import type { CommitFiles, ExportIgnore } from './archive-files.ts';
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
const distanceSchema = z.object({ status: z.enum(['ahead', 'behind', 'identical', 'diverged']), ahead_by: z.number().int().nonnegative() });
const treeSchema = z.object({
  tree: z.array(z.object({ path: z.string(), mode: z.string().optional(), type: z.enum(['blob', 'tree', 'commit']), sha: z.string().regex(SHA_PATTERN), size: z.number().optional() })),
  truncated: z.boolean(),
});
/** How git marks a symbolic link in a tree, where it is a blob like any file. */
const LINK_MODE = '120000';
/** A file at the root larger than this is not read before a review. Only a lock file can be larger and still count for the lab. */
const MAX_ROOT_FILE_BYTES = 1024 * 1024;
const blobSchema = z.object({ content: z.string(), encoding: z.literal('base64') });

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

/** The GitHub instance an operator approval is bound to, spelled as the database's own instance is. */
export function approvalInstance(config: AppConfig): string {
  return githubIssuer(config.github.apiBaseUrl);
}

/** Directory and archive modes for snapshots: private to this account, or shared with the worker's group. */
export function snapshotModes(config: AppConfig): { dir: number; file: number } {
  return config.snapshotSharedGroup === true ? { dir: 0o2750, file: 0o640 } : { dir: 0o700, file: 0o600 };
}

/**
 * Makes sure the snapshot directory exists, with the mode the hand-off needs. A private one is
 * created 0700 and an existing one is left as the operator set it up.
 */
async function ensureSnapshotDir(config: AppConfig): Promise<void> {
  const target = path.resolve(config.snapshotDir);
  if (config.snapshotSharedGroup === true) return ensureSharedSnapshotDir(target, config);
  const mode = snapshotModes(config).dir;
  const created = await fs.mkdir(target, { recursive: true, mode });
  if (created === undefined) return;
  // mkdir applies the umask, so what was created here gets its mode set explicitly.
  const first = path.resolve(created);
  for (let current = target; ; current = path.dirname(current)) {
    await fs.chmod(current, mode);
    if (current === first || current === path.dirname(current)) break;
  }
}

/**
 * The shared hand-off: directories created here, missing parents included, are opened to the group
 * (the worker has to pass through them), and an existing snapshot directory gets the group bits it
 * cannot work without (one made before the setting was turned on is 0700).
 *
 * None of this may ever open the website's own data. The configuration is checked at start-up too,
 * but directories can change while the website runs.
 */
async function ensureSharedSnapshotDir(target: string, config: AppConfig): Promise<void> {
  assertSharedSnapshotSetup(config);
  const missing: string[] = [];
  for (let current = target; current !== path.dirname(current) && !(await exists(current)); current = path.dirname(current)) {
    if (current !== target) assertShareableWithGroup(current, config);
    missing.unshift(current);
  }
  for (const dir of missing) {
    assertHolderProtected(path.dirname(dir));
    // Created private; the group gets access only through the checked handle.
    const created = await fs.mkdir(dir, { mode: 0o700 }).then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code === 'EEXIST') return false; // another snapshot was being prepared at the same time
        throw err;
      },
    );
    if (created) await openToGroup(dir, config, () => snapshotModes(config).dir);
  }
  await openToGroup(target, config, (mode) => mode | 0o2050);
}

/**
 * Changes the mode of a directory for the group. The directory is opened once, without following a
 * link, and both the checks and the change act on that open directory: a path could lead to the
 * data directory by the time a chmod by name reaches it.
 */
async function openToGroup(dir: string, config: AppConfig, wanted: (mode: number) => number): Promise<void> {
  const handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((err: NodeJS.ErrnoException) => {
    throw err.code === 'ELOOP' || err.code === 'ENOTDIR' ? notOwnDirectoryError(dir, 'link') : err;
  });
  try {
    const opened = await handle.stat({ bigint: true });
    if (Number(opened.uid) !== process.getuid?.()) throw notOwnDirectoryError(dir, 'owner');
    assertOpenedDirShareable(opened, config);
    const mode = Number(opened.mode) & 0o7777;
    if (wanted(mode) !== mode) await handle.chmod(wanted(mode));
    // The archive is written by name next: not if the name leads elsewhere by now.
    const named = await fs.lstat(dir, { bigint: true });
    if (named.dev !== opened.dev || named.ino !== opened.ino) throw notOwnDirectoryError(dir, 'link');
  } finally {
    await handle.close();
  }
}

/**
 * Lets the group of the snapshot directory read an archive that was written while the hand-off was
 * private. Only a plain file of the website's own, with no second name, is changed, and through the
 * open file: whatever else lies under the name keeps its mode. An archive that is gone is left to
 * the lab to report.
 */
async function openArchiveToGroup(file: string, config: AppConfig): Promise<void> {
  // Not blocking, in case the name leads to a pipe.
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (handle === null) return;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.uid !== process.getuid?.()) throw new Error('The snapshot is not a file of the website\'s own');
    await ensureSnapshotDir(config);
    // The group first: the archive may still have the website's own one, which is not to read it.
    const { gid } = await fs.stat(config.snapshotDir);
    if (opened.gid !== gid) await handle.chown(opened.uid, gid);
    if ((opened.mode & 0o040) === 0) await handle.chmod((opened.mode & 0o777) | 0o040);
  } finally {
    await handle.close();
  }
}

/**
 * An empty gzip member (RFC 1952) with a comment that nobody else has. A gzip file may have several
 * members, so at the end of an archive it changes nothing about the contents, and gives the file a
 * digest of its own.
 */
function uniqueGzipMember(): Buffer {
  const header = Buffer.from([0x1f, 0x8b, 8, 0x10, 0, 0, 0, 0, 0, 0xff]); // deflate, with a comment, no time, unknown system
  const comment = Buffer.from(`bug-finder ${randomBytes(16).toString('hex')}\0`);
  return Buffer.concat([header, comment, Buffer.from([3, 0]), Buffer.alloc(8)]); // no data, its CRC and its length
}

/** Whether a name is taken, also by a link that leads nowhere. */
async function exists(target: string): Promise<boolean> {
  return fs.lstat(target).then(() => true, () => false);
}

/** A walk cut short by its bounds cannot tell "not there" from "not reached". */
function accessInconclusive(): AppError {
  return new GitHubAccessInconclusiveError(
    `GitHub lists more installations or repositories than this site checks (${MAX_INSTALLATIONS} installations, ${MAX_REPOS} repositories), so access to this repository could not be confirmed. Trying again will not help: remove the GitHub App from installations or repositories this site does not need.`,
  );
}

/** An access token and the stored version it came from. A null version was never stored, so it is never deleted. */
interface Credential {
  token: string;
  version: string | null;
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
  const instance = approvalInstance(config);
  // Before anything is asked of GitHub, and so before any stored name can be refreshed.
  if (!config.github.approveAnyRepo) deps.store.bindApprovedProjects(instance, [...approved]);
  const refreshing = new Map<string, Promise<Credential>>();

  /**
   * Forgets the token GitHub refused, but only if it is still the stored one: a slow answer about
   * an old token must not delete the token a refresh or a new sign-in saved since.
   */
  function authRequired(userId: string, version: string | null): GitHubAuthRequiredError {
    if (version !== null) vault.removeIf(userId, version);
    return new GitHubAuthRequiredError();
  }

  async function refresh(userId: string, version: string, refreshToken: string, previousRefreshExpiresAt: string | null): Promise<Credential> {
    let tokens;
    try {
      tokens = await requestUserToken({ config, fetch: doFetch, now: () => clock.now() }, { refreshToken });
    } catch (err) {
      if (err instanceof GitHubAuthRequiredError) throw authRequired(userId, version);
      throw err;
    }
    // Compare-and-set: if a sign-in (or another process's refresh) stored a newer token meanwhile,
    // that one stays. This answer's token is still good for the request that asked for it.
    const saved = vault.saveIf(userId, version, {
      ...tokens,
      refreshToken: tokens.refreshToken ?? refreshToken,
      refreshExpiresAt: tokens.refreshToken === null ? previousRefreshExpiresAt : tokens.refreshExpiresAt,
    });
    return { token: tokens.accessToken, version: saved };
  }

  async function accessToken(userId: string): Promise<Credential> {
    const pending = refreshing.get(userId);
    if (pending) return pending;
    const stored = vault.loadVersioned(userId);
    if (stored === null) throw new GitHubAuthRequiredError();
    const { version, tokens } = stored;
    if (tokens === null) throw authRequired(userId, version);
    const nowMs = clock.now().getTime();
    const expiresAt = tokens.accessExpiresAt === null ? null : Date.parse(tokens.accessExpiresAt);
    if (expiresAt === null || Number.isNaN(expiresAt) || expiresAt - nowMs > REFRESH_MARGIN_MS) return { token: tokens.accessToken, version };
    if (tokens.refreshToken === null) {
      if (expiresAt <= nowMs) throw authRequired(userId, version);
      return { token: tokens.accessToken, version };
    }
    if (tokens.refreshExpiresAt !== null && Date.parse(tokens.refreshExpiresAt) <= nowMs) throw authRequired(userId, version);
    const promise = refresh(userId, version, tokens.refreshToken, tokens.refreshExpiresAt).finally(() => refreshing.delete(userId));
    refreshing.set(userId, promise);
    return promise;
  }

  /** GET on the API with the user's token. Statuses in `pass` are returned to the caller. */
  async function apiGet(userId: string, pathAndQuery: string, pass: number[] = []): Promise<Response> {
    const credential = await accessToken(userId);
    let response: Response;
    try {
      response = await doFetch(`${apiBase}${pathAndQuery}`, {
        headers: apiHeaders(credential.token),
        redirect: 'error',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch {
      throw githubUnavailable();
    }
    if (response.status === 401) throw authRequired(userId, credential.version);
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

  /**
   * The user's installations, within the caps. `complete` is true only when GitHub's list ended
   * (a page shorter than PAGE_SIZE) before any cap was hit.
   */
  async function listInstallationIds(userId: string): Promise<{ ids: number[]; complete: boolean }> {
    const ids: number[] = [];
    let complete = false;
    for (let page = 1; ids.length < MAX_INSTALLATIONS && page <= MAX_INSTALLATION_PAGES; page += 1) {
      const body = await readJson(await apiGet(userId, `/user/installations?per_page=${PAGE_SIZE}&page=${page}`), installationsSchema);
      let dropped = false;
      for (const item of body.installations) {
        // One malformed item makes the whole answer untrustworthy: an outage must never look like "no access".
        const parsed = installationSchema.safeParse(item);
        if (!parsed.success) throw githubUnavailable('GitHub returned an unexpected response.');
        if (ids.includes(parsed.data.id)) continue;
        if (ids.length < MAX_INSTALLATIONS) ids.push(parsed.data.id);
        else dropped = true;
      }
      if (body.installations.length < PAGE_SIZE) {
        complete = !dropped;
        break;
      }
    }
    return { ids, complete };
  }

  /**
   * Walks every installed repository (within the caps). `visit` returning true stops the walk.
   * `complete` is false when a cap cut the walk short, so a repository not visited may still exist.
   */
  async function walkRepos(userId: string, visit: (repo: RepoRef) => boolean): Promise<{ installationCount: number; complete: boolean }> {
    const installations = await listInstallationIds(userId);
    const installationIds = installations.ids;
    let complete = installations.complete;
    const seen = new Set<number>();
    outer: for (const installationId of installationIds) {
      let listEnded = false;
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
          if (seen.size >= MAX_REPOS) {
            complete = false;
            break outer;
          }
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
        if (body.repositories.length < PAGE_SIZE) {
          listEnded = true;
          break;
        }
      }
      if (!listEnded) {
        // A cap stopped this installation's list (and so every later one) before GitHub's list ended.
        complete = false;
        break;
      }
    }
    return { installationCount: installationIds.length, complete };
  }

  /**
   * `*` approves whatever the app can see. A named entry approves the repository the name was
   * first seen with on this GitHub instance (or, when the site starts or on first sight, the
   * repository an existing project with that name was made from): names can be reused, so the same name on another
   * repository id is not approved until the operator forgets the binding on purpose
   * (src/github/forget-approval.ts).
   */
  function isApproved(repo: RepoRef): boolean {
    if (config.github.approveAnyRepo) return true;
    const name = repo.fullName.toLowerCase();
    if (!approved.has(name)) return false;
    return deps.store.bindApprovedRepo(instance, name, repo.id) === repo.id;
  }

  async function download(userId: string, firstUrl: URL): Promise<Response> {
    let url = firstUrl;
    for (let hop = 0; ; hop += 1) {
      // The token goes only on the first request (to the API origin). After any redirect it is never
      // sent again, even if a later hop points back at the API origin on a path another host chose.
      const authed = hop === 0 && url.origin === apiOrigin;
      const credential = authed ? await accessToken(userId) : null;
      const headers: Record<string, string> = credential
        ? apiHeaders(credential.token)
        : { Accept: 'application/octet-stream', 'User-Agent': USER_AGENT };
      let response: Response;
      try {
        response = await doFetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      } catch {
        throw githubUnavailable();
      }
      if (!REDIRECT_STATUSES.has(response.status)) {
        if (response.status === 401 && credential) throw authRequired(userId, credential.version);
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
      // Never from HTTPS down to plain HTTP, even when a plain-HTTP API base (a local stub) is configured.
      if (url.protocol === 'https:' && next.protocol !== 'https:') {
        throw githubUnavailable('GitHub returned an invalid download redirect.');
      }
      url = next;
    }
  }

  const archivePath = (snapshotId: string): string => path.join(config.snapshotDir, `${snapshotId}.tar.gz`);

  /**
   * The lab finds an archive by its digest. Two reviews of one commit get the same bytes from
   * GitHub, and would share a file that one of them removes while the other still waits for the lab.
   * That cannot be settled between two websites that use one directory and do not know of each
   * other, so every archive is made unique: it belongs to one review, and goes with it.
   */
  async function writeSnapshot(response: Response): Promise<string> {
    const max = config.github.maxSnapshotBytes;
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > max) {
      await response.body?.cancel().catch(() => undefined);
      throw new ValidationError('The repository snapshot is too large');
    }
    const modes = snapshotModes(config);
    try {
      await ensureSnapshotDir(config);
    } catch (err) {
      await response.body?.cancel().catch(() => undefined);
      throw err;
    }
    const tmpPath = path.join(config.snapshotDir, `.download-${randomBytes(12).toString('hex')}.part`);
    const handle = await fs.open(tmpPath, 'wx', modes.file);
    let closed = false;
    try {
      // The umask may have removed the group read bit a shared hand-off needs.
      await handle.chmod(modes.file);
      const hash = createHash('sha256');
      const append = async (chunk: Uint8Array): Promise<void> => {
        hash.update(chunk);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
          offset += bytesWritten;
        }
      };
      let bytes = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        bytes += chunk.byteLength;
        if (bytes > max) throw new ValidationError('The repository snapshot is too large');
        await append(chunk);
      }
      await append(uniqueGzipMember());
      await handle.close();
      closed = true;
      const snapshotId = hash.digest('hex');
      // Recorded first: a crash in between leaves a record without a file, not a file nobody removes.
      deps.store.addSnapshotArchive(snapshotId);
      try {
        await fs.rename(tmpPath, archivePath(snapshotId));
      } catch (err) {
        deps.store.removeSnapshotArchive(snapshotId);
        throw err;
      }
      return snapshotId;
    } catch (err) {
      if (!closed) await handle.close().catch(() => undefined);
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      if (err instanceof AppError) throw err;
      throw githubUnavailable('The repository snapshot could not be downloaded.');
    }
  }

  async function readBlob(userId: string, repo: RepoRef, id: string): Promise<string> {
    const { content } = await readJson(await apiGet(userId, `${repoPath(repo)}/git/blobs/${id}`), blobSchema);
    return Buffer.from(content, 'base64').toString('utf8');
  }

  return {
    mode: 'live',

    installUrl() {
      return config.github.appSlug === null ? null : `${config.github.webBaseUrl}/apps/${encodeURIComponent(config.github.appSlug)}/installations/new`;
    },

    async listAuthorizedRepos(userId): Promise<AuthorizedRepos> {
      const repos: RepoRef[] = [];
      const notApproved: RepoRef[] = [];
      const walk = await walkRepos(userId, (repo) => {
        (isApproved(repo) ? repos : notApproved).push(repo);
        return false;
      });
      return { installationCount: walk.installationCount, repos, notApproved, ...(walk.complete ? {} : { partial: true }) };
    },

    async checkRepoAccess(userId, repoId) {
      let found: RepoRef | null = null;
      const walk = await walkRepos(userId, (repo) => {
        if (repo.id !== repoId) return false;
        found = repo;
        return true;
      });
      const repo = found as RepoRef | null;
      if (repo === null) {
        if (!walk.complete) throw accessInconclusive();
        return null;
      }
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

    async commitContents(userId, repo, sha, read, listed = []): Promise<CommitContents> {
      if (!SHA_PATTERN.test(sha)) throw new ValidationError('Invalid commit id');
      const tree = `${repoPath(repo)}/git/trees/${sha}`;
      const all = await readJson(await apiGet(userId, `${tree}?recursive=1`), treeSchema);
      // Cut short, the list may lack files of the root, which is then asked for by itself.
      const atRoot = all.truncated ? await readJson(await apiGet(userId, tree), treeSchema) : all;
      if (atRoot !== all && atRoot.truncated) throw githubUnavailable('GitHub did not list a whole directory.');
      // A root can hold thousands of entries. The rules look at a few, and only those are worked on.
      const names = new Set([...read, ...listed]);
      const entries = atRoot.tree.filter((entry) => names.has(entry.path));
      const isFile = (entry: (typeof entries)[number]) => entry.type === 'blob' && entry.mode !== LINK_MODE;
      const attributes = entries.length === 0 ? undefined : atRoot.tree.find((entry) => entry.path === '.gitattributes' && isFile(entry));
      // One that is too large to read may leave out anything.
      const leftOut: ExportIgnore = !attributes ? () => null : (attributes.size ?? 0) > MAX_ATTRIBUTES_BYTES ? () => true : exportIgnoreIn(await readBlob(userId, repo, attributes.sha));
      const root = await Promise.all(
        entries.map(async (entry) => {
          const size = entry.size ?? 0;
          const wanted = isFile(entry) && read.includes(entry.path) && size <= MAX_ROOT_FILE_BYTES;
          const about = { regular: isFile(entry), size, ...(leftOut(entry.path) ? { mayBeLeftOut: true as const } : {}) };
          return [entry.path, wanted ? { ...about, text: await readBlob(userId, repo, entry.sha) } : about] as const;
        }),
      );
      return { files: all.tree.filter(isFile).map((entry) => entry.path), complete: !all.truncated, root: new Map(root) };
    },

    async commitsSince(userId, repo, baseSha, headSha) {
      const unknown = { relation: 'unknown', count: null } as const;
      if (!SHA_PATTERN.test(baseSha) || !SHA_PATTERN.test(headSha)) return unknown;
      if (baseSha === headSha) return { relation: 'identical', count: 0 };
      // The first page lists the changed files with their patches; the counts are on every page.
      const response = await apiGet(userId, `${repoPath(repo)}/compare/${baseSha}...${headSha}?per_page=1&page=2`, [404, 422]);
      if (!response.ok) return unknown;
      const { status, ahead_by: count } = await readJson(response, distanceSchema);
      return { relation: status, count };
    },

    async prepareSnapshot(userId, repo, sha) {
      if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) throw new ValidationError('Invalid commit id');
      const base = repoPath(repo);
      const response = await download(userId, new URL(`${apiBase}${base}/tarball/${sha}`));
      return { snapshotId: await writeSnapshot(response) };
    },

    async filesInArchive(userId, repo, sha, paths) {
      if (!SHA_PATTERN.test(sha)) throw new ValidationError('Invalid commit id');
      const base = repoPath(repo);
      // Files share directories, and those are asked for once.
      const trees = new Map<string, ReturnType<CommitFiles['tree']>>();
      const attributes = new Map<string, Promise<ExportIgnore>>();
      const once = <T>(asked: Map<string, Promise<T>>, id: string, ask: () => Promise<T>): Promise<T> => {
        let answer = asked.get(id);
        if (!answer) asked.set(id, (answer = ask()));
        return answer;
      };
      const files: CommitFiles = {
        tree: (id) =>
          once(trees, id, async () => {
            const body = await readJson(await apiGet(userId, `${base}/git/trees/${id}`), treeSchema);
            if (body.truncated) throw githubUnavailable('GitHub did not list a whole directory.');
            return body.tree.map(({ path: name, ...entry }) => ({ name, ...entry }));
          }),
        attributes: (id) => once(attributes, id, async () => exportIgnoreIn(await readBlob(userId, repo, id))),
      };
      const states = await Promise.all(paths.map((file) => archiveFileState(files, sha, file).catch((): ArchiveFileState => 'unknown')));
      return new Map(paths.map((file, i) => [file, states[i]!]));
    },

    async discardSnapshot(snapshotId) {
      if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId)) return;
      // An archive from before they were unique is not listed: another website may still need it.
      if (!deps.store.listSnapshotArchives().includes(snapshotId)) return;
      await fs.rm(archivePath(snapshotId), { force: true });
      deps.store.removeSnapshotArchive(snapshotId);
    },

    listSnapshots: () => deps.store.listSnapshotArchives(),

    async shareSnapshot(snapshotId) {
      if (config.snapshotSharedGroup !== true || !SNAPSHOT_ID_PATTERN.test(snapshotId)) return;
      await openArchiveToGroup(archivePath(snapshotId), config);
    },
  };
}
