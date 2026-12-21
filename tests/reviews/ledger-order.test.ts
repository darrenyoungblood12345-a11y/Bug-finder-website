import { describe, expect, it } from 'vitest';
import type { FindingStatus, Run } from '../../src/core/types.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { compareReports } from '../../src/reviews/compare.ts';
import { C1, C2, C3, COOKIE, COOKIE_KEY, cookieResult, eventsOf, scriptedLab, service, token, world } from './helpers.ts';

/*
 * A finding's status is projected from the stored runs and the commit relations GitHub has
 * confirmed, so importing the same runs in any order ends in the same state.
 */

function setup() {
  const w = world();
  const lab = scriptedLab();
  const reviews = service(w, lab);
  return { w, lab, reviews };
}

type Ctx = ReturnType<typeof setup>;

async function run(ctx: Ctx, sha: string, results: CheckResultV1[]): Promise<Run> {
  ctx.lab.nextResults = results;
  const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: sha, checks: results.map((r) => r.check), requestToken: token() })).run;
  ctx.w.clock.advance(1000);
  return (await ctx.reviews.syncRun(ctx.w.alex.id, started.id)) as Run;
}

/** Starts a review whose lab job stays queued until `finish` is called. */
async function startQueued(ctx: Ctx, sha: string) {
  ctx.lab.nextScript = { kind: 'status', state: 'queued' };
  const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: sha, checks: [COOKIE], requestToken: token() })).run;
  ctx.w.clock.advance(1000);
  return {
    run: started,
    async finish(results: CheckResultV1[]): Promise<Run> {
      ctx.lab.script.set(started.labJobId!, { kind: 'complete', results });
      ctx.w.clock.advance(1000);
      return (await ctx.reviews.syncRun(ctx.w.alex.id, started.id)) as Run;
    },
  };
}

type Step = [sha: string, outcome: 'pass' | 'fail'];

async function state(steps: Step[], prepare?: (ctx: Ctx) => void): Promise<{ status: FindingStatus; resolvedSha: string | null; events: string[] }> {
  const ctx = setup();
  prepare?.(ctx);
  for (const [sha, outcome] of steps) await run(ctx, sha, [cookieResult(outcome)]);
  const f = ctx.w.store.findFinding(ctx.w.shop.id, COOKIE.id, COOKIE_KEY)!;
  const resolved = f.resolvedRunId ? ctx.w.store.getRunUnscoped(f.resolvedRunId)!.commitSha : null;
  return { status: f.status, resolvedSha: resolved, events: eventsOf(ctx.w.store, ctx.w.alex.id, f.id).map((e) => e.type) };
}

describe('finding state does not depend on the order results arrive in', () => {
  it('a pass stored before the failure it settles verifies the fix', async () => {
    const inOrder = await state([[C1, 'fail'], [C2, 'pass']]);
    const reversed = await state([[C2, 'pass'], [C1, 'fail']]);
    expect(inOrder).toMatchObject({ status: 'verified_fixed', resolvedSha: C2 });
    expect(reversed).toMatchObject({ status: 'verified_fixed', resolvedSha: C2 });
    expect(reversed.events).toEqual(['opened', 'verified_fixed']);
  });

  it('a late failure on an ancestor of the resolving commit does not reopen the finding', async () => {
    const orders: Step[][] = [
      [[C1, 'fail'], [C3, 'pass'], [C2, 'fail']],
      [[C1, 'fail'], [C2, 'fail'], [C3, 'pass']],
      [[C2, 'fail'], [C3, 'pass'], [C1, 'fail']],
      [[C3, 'pass'], [C2, 'fail'], [C1, 'fail']],
    ];
    for (const order of orders) {
      const result = await state(order);
      expect(result, JSON.stringify(order)).toMatchObject({ status: 'verified_fixed', resolvedSha: C3 });
      // History that changes nothing is recorded as seen, not as reopened.
      expect(result.events).not.toContain('reopened');
    }
  });

  it('a late failure on the resolving commit itself still reopens it, in either order', async () => {
    const late = await state([[C1, 'fail'], [C2, 'pass'], [C2, 'fail']]);
    const early = await state([[C1, 'fail'], [C2, 'fail'], [C2, 'pass']]);
    expect(late).toMatchObject({ status: 'open', resolvedSha: null });
    expect(late.events).toEqual(['opened', 'verified_fixed', 'reopened']);
    expect(early).toMatchObject({ status: 'open', resolvedSha: null });
    expect(early.events).toEqual(['opened', 'observed_again', 'passed_same_commit']);
  });

  it('a failure on an unrelated branch still keeps the finding open, in either order', async () => {
    const diverge = (ctx: Ctx) => {
      ctx.w.github.relationOverrides.set(`${C2}>${C3}`, 'diverged');
      ctx.w.github.relationOverrides.set(`${C3}>${C2}`, 'diverged');
    };
    const late = await state([[C1, 'fail'], [C2, 'pass'], [C3, 'fail']], diverge);
    const early = await state([[C1, 'fail'], [C3, 'fail'], [C2, 'pass']], diverge);
    expect(late).toMatchObject({ status: 'open', resolvedSha: null });
    expect(late.events).toEqual(['opened', 'verified_fixed', 'reopened']);
    expect(early).toMatchObject({ status: 'open', resolvedSha: null });
    expect(early.events).toEqual(['opened', 'observed_again', 'passed_unrelated_commit']);
  });
});

