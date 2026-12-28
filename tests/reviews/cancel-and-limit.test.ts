import { describe, expect, it } from 'vitest';
import { LabRejectedError, LabUnavailableError, ReviewLimitError } from '../../src/core/errors.ts';
import type { CommitInfo, ReviewService } from '../../src/core/ports.ts';
import type { Project, Run, User } from '../../src/core/types.ts';
import { createReviewService } from '../../src/reviews/index.ts';
import { sinceReview } from '../../src/reviews/since-review.ts';
import { C1, C2, COOKIE, NOTES, cookieResult, quietLogger, scriptedLab, service, token, world } from './helpers.ts';
import type { Script } from './helpers.ts';

function setup() {
  const w = world();
  const lab = scriptedLab();
  const reviews = service(w, lab);
  const start = async (state: 'queued' | 'running' = 'queued', user: User = w.alex, project: Project = w.shop, commitSha = C1): Promise<Run> => {
    lab.nextScript = { kind: 'status', state };
    return (await reviews.startReview(user, project.id, { commitSha, checks: [COOKIE], requestToken: token() })).run;
  };
  return { w, lab, reviews, start };
}

const cancelled: Script = { kind: 'failed', failure: { code: 'cancelled', message: 'Cancelled.' } };

describe('cancelling a review', () => {
  it('ends a waiting review at once, without results, and drops its snapshot', async () => {
    const { w, lab, reviews, start } = setup();
    const run = await start();
    const after = await reviews.cancelReview(w.alex.id, run.id);
    expect(after).toMatchObject({ state: 'failed', failure: { code: 'cancelled' }, reconciled: true });
    expect(after?.cancelRequestedAt).not.toBeNull();
    expect(lab.cancels).toEqual([run.labJobId]);
    expect(w.github.discarded).toEqual([run.snapshotId]);
    expect(w.store.getRunReport(w.alex.id, run.id)?.checks).toEqual([]);
  });

  it('keeps a running review active until the lab has stopped it, and asks again with each sync', async () => {
    const { w, lab, reviews, start } = setup();
    const run = await start('running');
    expect(await reviews.cancelReview(w.alex.id, run.id)).toMatchObject({ state: 'running', failure: null });
    await reviews.syncActiveRuns();
    expect(lab.cancels).toHaveLength(2);
    lab.script.set(run.labJobId!, cancelled);
    await reviews.syncActiveRuns();
    expect(w.store.getRun(w.alex.id, run.id)).toMatchObject({ state: 'failed', failure: { code: 'cancelled' } });
  });

  it('keeps the results of a review that was finished first', async () => {
    const { w, lab, reviews, start } = setup();
    const run = await start('running');
    lab.script.set(run.labJobId!, { kind: 'complete', results: [cookieResult('fail')] });
    expect((await reviews.cancelReview(w.alex.id, run.id))?.state).toBe('complete');
    expect(w.store.listFindings(w.alex.id, w.shop.id, { status: 'open' })).toHaveLength(1);
  });

  it('does not take a review that is being cancelled for the check of a fix, or for the last review', async () => {
    const { w, lab, reviews, start } = setup();
    const first = await start('running');
    lab.script.set(first.labJobId!, { kind: 'complete', results: [cookieResult('fail')] });
    await reviews.syncActiveRuns();
    const finding = w.store.listFindings(w.alex.id, w.shop.id)[0]!;
    lab.nextScript = { kind: 'status', state: 'running' };
    const check = await reviews.checkFix(w.alex, finding.id, token());
    expect((await reviews.checkFix(w.alex, finding.id, token())).run.id).toBe(check.run.id);
    const newest = { sha: check.run.commitSha, summary: '', committedAt: '' } as CommitInfo;
    const last = () => sinceReview(w.store.listRuns(w.alex.id, w.shop.id), newest, (ids) => w.store.listRunOutcomes(w.alex.id, ids))?.review.id;
    expect(last()).toBe(check.run.id);

    expect((await reviews.cancelReview(w.alex.id, check.run.id))?.state).toBe('running');
    expect(last()).toBe(first.id);
    const again = await reviews.checkFix(w.alex, finding.id, token());
    expect(again.created).toBe(true);
    expect(again.run.id).not.toBe(check.run.id);
  });

  it('leaves findings as they are', async () => {
    const { w, lab, reviews, start } = setup();
    const first = await start('running');
    lab.script.set(first.labJobId!, { kind: 'complete', results: [cookieResult('fail')] });
    await reviews.syncActiveRuns();
    const second = await start('queued', w.alex, w.shop, C2);
    await reviews.cancelReview(w.alex.id, second.id);
    expect(w.store.listFindings(w.alex.id, w.shop.id).map((f) => f.status)).toEqual(['open']);
  });

  it('is for the owner only, and changes nothing about a review that is over', async () => {
    const { w, lab, reviews, start } = setup();
    const run = await start('running');
    expect(await reviews.cancelReview(w.blake.id, run.id)).toBeNull();
    expect(w.store.getRunUnscoped(run.id)?.cancelRequestedAt).toBeNull();
    lab.script.set(run.labJobId!, { kind: 'complete', results: [cookieResult('pass')] });
    await reviews.syncActiveRuns();
    expect(await reviews.cancelReview(w.alex.id, run.id)).toMatchObject({ state: 'complete', cancelRequestedAt: null });
    expect(lab.cancels).toEqual([]);
  });

  it('is kept while the lab is offline, also over a restart of the website', async () => {
    const { w, lab, reviews, start } = setup();
    const run = await start();
    lab.offline = true;
    expect(await reviews.cancelReview(w.alex.id, run.id)).toMatchObject({ state: 'queued', labUnreachableSince: expect.any(String), cancelRequestedAt: expect.any(String) });
    lab.offline = false;
    await service(w, lab).syncActiveRuns();
    expect(w.store.getRun(w.alex.id, run.id)?.failure?.code).toBe('cancelled');
  });

  it('is not lost when a sync that read the review before is still in progress', async () => {
    const { w, lab, reviews, start } = setup();
    const run = await start();
    const status = lab.status;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    lab.status = async (jobId) => {
      lab.status = status;
      await held;
      return status(jobId);
    };
    const slow = reviews.syncRun(w.alex.id, run.id);
    await Promise.resolve();
    const cancelling = reviews.cancelReview(w.alex.id, run.id);
    release();
    await slow;
    expect((await cancelling)?.failure?.code).toBe('cancelled');
  });

  it('ends a review whose submission was never confirmed: the lab gets the job and is told to stop it', async () => {
    const { w, lab, reviews } = setup();
    const submit = lab.submit;
    lab.submit = async () => Promise.reject(new LabUnavailableError());
    const { run } = await reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
    expect(run.labJobId).toBeNull();
    lab.submit = submit;
    lab.nextScript = { kind: 'status', state: 'queued' };
    expect((await reviews.cancelReview(w.alex.id, run.id))?.failure?.code).toBe('cancelled');
    expect(lab.cancels).toHaveLength(1);
  });

  it('says cancelled, and not refused or lost, when the lab has no such job', async () => {
    const { w, lab, reviews, start } = setup();
    const lost = await start();
    lab.script.set(lost.labJobId!, { kind: 'null' });
    expect((await reviews.cancelReview(w.alex.id, lost.id))?.failure?.code).toBe('cancelled');

    lab.submit = async () => Promise.reject(new LabUnavailableError());
    const { run } = await reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
    lab.submit = async () => Promise.reject(new LabRejectedError('check_not_allowed', 'no'));
    expect((await reviews.cancelReview(w.alex.id, run.id))?.failure?.code).toBe('cancelled');
  });

  it('follows the review as before with a worker that cannot cancel yet', async () => {
    const { w, lab, reviews, start } = setup();
    const run = await start('running');
    lab.cancel = async () => null;
    expect((await reviews.cancelReview(w.alex.id, run.id))?.state).toBe('running');
    lab.script.set(run.labJobId!, { kind: 'complete', results: [cookieResult('pass')] });
    await reviews.syncActiveRuns();
    expect(w.store.getRun(w.alex.id, run.id)?.state).toBe('complete');
  });
});

