import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeServices, silentLogger } from '../../src/compose.ts';
import type { RepoRef } from '../../src/core/ports.ts';
import { createRealGitHubProvider } from '../../src/github/real.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import { fakeFetch, memoryStore, tempDir, testConfig } from './helpers.ts';

const SHA1 = '1'.repeat(40);
const REPO: RepoRef = { id: 11, fullName: 'example-org/approved-repo', private: true, defaultBranch: 'main', installationId: 1 };
const TOKENS = { accessToken: 'ghu_FAKE', refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null };
const REFUSED = { name: 'ConfigError', message: expect.stringMatching(/SNAPSHOT_SHARED_GROUP.*SNAPSHOT_DIR.*DATA_DIR/) };

const mode = (dir: string) => fs.statSync(dir).mode & 0o7777;
const answer = () => fakeFetch(() => new Response(Buffer.from('x'))).fetch;

/** Starts the website on a configuration built by hand, as the start-up check would refuse it, and prepares one snapshot. */
async function snapshotWith(paths: { dataDir: string; snapshotDir: string; databasePath?: string }, options: { shared?: boolean; beforeSnapshot?: () => void } = {}): Promise<unknown> {
  const base = testConfig();
  const config = {
    ...base,
    databasePath: path.join(paths.dataDir, 'app.db'),
    ...paths,
    snapshotSharedGroup: options.shared ?? true,
    lab: { ...base.lab, url: 'http://127.0.0.1:9', sharedSecret: 'x'.repeat(32) },
  };
  const services = composeServices(config, { logger: silentLogger, fetch: answer() });
  try {
    const user = services.store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'E' });
    createTokenVault({ config, store: services.store }).save(user.id, TOKENS);
    options.beforeSnapshot?.();
    return await services.github.prepareSnapshot(user.id, REPO, SHA1).catch((err: unknown) => err);
  } finally {
    await services.close();
  }
}

