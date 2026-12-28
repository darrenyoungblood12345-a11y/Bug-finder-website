import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { FIXTURE_REPOS, FIXTURE_REPOS_DIR, findFixtureRepo, fixtureSnapshotId } from '../../fixtures/manifest.ts';
import type { FixtureRepo } from '../../fixtures/manifest.ts';
import { ValidationError } from '../core/errors.ts';
import type { AuthorizedRepos, CommitContents, CommitInfo, GitHubProvider, RepoRef } from '../core/ports.ts';
import type { CommitRelation } from '../core/types.ts';

export type FixtureGitHubProvider = GitHubProvider & { setAccess(userId: string, repoId: number, allowed: boolean): void };

function toRepoRef(repo: FixtureRepo): RepoRef {
  return { id: repo.id, fullName: repo.fullName, private: false, defaultBranch: repo.defaultBranch, installationId: null };
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 30;
  return Math.min(100, Math.max(1, Math.floor(limit)));
}

export function createFixtureGitHubProvider(): FixtureGitHubProvider {
  const revoked = new Set<string>();
  const accessKey = (userId: string, repoId: number) => `${userId}\u0000${repoId}`;

  function repoFor(ref: RepoRef): FixtureRepo | null {
    const repo = findFixtureRepo(ref.id);
    return repo !== null && repo.fullName === ref.fullName ? repo : null;
  }

  function toCommitInfo(commit: FixtureRepo['commits'][number]): CommitInfo {
    return { sha: commit.sha, summary: commit.summary, authorName: commit.authorName, committedAt: commit.committedAt };
  }

  /** How many commits `headSha` is after `baseSha` on the straight line of history; negative when it is before it. */
  function stepsBetween(ref: RepoRef, baseSha: string, headSha: string): number | null {
    const shas = (repoFor(ref)?.commits ?? []).map((c) => c.sha);
    const base = shas.indexOf(baseSha);
    const head = shas.indexOf(headSha);
    return base < 0 || head < 0 ? null : head - base;
  }

  function relationOf(steps: number | null): CommitRelation {
    if (steps === null) return 'unknown';
    return steps === 0 ? 'identical' : steps > 0 ? 'ahead' : 'behind';
  }

  return {
    mode: 'fixture',

    installUrl() {
      return null;
    },

    async listAuthorizedRepos(): Promise<AuthorizedRepos> {
      return { installationCount: 1, repos: FIXTURE_REPOS.map(toRepoRef), notApproved: [] };
    },

    async checkRepoAccess(userId, repoId) {
      const repo = findFixtureRepo(repoId);
      if (repo === null || repo.id !== repoId) return null;
      if (revoked.has(accessKey(userId, repoId))) return null;
      return toRepoRef(repo);
    },

    async listCommits(_userId, ref, options) {
      const repo = repoFor(ref);
      if (repo === null) return [];
      return [...repo.commits].reverse().slice(0, clampLimit(options?.limit)).map(toCommitInfo);
    },

    async getCommit(_userId, ref, sha) {
      const commit = repoFor(ref)?.commits.find((c) => c.sha === sha);
      return commit ? toCommitInfo(commit) : null;
    },

    async compareCommits(_userId, ref, baseSha, headSha): Promise<CommitRelation> {
      return relationOf(stepsBetween(ref, baseSha, headSha));
    },

    async commitsSince(_userId, ref, baseSha, headSha) {
      const steps = stepsBetween(ref, baseSha, headSha);
      return { relation: relationOf(steps), count: steps === null ? null : Math.max(0, steps) };
    },

    async commitContents(_userId, ref, sha, read, listed = []): Promise<CommitContents> {
      const commit = repoFor(ref)?.commits.find((c) => c.sha === sha);
      if (!commit) throw new ValidationError('Unknown commit');
      const dir = path.join(FIXTURE_REPOS_DIR, commit.revisionDir);
      const entries = await readdir(dir, { recursive: true, withFileTypes: true });
      const root: Map<string, { regular: boolean; size: number; text?: string }> = new Map();
      for (const entry of entries.filter((e) => e.parentPath === dir && (read.includes(e.name) || listed.includes(e.name)))) {
        const file = path.join(dir, entry.name);
        const text = entry.isFile() && read.includes(entry.name) ? { text: await readFile(file, 'utf8') } : {};
        root.set(entry.name, { regular: entry.isFile(), size: (await stat(file)).size, ...text });
      }
      const files = entries.filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
      return { files, complete: true, root };
    },

    async prepareSnapshot(_userId, ref, sha) {
      const repo = repoFor(ref);
      if (repo === null || !repo.commits.some((c) => c.sha === sha)) throw new ValidationError('Unknown commit');
      return { snapshotId: fixtureSnapshotId(repo.fullName, sha) };
    },

    async discardSnapshot() {},

    setAccess(userId, repoId, allowed) {
      if (allowed) revoked.delete(accessKey(userId, repoId));
      else revoked.add(accessKey(userId, repoId));
    },
  };
}
