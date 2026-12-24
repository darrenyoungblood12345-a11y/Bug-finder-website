import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadAppConfig } from '../../src/config.ts';

const LIVE = {
  APP_MODE: 'live',
  PUBLIC_BASE_URL: 'https://bugs.example.com',
  SESSION_SECRET: 'example-session-secret-not-real-0123456789abcdef',
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  GITHUB_APP_SLUG: 'example-app',
  GITHUB_CLIENT_ID: 'example-client-id',
  GITHUB_CLIENT_SECRET: 'example-client-secret-not-real',
  LAB_URL: 'http://lab.example.com',
  LAB_SHARED_SECRET: 'example-shared-secret-not-real-0000000000',
  ALLOWED_GITHUB_LOGINS: 'example-dev',
};

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bf-placement-'));

function load(dataDir: string, snapshotDir: string | undefined, shared = 'true') {
  return loadAppConfig({ ...LIVE, DATA_DIR: dataDir, SNAPSHOT_DIR: snapshotDir, SNAPSHOT_SHARED_GROUP: shared });
}

function expectRefused(dataDir: string, snapshotDir: string | undefined): void {
  expect(() => load(dataDir, snapshotDir), String(snapshotDir)).toThrow(ConfigError);
  expect(() => load(dataDir, snapshotDir), String(snapshotDir)).toThrow(/SNAPSHOT_SHARED_GROUP.*SNAPSHOT_DIR to a directory of its own that is outside DATA_DIR/);
  expect(load(dataDir, snapshotDir, 'false').snapshotSharedGroup).toBe(false);
}

describe('SNAPSHOT_DIR with SNAPSHOT_SHARED_GROUP in live mode', () => {
  it('is refused when it is, lies in or contains DATA_DIR, before and after the directories exist', () => {
    const root = tempRoot();
    const dataDir = path.join(root, 'site', 'data');
    const overlapping = [undefined, dataDir, `${dataDir}/`, path.join(dataDir, 'a', 'b'), path.join(root, 'site'), root, '/'];
    for (const dir of overlapping) expectRefused(dataDir, dir);
    fs.mkdirSync(path.join(dataDir, 'snapshots'), { recursive: true });
    for (const dir of overlapping) expectRefused(dataDir, dir);
  });

  it('is refused when a link leads to such a place, also before DATA_DIR exists', () => {
    const root = tempRoot();
    const dataDir = path.join(root, 'site', 'data');
    const links = { same: 'site/data', inside: 'site/data/snapshots', above: 'site' };
    for (const [name, target] of Object.entries(links)) fs.symlinkSync(target, path.join(root, name));
    for (const name of Object.keys(links)) expectRefused(dataDir, path.join(root, name));
    expectRefused(dataDir, path.join(root, 'above', 'data', 'new'));
    fs.mkdirSync(path.join(dataDir, 'snapshots'), { recursive: true });
    for (const name of Object.keys(links)) expectRefused(dataDir, path.join(root, name));
    expectRefused(path.join(root, 'same'), dataDir);
  });

  it('is accepted beside DATA_DIR, also when the names start alike', () => {
    const root = tempRoot();
    const dataDir = path.join(root, 'data');
    for (const name of ['snapshots', 'data-snapshots', '..data']) {
      expect(load(dataDir, path.join(root, name))).toMatchObject({ snapshotDir: path.join(root, name), snapshotSharedGroup: true });
    }
  });

  it('with a link that leads to itself is answered, not followed forever', () => {
    const root = tempRoot();
    fs.symlinkSync('loop', path.join(root, 'loop'));
    expect(load(path.join(root, 'data'), path.join(root, 'loop', 'snapshots')).snapshotSharedGroup).toBe(true);
  });
});

