import { describe, expect, it } from 'vitest';
import type { Run } from '../../src/core/types.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { COOKIE, COOKIE_KEY, cookieResult, eventsOf, token, world } from './helpers.ts';

/*
 * The resolving run is the earliest created one that qualifies. When such a run is imported
 * after a later-created one already resolved the finding, the finding points at it from then
 * on, and an event says so, so the history never names another run than the finding does.
 */

const shaOf = (name: string): string => Buffer.from(name.padEnd(20, '.')).toString('hex').slice(0, 40);

function harness() {
  const w = world();
  let n = 0;
  return {
    w,
    create(sha: string): Run {
      w.clock.advance(1000);
      n += 1;
      return w.store.createRun({
        projectId: w.shop.id,
        userId: w.alex.id,
        mode: 'fixture',
        commitSha: sha,
        commitSummary: 'x',
        commitCommittedAt: null,
        checksRequested: [COOKIE],
        idempotencyKey: `rv_resolver_move_${n}_${token()}`,
        snapshotId: 'e'.repeat(64),
        commitRelations: {},
      });
    },
    complete(run: Run, results: CheckResultV1[]): void {
      w.store.transaction(() => {
        w.store.saveRunResults(run.id, results);
        reconcileCompletedRun(w.store, w.store.getRunUnscoped(run.id)!);
        w.store.updateRun(run.id, { state: 'complete', reconciled: true, finishedAt: w.clock.now().toISOString() });
      });
    },
  };
}

describe('when an earlier-created qualifying run arrives later, the resolving run moves with an event', () => {
  it('the latest resolving event names the run the finding points at', () => {
    const h = harness();
    for (const [child, parent] of [
      ['B', 'A'],
      ['C', 'B'],
    ]) h.w.store.putCommitRelation(h.w.shop.id, shaOf(parent!), shaOf(child!), 'ahead');
    const onA = h.create(shaOf('A'));
    const onB = h.create(shaOf('B'));
    const onC = h.create(shaOf('C'));
    h.complete(onA, [cookieResult('fail')]);
    h.complete(onC, [cookieResult('pass')]);
    expect(h.w.store.findFinding(h.w.shop.id, COOKIE.id, COOKIE_KEY)!.resolvedRunId).toBe(onC.id);
    h.complete(onB, [cookieResult('pass')]);
    const f = h.w.store.findFinding(h.w.shop.id, COOKIE.id, COOKIE_KEY)!;
    expect(f.status).toBe('verified_fixed');
    expect(f.resolvedRunId).toBe(onB.id);
    const events = eventsOf(h.w.store, h.w.alex.id, f.id);
    expect(events.map((e) => e.type)).toEqual(['opened', 'verified_fixed', 'verified_fixed']);
    const last = events[events.length - 1]!;
    expect(last.runId).toBe(onB.id);
    expect(last.detail).toContain(`passed on commit ${shaOf('B').slice(0, 7)}, a descendant of every commit where it failed`);
    expect(last.detail).toContain(`replaces run ${onC.id}`);
  });
});