describe('commit relations are shared per project and looked up again before reconciling', () => {
  it('a descendant pass submitted before the failing run existed still verifies the fix', async () => {
    const ctx = setup();
    // B (on C2) is submitted while no other run exists, so it starts with no relations.
    const b = await startQueued(ctx, C2);
    expect(b.run.commitRelations).toEqual({});
    // A (on C1) finishes first and opens the finding. Its own lookup does not get the relation
    // either (as when its submission raced with B's), so nothing is known about C1 and C2 yet.
    ctx.w.github.failCompare = true;
    const a = await run(ctx, C1, [cookieResult('fail')]);
    ctx.w.github.failCompare = false;
    expect(a.commitRelations[C2]).toBe('unknown');
    expect(ctx.w.store.findFinding(ctx.w.shop.id, COOKIE.id, COOKIE_KEY)!.status).toBe('open');
    // B's pass arrives: the relation to C1 is looked up before it is reconciled.
    const done = await b.finish([cookieResult('pass')]);
    const f = ctx.w.store.findFinding(ctx.w.shop.id, COOKIE.id, COOKIE_KEY)!;
    expect(f.status).toBe('verified_fixed');
    expect(f.resolvedRunId).toBe(done.id);
    expect(ctx.w.store.getCommitRelation(ctx.w.shop.id, C1, C2)).toBe('ahead');
  });

  it('a relation GitHub could not give stays unknown and is asked again later', async () => {
    const ctx = setup();
    const b = await startQueued(ctx, C2);
    ctx.w.github.failCompare = true;
    await run(ctx, C1, [cookieResult('fail')]);
    const passed = await b.finish([cookieResult('pass')]);
    const f = ctx.w.store.findFinding(ctx.w.shop.id, COOKIE.id, COOKIE_KEY)!;
    expect(f.status).toBe('open');
    expect(ctx.w.store.getCommitRelation(ctx.w.shop.id, C1, C2)).toBe('unknown');

    // The next run of the check (even one with no verdict) retries the missing relation.
    ctx.w.github.failCompare = false;
    await run(ctx, C3, [cookieResult('skipped')]);
    const after = ctx.w.store.getFinding(ctx.w.alex.id, f.id)!;
    expect(after.finding.status).toBe('verified_fixed');
    expect(after.finding.resolvedRunId).toBe(passed.id);
    const last = after.events.at(-1)!;
    expect(last.type).toBe('verified_fixed');
    expect(last.runId).toBe(passed.id);
  });

  it('a confirmed relation outranks an unknown stored on a run, in both directions', async () => {
    const ctx = setup();
    const { store } = ctx.w;
    const make = (sha: string, relations: Record<string, 'unknown'>, n: number) =>
      store.createRun({
        projectId: ctx.w.shop.id,
        userId: ctx.w.alex.id,
        mode: 'fixture',
        commitSha: sha,
        commitSummary: 'x',
        commitCommittedAt: null,
        checksRequested: [COOKIE],
        idempotencyKey: `rv_relation_test_${n}`,
        snapshotId: 'e'.repeat(64),
        commitRelations: relations,
      });
    const a = make(C1, {}, 1);
    const b = make(C2, { [C1]: 'unknown' }, 2);
    expect(compareReports(store, store.getRunReportUnscoped(a.id)!, store.getRunReportUnscoped(b.id)!).relation).toBe('unknown');
    // Learned later, from the other direction.
    store.putCommitRelation(ctx.w.shop.id, C2, C1, 'behind');
    store.putCommitRelation(ctx.w.shop.id, C2, C1, 'unknown');
    expect(compareReports(store, store.getRunReportUnscoped(a.id)!, store.getRunReportUnscoped(b.id)!).relation).toBe('ahead');
    expect(compareReports(store, store.getRunReportUnscoped(b.id)!, store.getRunReportUnscoped(a.id)!).relation).toBe('behind');
  });
});
