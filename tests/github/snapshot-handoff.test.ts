import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadAppConfig } from '../../src/config.ts';
import type { RepoRef } from '../../src/core/ports.ts';
import { createRealGitHubProvider } from '../../src/github/real.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import { fakeFetch, json, memoryStore, tempDir, testConfig } from './helpers.ts';
import type { Handler } from './helpers.ts';

const SHA1 = '1'.repeat(40);
const REPO: RepoRef = { id: 11, fullName: 'example-org/approved-repo', private: true, defaultBranch: 'main', installationId: 1 };
const tarball = Buffer.from('not really a tarball, just bytes');

function setup(handler: Handler, options: { sharedGroup?: boolean; apiBaseUrl?: string; snapshotDir?: string } = {}) {
  const { store, clock } = memoryStore();
  const snapshotDir = options.snapshotDir ?? path.join(tempDir('bf-snap'), 'snapshots');
  const base = testConfig({ mode: 'live', snapshotDir });
  const config = {
    ...base,
    snapshotSharedGroup: options.sharedGroup,
    github: { ...base.github, apiBaseUrl: options.apiBaseUrl ?? base.github.apiBaseUrl },
  };
  const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'Example' });
  createTokenVault({ config, store, clock }).save(user.id, { accessToken: 'ghu_FAKEaccess', refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null });
  const gh = fakeFetch(handler);
  return { user, gh, snapshotDir, provider: createRealGitHubProvider({ config, store, clock, fetch: gh.fetch }) };
}

const direct: Handler = (req) => (req.url.pathname.includes('/tarball/') ? new Response(tarball, { status: 200 }) : json({}, 404));

/** Runs `fn` with a restrictive umask when this process may change it. */
async function withUmask<T>(mask: number, fn: () => Promise<T>): Promise<T> {
  let previous: number | null = null;
  try {
    previous = process.umask(mask);
  } catch {
    previous = null; // worker threads cannot change the umask; the modes are then checked under the default one
  }
  try {
    return await fn();
  } finally {
    if (previous !== null) process.umask(previous);
  }
}

describe('snapshot hand-off to the lab worker', () => {
  it('stays private to the website account by default', async () => {
    const { provider, user, snapshotDir } = setup(direct);
    const { snapshotId } = await provider.prepareSnapshot(user.id, REPO, SHA1);
    expect(fs.statSync(snapshotDir).mode & 0o7777).toBe(0o700);
    expect(fs.statSync(path.join(snapshotDir, `${snapshotId}.tar.gz`)).mode & 0o777).toBe(0o600);
  });

  it('with SNAPSHOT_SHARED_GROUP, a new directory is setgid 2750 and archives are 0640, whatever the umask', async () => {
    const { provider, user, snapshotDir } = setup(direct, { sharedGroup: true });
    const { snapshotId } = await withUmask(0o077, () => provider.prepareSnapshot(user.id, REPO, SHA1));
    expect(fs.statSync(snapshotDir).mode & 0o7777).toBe(0o2750);
    expect(fs.statSync(path.join(snapshotDir, `${snapshotId}.tar.gz`)).mode & 0o777).toBe(0o640);
  });

  it('with SNAPSHOT_SHARED_GROUP, an existing directory keeps the mode the operator gave it', async () => {
    const snapshotDir = path.join(tempDir('bf-snap'), 'snapshots');
    fs.mkdirSync(snapshotDir, { mode: 0o750 });
    fs.chmodSync(snapshotDir, 0o2750);
    const { provider, user } = setup(direct, { sharedGroup: true, snapshotDir });
    const { snapshotId } = await provider.prepareSnapshot(user.id, REPO, SHA1);
    expect(fs.statSync(snapshotDir).mode & 0o7777).toBe(0o2750);
    expect(fs.statSync(path.join(snapshotDir, `${snapshotId}.tar.gz`)).mode & 0o777).toBe(0o640);
  });

  it('SNAPSHOT_SHARED_GROUP is off unless set, and must be true or false', () => {
    expect(loadAppConfig({}).snapshotSharedGroup).toBe(false);
    expect(loadAppConfig({ SNAPSHOT_SHARED_GROUP: 'true' }).snapshotSharedGroup).toBe(true);
    expect(loadAppConfig({ SNAPSHOT_SHARED_GROUP: '0' }).snapshotSharedGroup).toBe(false);
    expect(() => loadAppConfig({ SNAPSHOT_SHARED_GROUP: 'yes please' })).toThrow(ConfigError);
  });
});

describe('snapshot download redirects', () => {
  it('refuses a redirect from HTTPS down to HTTP even when a plain-HTTP API base is configured', async () => {
    const handler: Handler = (req) => {
      if (req.url.protocol === 'http:' && req.url.pathname.includes('/tarball/')) {
        return new Response(null, { status: 302, headers: { location: 'https://codeload.example.net/a' } });
      }
      if (req.url.href === 'https://codeload.example.net/a') return new Response(null, { status: 302, headers: { location: 'http://codeload.example.net/b' } });
      return new Response(tarball, { status: 200 });
    };
    const { provider, user, gh } = setup(handler, { apiBaseUrl: 'http://127.0.0.1:9' });
    await expect(provider.prepareSnapshot(user.id, REPO, SHA1)).rejects.toMatchObject({ code: 'github_unavailable' });
    expect(gh.calls.map((c) => c.url.protocol)).toEqual(['http:', 'https:']);
  });

  it('still follows plain-HTTP redirects between local stub servers', async () => {
    const handler: Handler = (req) => {
      if (req.url.pathname.includes('/tarball/')) return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:10/archive' } });
      return new Response(tarball, { status: 200 });
    };
    const { provider, user } = setup(handler, { apiBaseUrl: 'http://127.0.0.1:9' });
    await expect(provider.prepareSnapshot(user.id, REPO, SHA1)).resolves.toMatchObject({ snapshotId: expect.any(String) });
  });
});
