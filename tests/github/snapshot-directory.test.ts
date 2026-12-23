import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { WriteEntry, create } from 'tar';
import { beforeAll, describe, expect, it } from 'vitest';
import { LabUnavailableError } from '../../src/core/errors.ts';
import { createRealGitHubProvider } from '../../src/github/real.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import { extractSnapshot } from '../../src/lab/snapshots.ts';
import { C1, COOKIE, cookieResult, scriptedLab, service, token, world } from '../reviews/helpers.ts';
import type { ScriptedLab, World } from '../reviews/helpers.ts';
import { fakeFetch, json, tempDir, testConfig } from './helpers.ts';

/** What GitHub sends for the commit: the same bytes for whoever asks. */
let tarball: Buffer;
beforeAll(async () => {
  const file = path.join(tempDir('bf-tar'), 'commit.tar.gz');
  await create({ file, gzip: true, preservePaths: true }, [new WriteEntry({ path: 'owner-repo-abc/', type: 'Directory' }), new WriteEntry({ path: 'owner-repo-abc/server.js' }, 'console.log(1)\n')]);
  tarball = fs.readFileSync(file);
});

/** A website with a database of its own (or restarted on that of `w`), which writes its snapshots into `snapshotDir`. */
function website(snapshotDir: string, options: { w?: World; lab?: ScriptedLab; sharedGroup?: boolean } = {}) {
  const w = options.w ?? world();
  const config = { ...testConfig({ mode: 'live', snapshotDir, approveAnyRepo: true, approvedRepos: [], allowedLogins: ['example-dev'] }), snapshotSharedGroup: options.sharedGroup };
  const user = w.store.upsertGitHubUser({ githubUserId: 7, login: 'example-dev', displayName: 'Example' });
  createTokenVault({ config, store: w.store, clock: w.clock }).save(user.id, { accessToken: 'ghu_FAKEaccess', refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null });
  const gh = fakeFetch((req) => (req.url.pathname.includes('/tarball/') ? new Response(new Uint8Array(tarball)) : json({}, 404)));
  const real = createRealGitHubProvider({ config, store: w.store, clock: w.clock, fetch: gh.fetch });
  const sharing: Promise<void>[] = [];
  Object.assign(w.github, {
    prepareSnapshot: (_userId: string, repo: Parameters<typeof real.prepareSnapshot>[1], sha: string) => real.prepareSnapshot(user.id, repo, sha),
    discardSnapshot: real.discardSnapshot,
    listSnapshots: real.listSnapshots,
    shareSnapshot: (snapshotId: string) => {
      const task = real.shareSnapshot!(snapshotId);
      sharing.push(task);
      return task;
    },
  });
  const lab = options.lab ?? scriptedLab();
  const reviews = service(w, lab);
  const start = async () => {
    lab.nextResults = [cookieResult('pass')];
    return (await reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
  };
  const prepare = async () => (await w.github.prepareSnapshot(w.alex.id, { id: w.shop.repoId, fullName: w.shop.repoFullName, private: false, defaultBranch: 'main', installationId: null }, C1)).snapshotId;
  return { w, lab, reviews, start, prepare, sharing };
}

const archives = (dir: string): string[] => fs.readdirSync(dir).sort();
const archive = (snapshotId: string): string => `${snapshotId}.tar.gz`;

async function contentOf(snapshotDir: string, snapshotId: string): Promise<string> {
  const destDir = path.join(tempDir('bf-out'), 'app');
  await extractSnapshot({ snapshotDir, snapshotId, destDir });
  return fs.readFileSync(path.join(destDir, 'server.js'), 'utf8');
}

describe('one snapshot directory, used by two websites with a database each', () => {
  it('a review that ends on one website leaves the archive of a review of the same commit on the other', async () => {
    const dir = path.join(tempDir('bf-snap'), 'snapshots');
    const one = website(dir);
    const two = website(dir);
    const ending = await one.start();

    // The other website has written its archive and is waiting for the lab when the first review ends.
    const submit = two.lab.submit.bind(two.lab);
    two.lab.submit = async (request) => {
      expect((await one.reviews.syncRun(one.w.alex.id, ending.id))?.state).toBe('complete');
      return submit(request);
    };
    const queued = await two.start();
    expect(archives(dir)).toEqual([archive(queued.snapshotId)]);
    expect(await contentOf(dir, queued.snapshotId)).toBe('console.log(1)\n');

    expect((await two.reviews.syncRun(two.w.alex.id, queued.id))?.state).toBe('complete');
    expect(archives(dir)).toEqual([]);
  });

  it('two reviews of one commit on one website have an archive each', async () => {
    const dir = path.join(tempDir('bf-snap'), 'snapshots');
    const { reviews, start, w } = website(dir);
    const first = await start();
    const second = await start();
    expect(second.snapshotId).not.toBe(first.snapshotId);
    await reviews.syncRun(w.alex.id, first.id);
    expect(archives(dir)).toEqual([archive(second.snapshotId)]);
  });

  it('an archive from before they were unique is left alone, because its name does not say whose it is', async () => {
    const dir = path.join(tempDir('bf-snap'), 'snapshots');
    const { w, reviews, start, prepare } = website(dir);
    await prepare();
    const plain = createHash('sha256').update(tarball).digest('hex');
    fs.writeFileSync(path.join(dir, archive(plain)), tarball);
    expect(archives(dir)).toHaveLength(2);
    await w.github.discardSnapshot(plain);
    reviews.recover!();
    await start();
    expect(archives(dir)).toContain(archive(plain));
    expect(archives(dir)).toHaveLength(2);
  });
});

describe('snapshot archives that a crash left behind', () => {
  it('are removed at the next start, except those of active reviews and of other websites', async () => {
    const dir = path.join(tempDir('bf-snap'), 'snapshots');
    const one = website(dir);
    const two = website(dir);
    const others = await two.prepare();
    // Written, but the review was not recorded any more.
    await one.prepare();
    const active = await one.start();
    // The review ended, but its archive was not removed any more.
    const discard = one.w.github.discardSnapshot;
    one.w.github.discardSnapshot = async () => {
      throw new Error('stopped');
    };
    const ended = await one.start();
    expect((await one.reviews.syncRun(one.w.alex.id, ended.id))?.state).toBe('complete');
    expect(archives(dir)).toHaveLength(4);

    one.w.github.discardSnapshot = discard;
    const restarted = service(one.w, one.lab);
    restarted.recover!();
    // A preparation waits for the removals that are under way.
    const next = (await restarted.startReview(one.w.alex, one.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    expect(archives(dir)).toEqual([others, active.snapshotId, next.snapshotId].map(archive).sort());
    expect(one.w.store.listSnapshotArchives()).toEqual([active.snapshotId, next.snapshotId]);
  });
});

describe('SNAPSHOT_SHARED_GROUP turned on while reviews are waiting for the lab', () => {
  const modeOf = (dir: string, snapshotId: string) => fs.statSync(path.join(dir, archive(snapshotId))).mode & 0o777;

  it('the restarted website opens the archives of those reviews, and no others', async () => {
    const dir = path.join(tempDir('bf-snap'), 'snapshots');
    const before = website(dir);
    const queued = await before.start();
    const others = await website(dir).prepare();
    expect([modeOf(dir, queued.snapshotId), modeOf(dir, others)]).toEqual([0o600, 0o600]);

    const after = website(dir, { w: before.w, lab: before.lab, sharedGroup: true });
    after.reviews.recover!();
    await Promise.all(after.sharing);
    expect([modeOf(dir, queued.snapshotId), modeOf(dir, others)]).toEqual([0o640, 0o600]);
    expect(fs.statSync(dir).mode & 0o7777).toBe(0o2750);
  });

  it('a review that is submitted again has a readable archive before the lab gets the job', async () => {
    const dir = path.join(tempDir('bf-snap'), 'snapshots');
    const before = website(dir);
    const submit = before.lab.submit.bind(before.lab);
    before.lab.submit = async () => {
      throw new LabUnavailableError();
    };
    const waiting = await before.start();
    expect(waiting.labJobId).toBeNull();

    const after = website(dir, { w: before.w, lab: before.lab, sharedGroup: true });
    const seen: number[] = [];
    before.lab.submit = async (request) => {
      seen.push(modeOf(dir, request.source.snapshot_id));
      return submit(request);
    };
    expect((await after.reviews.syncRun(before.w.alex.id, waiting.id))?.state).toBe('complete');
    expect(seen).toEqual([0o640]);
  });

  it('an archive that cannot be opened does not stop the website or the review', async () => {
    const dir = path.join(tempDir('bf-snap'), 'snapshots');
    const { w, lab, reviews, start } = website(dir, { sharedGroup: true });
    const submit = lab.submit.bind(lab);
    lab.submit = async () => {
      throw new LabUnavailableError();
    };
    const waiting = await start();
    w.github.shareSnapshot = async () => {
      throw new Error('not permitted');
    };
    expect(() => reviews.recover!()).not.toThrow();
    lab.submit = submit;
    expect((await reviews.syncRun(w.alex.id, waiting.id))?.state).toBe('complete');
  });
});

describe('what makes an archive unique', () => {
  it('stands behind the bytes from GitHub, and any gzip reader takes it', async () => {
    const dir = path.join(tempDir('bf-snap'), 'snapshots');
    const id = await website(dir).prepare();
    const bytes = fs.readFileSync(path.join(dir, archive(id)));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(id);
    expect(bytes.subarray(0, tarball.length).equals(tarball)).toBe(true);
    expect(gunzipSync(bytes).equals(gunzipSync(tarball))).toBe(true);
  });
});
