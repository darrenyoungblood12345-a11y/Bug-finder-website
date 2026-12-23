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

  it('with SNAPSHOT_SHARED_GROUP, a directory left private by an earlier run is opened to the group, and its old archives are not', async () => {
    const snapshotDir = path.join(tempDir('bf-snap'), 'snapshots');
    const before = setup(direct, { snapshotDir });
    await before.provider.prepareSnapshot(before.user.id, REPO, SHA1);
    expect(fs.statSync(snapshotDir).mode & 0o7777).toBe(0o700);
    const older = path.join(snapshotDir, `${'b'.repeat(64)}.tar.gz`);
    fs.writeFileSync(older, 'older archive', { mode: 0o600 });

    // The operator turns the setting on; the next review downloads the same commit again.
    const after = setup(direct, { sharedGroup: true, snapshotDir });
    const { snapshotId } = await after.provider.prepareSnapshot(after.user.id, REPO, SHA1);
    expect(fs.statSync(snapshotDir).mode & 0o7777).toBe(0o2750);
    expect(fs.statSync(path.join(snapshotDir, `${snapshotId}.tar.gz`)).mode & 0o777).toBe(0o640);
    expect(fs.statSync(older).mode & 0o777).toBe(0o600);
  });

  it('with SNAPSHOT_SHARED_GROUP, missing parent directories are created so that the group can pass through them', async () => {
    const root = tempDir('bf-snap');
    const snapshotDir = path.join(root, 'shared', 'bugfinder', 'snapshots');
    const { provider, user } = setup(direct, { sharedGroup: true, snapshotDir });
    await withUmask(0o077, () => provider.prepareSnapshot(user.id, REPO, SHA1));
    for (const dir of ['shared', 'shared/bugfinder', 'shared/bugfinder/snapshots']) {
      expect(fs.statSync(path.join(root, dir)).mode & 0o7777).toBe(0o2750);
    }
  });

  it('never has the archive under its final name with another mode, and leaves an existing directory alone when private', async () => {
    const snapshotDir = path.join(tempDir('bf-snap'), 'snapshots');
    fs.mkdirSync(snapshotDir);
    fs.chmodSync(snapshotDir, 0o710);
    const modesSeen: number[] = [];
    const slow: Handler = () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          // The download is under way: only the temporary file may exist, already with its final mode.
          const names = fs.readdirSync(snapshotDir);
          expect(names.every((name) => name.endsWith('.part'))).toBe(true);
          for (const name of names) modesSeen.push(fs.statSync(path.join(snapshotDir, name)).mode & 0o777);
          controller.enqueue(new Uint8Array(tarball));
          if (names.length > 0) controller.close();
        },
      });
      return new Response(body, { status: 200 });
    };
    const { provider, user } = setup(slow, { snapshotDir });
    const { snapshotId } = await withUmask(0o000, () => provider.prepareSnapshot(user.id, REPO, SHA1));
    expect(modesSeen.length).toBeGreaterThan(0);
    expect(new Set(modesSeen)).toEqual(new Set([0o600]));
    expect(fs.statSync(path.join(snapshotDir, `${snapshotId}.tar.gz`)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(snapshotDir).mode & 0o7777).toBe(0o710);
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

describe('archives written before SNAPSHOT_SHARED_GROUP was turned on', () => {
  const ID = 'b'.repeat(64);
  const mode = (file: string) => fs.lstatSync(file).mode & 0o7777;

  /** A private snapshot directory with one archive, and a provider with the setting on. */
  function turnedOn() {
    const snapshotDir = path.join(tempDir('bf-snap'), 'snapshots');
    fs.mkdirSync(snapshotDir, { mode: 0o700 });
    const file = path.join(snapshotDir, `${ID}.tar.gz`);
    fs.writeFileSync(file, 'queued archive', { mode: 0o600 });
    return { ...setup(direct, { sharedGroup: true, snapshotDir }), file };
  }

  it('are opened to the group of the directory, and so is the directory', async () => {
    const { provider, snapshotDir, file } = turnedOn();
    // Only root may hand a directory to any group; the other groups of this account do as well.
    const group = process.getuid?.() === 0 ? 54_321 : (process.getgroups?.().find((gid) => gid !== process.getgid?.()) ?? process.getgid!());
    fs.chownSync(snapshotDir, process.getuid!(), group);
    await provider.shareSnapshot!(ID);
    expect(mode(snapshotDir)).toBe(0o2750);
    expect(mode(file)).toBe(0o640);
    expect(fs.statSync(file).gid).toBe(group);
    expect(fs.readFileSync(file, 'utf8')).toBe('queued archive');
    await provider.shareSnapshot!(ID);
    expect(mode(file)).toBe(0o640);
  });

  it('stay private without the setting', async () => {
    const { snapshotDir, file } = turnedOn();
    await setup(direct, { snapshotDir }).provider.shareSnapshot!(ID);
    expect([mode(snapshotDir), mode(file)]).toEqual([0o700, 0o600]);
  });

  it('are left to the lab to report when they are gone, and nothing is created', async () => {
    const snapshotDir = path.join(tempDir('bf-snap'), 'snapshots');
    const { provider } = setup(direct, { sharedGroup: true, snapshotDir });
    await expect(provider.shareSnapshot!(ID)).resolves.toBeUndefined();
    await expect(provider.shareSnapshot!('../../etc/passwd')).resolves.toBeUndefined();
    expect(fs.existsSync(snapshotDir)).toBe(false);
  });

  it.each([
    ['a link to another file', (file: string, other: string) => fs.symlinkSync(other, file)],
    ['a second name of another file', (file: string, other: string) => fs.linkSync(other, file)],
    ['a directory', (file: string) => fs.mkdirSync(file, { mode: 0o700 })],
  ])('are not opened when the name is %s', async (_name, plant) => {
    const { provider, snapshotDir, file } = turnedOn();
    const other = path.join(path.dirname(snapshotDir), 'private');
    fs.writeFileSync(other, 'private', { mode: 0o600 });
    fs.rmSync(file);
    plant(file, other);
    const before = [mode(other), mode(file), mode(snapshotDir)];
    await expect(provider.shareSnapshot!(ID)).rejects.toThrow();
    expect([mode(other), mode(file), mode(snapshotDir)]).toEqual(before);
  });

  it.runIf(process.getuid?.() === 0)('are not opened when they belong to another account', async () => {
    const { provider, file } = turnedOn();
    fs.chownSync(file, 54_321, 54_321);
    await expect(provider.shareSnapshot!(ID)).rejects.toThrow();
    expect(mode(file)).toBe(0o600);
  });
});
