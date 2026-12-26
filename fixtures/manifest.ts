/**
 * Fixture mode data. Everything here is synthetic: the users, the repositories and the
 * commit ids are made up, and the demo apps under fixtures/repos/ exist only so the
 * lab has something deterministic to check.
 *
 * Shared by the fixture GitHub provider (which lists these repos and commits) and the
 * fixture lab executor (which maps a snapshot id to a revision directory).
 */
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export interface FixtureUser {
  login: string;
  displayName: string;
}

export interface FixtureCommit {
  sha: string;
  summary: string;
  authorName: string;
  committedAt: string;
  /** Directory under fixtures/repos/ holding the source at this commit. */
  revisionDir: string;
}

export interface FixtureRepo {
  id: number;
  fullName: string;
  defaultBranch: string;
  /** Oldest first. Each commit is the parent of the next (a straight line of history). */
  commits: FixtureCommit[];
}

export const FIXTURE_USERS: readonly FixtureUser[] = [
  { login: 'fixture-alex', displayName: 'Alex (fixture user)' },
  { login: 'fixture-blake', displayName: 'Blake (fixture user)' },
];

export const FIXTURE_REPOS: readonly FixtureRepo[] = [
  {
    id: 900001,
    fullName: 'fixture-lab/demo-shop',
    defaultBranch: 'main',
    commits: [
      {
        sha: 'a1f3c5e7b9d0f2a4c6e8b0d2f4a6c8e0b1d3f5a7',
        summary: 'Add sign-in with a session cookie',
        authorName: 'Fixture Author',
        committedAt: '2026-12-01T10:00:00.000Z',
        revisionDir: 'demo-shop/rev-1-missing-httponly',
      },
      {
        sha: 'b2e4d6f8a0c1e3b5d7f9a1c3e5b7d9f1a2c4e6b8',
        summary: 'Set HttpOnly on the session cookie',
        authorName: 'Fixture Author',
        committedAt: '2026-12-03T10:00:00.000Z',
        revisionDir: 'demo-shop/rev-2-httponly-set',
      },
      {
        sha: 'c3d5e7f9b1a2c4d6e8f0a2b4c6d8e0f2a3b5c7d9',
        summary: 'Load settings from a config file',
        authorName: 'Fixture Author',
        committedAt: '2026-12-05T10:00:00.000Z',
        revisionDir: 'demo-shop/rev-3-does-not-start',
      },
    ],
  },
  {
    id: 900002,
    fullName: 'fixture-lab/demo-notes',
    defaultBranch: 'main',
    commits: [
      {
        sha: 'd4c6b8a0e2f4d6c8b0a2e4f6d8c0b2a4e6f8d0c2',
        summary: 'First version of the notes service (Python)',
        authorName: 'Fixture Author',
        committedAt: '2026-12-02T10:00:00.000Z',
        revisionDir: 'demo-notes/rev-1-python',
      },
      {
        sha: '3b9d1f5a7c0e2b4d6f8a1c3e5a7b9d0f2c4e6a8b',
        summary: 'Ask for a password before the notes are exported',
        authorName: 'Fixture Author',
        committedAt: '2026-12-04T10:00:00.000Z',
        revisionDir: 'demo-notes/rev-2-export-password',
      },
      {
        sha: '7e1a3c5d9f0b2d4e6a8c0f1b3d5e7a9c2f4b6d8e',
        summary: 'Read the export password from the environment',
        authorName: 'Fixture Author',
        committedAt: '2026-12-06T10:00:00.000Z',
        revisionDir: 'demo-notes/rev-3-password-from-environment',
      },
    ],
  },
  {
    id: 900003,
    fullName: 'fixture-lab/team-notes',
    defaultBranch: 'main',
    commits: [
      {
        sha: 'e5f7a9b1c3d5e7f9a1b3c5d7e9f1a3b5c7d9e1f3',
        summary: 'Add sign-in and a form for new notes',
        authorName: 'Fixture Author',
        committedAt: '2026-12-08T10:00:00.000Z',
        revisionDir: 'team-notes/rev-1-logs-input',
      },
      {
        sha: 'f6a8b0c2d4e6f8a0b2c4d6e8f0a2b4c6d8e0f2a4',
        summary: 'Stop logging request bodies',
        authorName: 'Fixture Author',
        committedAt: '2026-12-10T10:00:00.000Z',
        revisionDir: 'team-notes/rev-2-quiet-logs',
      },
      {
        sha: '0a7c9e1b3d5f7a9c1e3b5d7f9a1c3e5b7d9f1a3c',
        summary: 'Move note storage into its own module',
        authorName: 'Fixture Author',
        committedAt: '2026-12-12T10:00:00.000Z',
        revisionDir: 'team-notes/rev-3-does-not-start',
      },
    ],
  },
];

/** Absolute path of fixtures/repos/. */
export const FIXTURE_REPOS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'repos');

/** Snapshot id used in fixture mode. Deterministic, so both sides can compute it. */
export function fixtureSnapshotId(repoFullName: string, sha: string): string {
  return createHash('sha256').update(`fixture-snapshot:${repoFullName}@${sha}`).digest('hex');
}

export function findFixtureRepo(idOrFullName: number | string): FixtureRepo | null {
  return FIXTURE_REPOS.find((repo) => repo.id === idOrFullName || repo.fullName === idOrFullName) ?? null;
}

/** Resolves a fixture snapshot id to the revision directory it stands for. */
export function resolveFixtureSnapshot(snapshotId: string): { repo: FixtureRepo; commit: FixtureCommit; dir: string } | null {
  for (const repo of FIXTURE_REPOS) {
    for (const commit of repo.commits) {
      if (fixtureSnapshotId(repo.fullName, commit.sha) === snapshotId) {
        return { repo, commit, dir: path.join(FIXTURE_REPOS_DIR, commit.revisionDir) };
      }
    }
  }
  return null;
}