describe('SNAPSHOT_SHARED_GROUP never opens the data directory to the group', () => {
  it('when the snapshot directory is the data directory', async () => {
    const dataDir = path.join(tempDir('bf-data'), 'data');
    expect(await snapshotWith({ dataDir, snapshotDir: dataDir })).toMatchObject(REFUSED);
    expect(mode(dataDir)).toBe(0o700);
  });

  it('when the snapshot directory is inside the data directory, new or existing', async () => {
    const dataDir = path.join(tempDir('bf-data'), 'data');
    const snapshotDir = path.join(dataDir, 'snapshots');
    expect(await snapshotWith({ dataDir, snapshotDir })).toMatchObject(REFUSED);
    expect(fs.existsSync(snapshotDir)).toBe(false);
    fs.mkdirSync(snapshotDir, { mode: 0o700 });
    expect(await snapshotWith({ dataDir, snapshotDir })).toMatchObject(REFUSED);
    expect(mode(snapshotDir)).toBe(0o700);
    expect(mode(dataDir)).toBe(0o700);
  });

  it('when the snapshot directory contains the data directory', async () => {
    const parent = path.join(tempDir('bf-data'), 'site');
    const dataDir = path.join(parent, 'state', 'data');
    expect(await snapshotWith({ dataDir, snapshotDir: parent })).toMatchObject(REFUSED);
    for (const dir of [parent, path.join(parent, 'state'), dataDir]) expect(mode(dir)).toBe(0o700);
  });

  it('when only the database file is in or below the snapshot directory', async () => {
    const root = tempDir('bf-data');
    const snapshotDir = path.join(root, 'site');
    fs.mkdirSync(path.join(snapshotDir, 'db'), { recursive: true, mode: 0o700 });
    for (const databasePath of [path.join(snapshotDir, 'app.db'), path.join(snapshotDir, 'db', 'app.db')]) {
      expect(await snapshotWith({ dataDir: path.join(root, 'data'), snapshotDir, databasePath })).toMatchObject(REFUSED);
      expect(mode(snapshotDir)).toBe(0o700);
    }
  });

  it.each(['', 'data', 'data/snapshots'])('when the snapshot directory is a link that leads to "site/%s"', async (leadsTo) => {
    const root = tempDir('bf-data');
    const site = path.join(root, 'site');
    const dataDir = path.join(site, 'data');
    fs.mkdirSync(path.join(dataDir, 'snapshots'), { recursive: true, mode: 0o700 });
    const snapshotDir = path.join(root, 'link');
    fs.symlinkSync(path.join(site, leadsTo), snapshotDir);
    expect(await snapshotWith({ dataDir, snapshotDir })).toMatchObject(REFUSED);
    for (const dir of [site, dataDir, path.join(dataDir, 'snapshots')]) expect(mode(dir)).toBe(0o700);
  });

  it('when the data directory itself is reached through a link', async () => {
    const root = tempDir('bf-data');
    const real = path.join(root, 'real');
    fs.mkdirSync(real, { mode: 0o700 });
    fs.symlinkSync(real, path.join(root, 'data'));
    expect(await snapshotWith({ dataDir: path.join(root, 'data'), snapshotDir: real })).toMatchObject(REFUSED);
    expect(mode(real)).toBe(0o700);
  });

  it('when the snapshot directory is replaced by a link while the website runs', async () => {
    const root = tempDir('bf-data');
    const dataDir = path.join(root, 'data');
    const snapshotDir = path.join(root, 'snapshots');
    expect(await snapshotWith({ dataDir, snapshotDir }, { beforeSnapshot: () => fs.symlinkSync(dataDir, snapshotDir) })).toMatchObject(REFUSED);
    expect(mode(dataDir)).toBe(0o700);
  });

  it('when a missing parent of the snapshot directory is, or would contain, the data directory', async () => {
    for (const [data, snapshots] of [['site/data', 'site/shared/snapshots'], ['site', 'site/shared/snapshots']] as const) {
      const root = tempDir('bf-data');
      const { store, clock } = memoryStore();
      // The provider alone: nothing has made the data directory yet.
      const config = { ...testConfig({ snapshotDir: path.join(root, snapshots) }), dataDir: path.join(root, data), databasePath: path.join(root, data, 'app.db'), snapshotSharedGroup: true };
      const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'E' });
      createTokenVault({ config, store, clock }).save(user.id, TOKENS);
      const provider = createRealGitHubProvider({ config, store, clock, fetch: answer() });
      await expect(provider.prepareSnapshot(user.id, REPO, SHA1)).rejects.toMatchObject(REFUSED);
      expect(fs.readdirSync(root)).toEqual([]);
    }
  });

  it('and a snapshot directory beside the data directory is still shared, without opening their common parent', async () => {
    const site = path.join(tempDir('bf-data'), 'site');
    const dataDir = path.join(site, 'data');
    const snapshotDir = path.join(site, 'shared', 'snapshots');
    expect(await snapshotWith({ dataDir, snapshotDir })).toMatchObject({ snapshotId: expect.any(String) });
    expect([site, dataDir, path.join(site, 'shared'), snapshotDir].map(mode)).toEqual([0o700, 0o700, 0o2750, 0o2750]);
  });

  it('and with the setting off the default place inside the data directory works and stays private', async () => {
    const dataDir = path.join(tempDir('bf-data'), 'data');
    const snapshotDir = path.join(dataDir, 'snapshots');
    expect(await snapshotWith({ dataDir, snapshotDir }, { shared: false })).toMatchObject({ snapshotId: expect.any(String) });
    expect([dataDir, snapshotDir].map(mode)).toEqual([0o700, 0o700]);
  });
});

/** Giving a directory to another account takes root; an ordinary user cannot set that up. */
const isRoot = process.getuid?.() === 0;
const OTHER_ACCOUNT = 12002;