describe('directory permissions with SNAPSHOT_SHARED_GROUP in live mode', () => {
  const isRoot = process.getuid?.() === 0;

  /** Refused with the setting on, accepted with it off, and never changed by the check. */
  function expectRefusedFor(dataDir: string, snapshotDir: string, message: RegExp): void {
    expect(() => load(dataDir, snapshotDir)).toThrow(ConfigError);
    expect(() => load(dataDir, snapshotDir)).toThrow(message);
    expect(load(dataDir, snapshotDir, 'false').snapshotSharedGroup).toBe(false);
  }

  it('refuses a data directory that others have any access to, and leaves its mode alone', () => {
    const root = tempRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    for (const mode of [0o750, 0o755, 0o710, 0o701, 0o704, 0o2750]) {
      fs.chmodSync(dataDir, mode);
      expectRefusedFor(dataDir, path.join(root, 'snapshots'), /data, which holds the website's data, has mode 7\d\d: make it private .*chmod 700/);
      expect(fs.statSync(dataDir).mode & 0o7777).toBe(mode);
    }
    fs.chmodSync(dataDir, 0o700);
    expect(load(dataDir, path.join(root, 'snapshots')).snapshotSharedGroup).toBe(true);
  });

  it('refuses when the database file is a link into a directory others have access to', () => {
    const root = tempRoot();
    for (const [name, mode] of [['data', 0o700], ['db', 0o755]] as const) {
      fs.mkdirSync(path.join(root, name));
      fs.chmodSync(path.join(root, name), mode);
    }
    fs.symlinkSync('../db/app.db', path.join(root, 'data', 'app.db'));
    expectRefusedFor(path.join(root, 'data'), path.join(root, 'snapshots'), /db, which holds the website's data, has mode 755/);
  });

  it('refuses a snapshot directory whose parent others can write to, unless the sticky bit protects its entries', () => {
    const parent = path.join(tempRoot(), 'parent');
    const dataDir = path.join(tempRoot(), 'data');
    fs.mkdirSync(parent);
    for (const mode of [0o770, 0o775, 0o757]) {
      fs.chmodSync(parent, mode);
      expectRefusedFor(dataDir, path.join(parent, 'snapshots'), /parent is writable by its group or by everyone/);
      // The first directory that exists is the one that decides about missing parents.
      expectRefusedFor(dataDir, path.join(parent, 'new', 'snapshots'), /parent is writable by its group or by everyone/);
    }
    for (const mode of [0o755, 0o750, 0o1777]) {
      fs.chmodSync(parent, mode);
      expect(load(dataDir, path.join(parent, 'snapshots')).snapshotSharedGroup).toBe(true);
    }
  });

  it.skipIf(!isRoot)('refuses a snapshot directory, or a parent of it, that belongs to another account (needs root)', () => {
    const root = tempRoot();
    const parent = path.join(root, 'parent');
    const snapshotDir = path.join(parent, 'snapshots');
    fs.mkdirSync(snapshotDir, { recursive: true });
    fs.chownSync(parent, 12002, 12002);
    expectRefusedFor(path.join(root, 'data'), snapshotDir, /parent belongs to another account/);
    fs.chownSync(parent, 0, 0);
    expect(load(path.join(root, 'data'), snapshotDir).snapshotSharedGroup).toBe(true);
    fs.chownSync(snapshotDir, 12002, 12002);
    expectRefusedFor(path.join(root, 'data'), snapshotDir, /snapshots belongs to another account/);
  });

  it('refuses a snapshot directory that is itself a link, and accepts one below a link', () => {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, 'volume', 'snapshots'), { recursive: true });
    fs.chmodSync(path.join(root, 'volume'), 0o755); // whatever the umask here
    fs.symlinkSync('volume/snapshots', path.join(root, 'link'));
    fs.symlinkSync('volume', path.join(root, 'mounted'));
    expectRefusedFor(path.join(root, 'data'), path.join(root, 'link'), /link is a link or not a directory/);
    expect(load(path.join(root, 'data'), path.join(root, 'mounted', 'snapshots')).snapshotSharedGroup).toBe(true);
  });

  it('checks none of this in fixture mode, which writes no snapshots', () => {
    const root = tempRoot();
    fs.chmodSync(root, 0o777);
    expect(loadAppConfig({ DATA_DIR: root, SNAPSHOT_SHARED_GROUP: 'true' }).snapshotSharedGroup).toBe(true);
  });
});
