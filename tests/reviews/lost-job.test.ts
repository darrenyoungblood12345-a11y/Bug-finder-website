import { describe, expect, it } from 'vitest';
import { fixtureSnapshotId } from '../../fixtures/manifest.ts';
import type { ReviewService } from '../../src/core/ports.ts';
import type { Run } from '../../src/core/types.ts';
import { labWaitNotes } from '../../src/reviews/lab-wait.ts';
import { C1, COOKIE, SHOP, cookieResult, scriptedLab, service, token, world } from './helpers.ts';
import type { Script } from './helpers.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const COMPLETE: Script = { kind: 'complete', results: [cookieResult('fail')] };

/** A review the lab took, and whose job it does not know from the first question on. */
async function forgotten() {
  const w = world();
  const lab = scriptedLab();
  const reviews = service(w, lab);
  lab.nextScript = { kind: 'null' };
  const { run } = await reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
  const sync = async (by: ReviewService = reviews): Promise<Run> => (await by.syncRun(w.alex.id, run.id))!;
  return { w, lab, run, sync, answer: (script: Script) => lab.script.set(run.labJobId!, script) };
}

describe('a job that the lab took and then does not know', () => {
  it('may come back: the run waits with its snapshot, and gets the results', async () => {
    const { w, lab, run, sync, answer } = await forgotten();
    const since = w.clock.now().toISOString();
    expect(await sync()).toMatchObject({ state: 'queued', failure: null, labJobId: run.labJobId, labJobMissingSince: since, labUnreachableSince: null });
    w.clock.advance(23 * HOUR);
    expect(await sync()).toMatchObject({ state: 'queued', labJobMissingSince: since });
    expect(w.github.discarded).toEqual([]);

    answer(COMPLETE);
    expect(await sync()).toMatchObject({ state: 'complete', labJobId: run.labJobId, labJobMissingSince: null });
    expect(w.store.getRunReport(w.alex.id, run.id)?.checks).toHaveLength(1);
    expect(lab.submits).toBe(1);
  });

  it('ends the run after 24 hours, and releases the snapshot', async () => {
    const { w, sync } = await forgotten();
    await sync();
    w.clock.advance(24 * HOUR - 1);
    expect((await sync()).state).toBe('queued');
    w.clock.advance(1);
    expect(await sync()).toMatchObject({ state: 'failed', failure: { code: 'lab_lost_job', message: expect.stringContaining('24 hours') }, labJobMissingSince: null });
    expect(w.github.discarded).toEqual([fixtureSnapshotId(SHOP.fullName, C1)]);
  });

  it('starts the time again when the lab knew the job in between', async () => {
    const { w, sync, answer } = await forgotten();
    await sync();
    w.clock.advance(20 * HOUR);
    answer({ kind: 'status', state: 'running' });
    expect(await sync()).toMatchObject({ state: 'running', labJobMissingSince: null });
    answer({ kind: 'null' });
    w.clock.advance(20 * HOUR);
    const again = w.clock.now().toISOString();
    expect(await sync()).toMatchObject({ state: 'running', labJobMissingSince: again });
  });

  it('an answer that is not newer than what the run shows still says that the lab knows the job', async () => {
    const { w, sync, answer } = await forgotten();
    w.store.updateRun((await sync()).id, { attempt: 2 });
    answer({ kind: 'status', state: 'queued' });
    expect(await sync()).toMatchObject({ attempt: 2, labJobMissingSince: null });
  });

  it.each([
    ['the website was stopped', false],
    ['the lab could not be reached', true],
  ])('one answer after a long time in which %s does not end the run', async (_name, unreachable) => {
    const { w, lab, sync, answer } = await forgotten();
    await sync();
    w.clock.advance(30 * HOUR);
    let current: ReviewService | undefined;
    if (unreachable) {
      answer({ kind: 'unreachable' });
      expect((await sync()).labUnreachableSince).not.toBeNull();
      answer({ kind: 'null' });
    } else {
      current = service(w, lab);
    }
    expect((await sync(current)).state).toBe('queued');
    w.clock.advance(10 * MINUTE - 1);
    expect((await sync(current)).state).toBe('queued');
    w.clock.advance(1);
    expect(await sync(current)).toMatchObject({ state: 'failed', failure: { code: 'lab_lost_job' } });
  });

  it('does not end a run whose job another website process was told about', async () => {
    const { w, lab, sync, answer } = await forgotten();
    await sync();
    w.clock.advance(24 * HOUR);
    answer({ kind: 'status', state: 'running' });
    expect((await sync(service(w, lab))).state).toBe('running');
    answer({ kind: 'null' });
    expect(await sync()).toMatchObject({ state: 'running', failure: null });
  });
});

describe('what a reader is told while the lab has nothing new to say', () => {
  const waiting = { state: 'queued' as const, labJobId: 'job_1', labUnreachableSince: null, labJobMissingSince: null };
  const at = (iso: string) => `<${iso}>`;

  it('names the reason, and says nothing about a run that is known or over', () => {
    expect(labWaitNotes(waiting, at)).toEqual([]);
    expect(labWaitNotes({ ...waiting, state: 'failed', labUnreachableSince: 'x' }, at)).toEqual([]);
    expect(labWaitNotes({ ...waiting, labUnreachableSince: 'x' }, at)).toEqual(['The lab has been unreachable since <x>.']);
    expect(labWaitNotes({ ...waiting, labJobId: null, labUnreachableSince: 'x' }, at)).toEqual([expect.stringMatching(/^The lab has not confirmed yet that it has this review \(asked since <x>\)/)]);
    expect(labWaitNotes({ ...waiting, labJobMissingSince: 'y' }, at)).toEqual([expect.stringMatching(/^The lab has not known the job of this review since <y>\./)]);
  });
});