describe('SNAPSHOT_SHARED_GROUP while another account changes directories', () => {
  afterEach(() => vi.restoreAllMocks());

  /**
   * Puts a link to the data directory in the place of `dir` at the worst moment: right before or
   * right after the website first opens it (or changes its mode by name).
   */
  function swapOnUse(dir: string, dataDir: string, moment: 'before' | 'after'): () => boolean {
    let swapped = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      fs.renameSync(dir, `${dir}.away`);
      fs.symlinkSync(dataDir, dir);
    };
    for (const name of ['open', 'chmod'] as const) {
      const original = fsPromises[name] as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fsPromises, name).mockImplementation((async (...args: unknown[]) => {
        if (args[0] !== dir) return original(...args);
        // A change by name has no "after": the check is already behind it.
        if (moment === 'before' || name === 'chmod') swap();
        const result = await original(...args);
        swap();
        return result;
      }) as never);
    }
    return () => swapped;
  }

  for (const moment of ['before', 'after'] as const) {
    for (const [what, snapshots, swappedDir, exists] of [
      ['an existing snapshot directory', 'snapshots', 'snapshots', true],
      ['a snapshot directory just created', 'snapshots', 'snapshots', false],
      ['a parent just created', 'shared/snapshots', 'shared', false],
    ] as const) {
      it(`leaves the data directory private when ${what} becomes a link to it ${moment} it is opened`, async () => {
        const root = tempDir('bf-data');
        const dataDir = path.join(root, 'data');
        const snapshotDir = path.join(root, snapshots);
        if (exists) fs.mkdirSync(snapshotDir, { mode: 0o700 });
        let swapped = () => false;
        const result = await snapshotWith({ dataDir, snapshotDir }, { beforeSnapshot: () => (swapped = swapOnUse(path.join(root, swappedDir), dataDir, moment)) });
        expect(swapped()).toBe(true);
        expect(mode(dataDir)).toBe(0o700);
        expect(result).toMatchObject({ name: 'ConfigError', message: expect.stringContaining('is a link or not a directory') });
        expect(fs.readdirSync(dataDir).filter((name) => !name.startsWith('app.db'))).toEqual([]);
      });
    }
  }

  it('refuses a snapshot directory that is a link, wherever it leads', async () => {
    const root = tempDir('bf-data');
    fs.mkdirSync(path.join(root, 'real'), { mode: 0o700 });
    fs.symlinkSync('real', path.join(root, 'snapshots'));
    expect(await snapshotWith({ dataDir: path.join(root, 'data'), snapshotDir: path.join(root, 'snapshots') })).toMatchObject({ name: 'ConfigError' });
    expect(mode(path.join(root, 'real'))).toBe(0o700);
  });

  it('refuses when the parent of the snapshot directory becomes writable by others', async () => {
    const parent = path.join(tempDir('bf-data'), 'parent');
    const snapshotDir = path.join(parent, 'snapshots');
    fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    const result = await snapshotWith({ dataDir: path.join(tempDir('bf-data'), 'data'), snapshotDir }, { beforeSnapshot: () => fs.chmodSync(parent, 0o770) });
    expect(result).toMatchObject({ name: 'ConfigError', message: expect.stringContaining(`${parent} is writable by its group`) });
    expect(mode(snapshotDir)).toBe(0o700);
  });

  it.skipIf(!isRoot)('refuses when the snapshot directory or its parent belongs to another account (needs root)', async () => {
    for (const owned of ['parent', 'parent/snapshots']) {
      const root = tempDir('bf-data');
      const snapshotDir = path.join(root, 'parent', 'snapshots');
      fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
      const result = await snapshotWith({ dataDir: path.join(root, 'data'), snapshotDir }, { beforeSnapshot: () => fs.chownSync(path.join(root, owned), OTHER_ACCOUNT, OTHER_ACCOUNT) });
      expect(result).toMatchObject({ name: 'ConfigError', message: expect.stringContaining(`${path.join(root, owned)} belongs to another account`) });
      expect(mode(snapshotDir)).toBe(0o700);
    }
  });

  it('refuses when the data directory, or the one that holds the database file, stops being private', async () => {
    for (const opened of ['data', 'db']) {
      const root = tempDir('bf-data');
      const snapshotDir = path.join(root, 'snapshots');
      for (const name of ['data', 'db']) fs.mkdirSync(path.join(root, name), { mode: 0o700 });
      const result = await snapshotWith(
        { dataDir: path.join(root, 'data'), databasePath: path.join(root, 'db', 'app.db'), snapshotDir },
        { beforeSnapshot: () => fs.chmodSync(path.join(root, opened), 0o750) },
      );
      expect(result).toMatchObject({ name: 'ConfigError', message: expect.stringMatching(new RegExp(`${opened}, which holds the website's data, has mode 750.*chmod 700`)) });
      expect(fs.existsSync(snapshotDir)).toBe(false);
      expect(mode(path.join(root, opened))).toBe(0o750);
    }
  });

  it('still prepares snapshots in a directory made by the install line of the README', async () => {
    const root = tempDir('bf-data');
    fs.chmodSync(root, 0o755);
    const snapshotDir = path.join(root, 'srv', 'snapshots');
    execFileSync('install', ['-d', '-m', '2750', snapshotDir]);
    expect(await snapshotWith({ dataDir: path.join(root, 'data'), snapshotDir })).toMatchObject({ snapshotId: expect.any(String) });
    expect(mode(snapshotDir)).toBe(0o2750);
  });

  it('still prepares two snapshots at once when the directories do not exist yet', async () => {
    const root = tempDir('bf-data');
    const { store, clock } = memoryStore();
    const snapshotDir = path.join(root, 'shared', 'deep', 'snapshots');
    const config = { ...testConfig({ snapshotDir }), dataDir: path.join(root, 'data'), snapshotSharedGroup: true };
    const user = store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'E' });
    createTokenVault({ config, store, clock }).save(user.id, TOKENS);
    const provider = createRealGitHubProvider({ config, store, clock, fetch: answer() });
    await Promise.all([1, 2, 3].map(() => provider.prepareSnapshot(user.id, REPO, SHA1)));
    expect(['shared', 'shared/deep', 'shared/deep/snapshots'].map((dir) => mode(path.join(root, dir)))).toEqual([0o2750, 0o2750, 0o2750]);
  });
});