describe('place in line', () => {
  it('shows what the lab said last, and nothing once the review has started or ended', async () => {
    const { w, lab, reviews, start } = setup();
    const run = await start();
    const status = lab.status;
    lab.status = async (jobId) => ({ ...(await status(jobId))!, jobs_ahead: 2 });
    expect((await reviews.syncRun(w.alex.id, run.id))?.jobsAhead).toBe(2);
    lab.status = status;
    lab.script.set(run.labJobId!, { kind: 'status', state: 'running' });
    expect((await reviews.syncRun(w.alex.id, run.id))?.jobsAhead).toBeNull();
  });
});

describe('the limit on reviews per user', () => {
  const startAs = (reviews: ReviewService, user: User, project: Project) => reviews.startReview(user, project.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });

  it('takes three by default, over all projects, and refuses the next before anything is asked or downloaded', async () => {
    const { w, reviews, start } = setup();
    await start('running');
    await start('queued');
    await start('queued');
    const before = { ...w.github.calls };
    await expect(startAs(reviews, w.alex, w.notes)).rejects.toBeInstanceOf(ReviewLimitError);
    expect(w.github.calls).toEqual(before);
    expect(w.store.listRuns(w.alex.id, w.notes.id)).toEqual([]);
    expect(reviews.activeReviews(w.alex.id)).toMatchObject({ limit: 3, runs: [{}, {}, {}] });
  });

  it('does not count the reviews of another user', async () => {
    const { w, reviews, start } = setup();
    for (let i = 0; i < 3; i++) await start();
    expect((await start('queued', w.blake, w.blakeShop)).state).toBe('queued');
    expect(reviews.activeReviews(w.blake.id).runs).toHaveLength(1);
  });

  it('holds when many requests come at once', async () => {
    const { w, lab, reviews } = setup();
    const answers = await Promise.allSettled(
      Array.from({ length: 300 }, () => {
        lab.nextScript = { kind: 'status', state: 'queued' };
        return startAs(reviews, w.alex, w.shop);
      }),
    );
    expect(answers.filter((a) => a.status === 'fulfilled')).toHaveLength(3);
    expect(answers.filter((a) => a.status === 'rejected' && a.reason instanceof ReviewLimitError)).toHaveLength(297);
    expect(w.github.calls.prepareSnapshot).toBe(3);
  });

  it('holds against a review another website process recorded meanwhile, and drops the snapshot', async () => {
    const { w, lab } = setup();
    const one = createReviewService({ store: w.store, github: w.github, lab, mode: 'fixture', maxActivePerUser: 1, clock: w.clock, logger: quietLogger });
    const other = createReviewService({ store: w.store, github: w.github, lab, mode: 'fixture', maxActivePerUser: 1, clock: w.clock, logger: quietLogger });
    const prepare = w.github.prepareSnapshot;
    w.github.prepareSnapshot = async (...args) => {
      w.github.prepareSnapshot = prepare;
      lab.nextScript = { kind: 'status', state: 'queued' };
      await other.startReview(w.alex, w.notes.id, { commitSha: NOTES.commits[0]!.sha, checks: [COOKIE], requestToken: token() });
      return prepare.call(w.github, ...args);
    };
    await expect(startAs(one, w.alex, w.shop)).rejects.toBeInstanceOf(ReviewLimitError);
    expect(w.store.listActiveRuns()).toHaveLength(1);
    expect(w.github.discarded).toHaveLength(1);
  });

  it('answers a repeated request with its review, also at the limit', async () => {
    const { w, lab, reviews, start } = setup();
    await start();
    await start();
    const input = { commitSha: C1, checks: [COOKIE], requestToken: token() };
    lab.nextScript = { kind: 'status', state: 'queued' };
    const third = await reviews.startReview(w.alex, w.shop.id, input);
    expect(await reviews.startReview(w.alex, w.shop.id, input)).toMatchObject({ created: false, run: { id: third.run.id } });
  });

  it('has room again after a cancellation, and after a start that failed', async () => {
    const { w, lab, reviews, start } = setup();
    const first = await start();
    await start();
    w.github.revoked = true;
    await expect(startAs(reviews, w.alex, w.shop)).rejects.toThrow();
    w.github.revoked = false;
    await start();
    await expect(start()).rejects.toBeInstanceOf(ReviewLimitError);
    await reviews.cancelReview(w.alex.id, first.id);
    lab.nextScript = { kind: 'status', state: 'queued' };
    expect((await start()).state).toBe('queued');
  });
});
