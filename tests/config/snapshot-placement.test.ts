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
