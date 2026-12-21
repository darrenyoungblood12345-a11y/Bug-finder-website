import { afterEach, describe, expect, it } from 'vitest';
import { createInProcessLabAdapter } from '../../src/lab/adapters.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import { coverageReviewed } from '../../src/reviews/ledger.ts';
import type { ReviewService } from '../../src/core/ports.ts';
import type { Run } from '../../src/core/types.ts';
import { ALL_CHECKS, C1, C2, C3, COOKIE, MODEL, SOURCE, eventsOf, quietLogger, service, token, world } from './helpers.ts';
import type { World } from './helpers.ts';

const engines: LabEngine[] = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

function setup(): { w: World; engine: LabEngine; reviews: ReviewService } {
  const w = world();
  const engine = createLabEngine({
    executor: createFixtureExecutor(),
    jobs: createMemoryJobStore(),
    workerId: 'test',
    maxAttempts: 2,
    jobTimeoutMs: 30000,
    logger: quietLogger,
  });
  engine.start();
  engines.push(engine);
  return { w, engine, reviews: service(w, createInProcessLabAdapter(engine)) };
}

async function runOn(ctx: ReturnType<typeof setup>, sha: string): Promise<Run> {
  // Runs are created at distinct times, as in real use: the earliest qualifying run resolves a finding.
  ctx.w.clock.advance(1000);
  const run = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: sha, checks: ALL_CHECKS, requestToken: token() })).run;
  await ctx.engine.idle();
  const synced = await ctx.reviews.syncRun(ctx.w.alex.id, run.id);
  expect(synced?.state).toBe('complete');
  return synced as Run;
}

function outcomes(ctx: ReturnType<typeof setup>, runId: string): Record<string, string> {
  const report = ctx.w.store.getRunReport(ctx.w.alex.id, runId);
  return Object.fromEntries((report?.checks ?? []).map((c) => [c.checkId, c.outcome]));
}

describe('demo path with the real fixture lab', () => {
  it('opens findings on commit 1 and verifies the fix on commit 2', async () => {
    const ctx = setup();
    const { w, reviews } = ctx;

    const first = await runOn(ctx, C1);
    expect(first.reconciled).toBe(true);
    expect(first.labRunner).toBe('fixture');
    expect(outcomes(ctx, first.id)).toEqual({ [COOKIE.id]: 'fail', [SOURCE.id]: 'flagged', [MODEL.id]: 'skipped' });

    const open = w.store.listFindings(w.alex.id, w.shop.id, { status: 'open' });
    const assertion = open.filter((f) => f.kind === 'failed_assertion');
    const suspicion = open.filter((f) => f.kind === 'source_suspicion');
    expect(assertion).toHaveLength(1);
    expect(assertion[0]?.checkId).toBe(COOKIE.id);
    expect(suspicion.length).toBeGreaterThanOrEqual(1);
    expect(suspicion.every((f) => f.checkId === SOURCE.id)).toBe(true);
    const cookieFinding = assertion[0]!;
    const opened = eventsOf(w.store, w.alex.id, cookieFinding.id);
    expect(opened.map((e) => e.type)).toEqual(['opened']);
    expect(opened[0]?.observationId).toMatch(/^obs_/);
    expect(opened[0]?.detail).toContain(C1.slice(0, 7));

    const second = await runOn(ctx, C2);
    expect(second.commitRelations[C1]).toBe('ahead');
    expect(outcomes(ctx, second.id)).toEqual({ [COOKIE.id]: 'pass', [SOURCE.id]: 'nothing_flagged', [MODEL.id]: 'skipped' });

    const fixed = w.store.getFinding(w.alex.id, cookieFinding.id)!;
    expect(fixed.finding.status).toBe('verified_fixed');
    expect(fixed.finding.resolvedRunId).toBe(second.id);
    expect(fixed.events.map((e) => e.type)).toEqual(['opened', 'verified_fixed']);
    // A suspicion is no longer flagged only when the second review shows it read the file; a
    // result without coverage leaves it open as not evaluated.
    const secondSource = w.store.getRunReport(w.alex.id, second.id)!.checks.find((c) => c.checkId === SOURCE.id)!;
    for (const s of suspicion) {
      const after = w.store.getFinding(w.alex.id, s.id)!;
      const location = w.store.getRunReport(w.alex.id, first.id)!.checks.flatMap((c) => c.observations).find((o) => o.key === s.key)!.location;
      const reviewed = coverageReviewed(secondSource.coverage, location.type === 'source' ? location.path : null);
      const last = after.events.at(-1)!;
      if (reviewed) {
        expect(after.finding.status).toBe('no_longer_flagged');
        expect(after.finding.resolvedRunId).toBe(second.id);
        expect(last.type).toBe('no_longer_flagged');
      } else {
        expect(after.finding.status).toBe('open');
        expect(last.type).toBe('not_evaluated');
      }
      expect(last.detail).not.toMatch(/passed|fixed\b/i);
    }

    const cmp = reviews.compareRuns(w.alex.id, first.id, second.id)!;
    expect(cmp.relation).toBe('ahead');
    expect(cmp.checks.map((c) => c.check.id)).toEqual([COOKIE.id, SOURCE.id, MODEL.id]);
    const [cookieCmp, sourceCmp, modelCmp] = cmp.checks;
    expect(cookieCmp!.observations.find((o) => o.findingId === cookieFinding.id)?.change).toBe('fixed');
    expect(sourceCmp!.observations.length).toBeGreaterThanOrEqual(1);
    for (const o of sourceCmp!.observations) {
      const reviewed = coverageReviewed(secondSource.coverage, o.base?.location.type === 'source' ? o.base.location.path : null);
      expect(o.change).toBe(reviewed ? 'no_longer_flagged' : 'not_evaluated');
    }
    expect(modelCmp!.base?.outcome).toBe('skipped');
    expect(modelCmp!.observations.length).toBeGreaterThan(0);
    for (const o of modelCmp!.observations) {
      expect(o.change).toBe('not_evaluated');
      expect(o.explanation).toMatch(/not a pass and not a fix/);
    }

    const firstReport = w.store.getRunReport(w.alex.id, first.id)!;
    const violated = firstReport.checks.find((c) => c.checkId === COOKIE.id)!.observations.find((o) => o.status === 'violated')!;
    expect(violated.evidence.length).toBeGreaterThan(0);
  });

  it('does not count a run that cannot start as a pass', async () => {
    const ctx = setup();
    const { w, reviews } = ctx;
    const first = await runOn(ctx, C1);
    const finding = w.store.listFindings(w.alex.id, w.shop.id).find((f) => f.kind === 'failed_assertion')!;

    const third = await runOn(ctx, C3);
    expect(outcomes(ctx, third.id)[COOKIE.id]).toBe('error');
    const after = w.store.getFinding(w.alex.id, finding.id)!;
    expect(after.finding.status).toBe('open');
    expect(after.events.map((e) => e.type)).toEqual(['opened', 'not_evaluated']);
    expect(after.events[1]?.detail).toContain('error');

    const cmp = reviews.compareRuns(w.alex.id, first.id, third.id)!;
    const cookieCmp = cmp.checks.find((c) => c.check.id === COOKIE.id)!;
    expect(cookieCmp.head?.outcome).toBe('error');
    expect(cookieCmp.observations.map((o) => o.change)).toEqual(['not_evaluated']);
    expect(cookieCmp.observations[0]?.explanation).toMatch(/not a pass and not a fix/);
  });

  it('does not count a pass on an older commit as a fix', async () => {
    const ctx = setup();
    const { w, reviews } = ctx;
    const onTwo = await runOn(ctx, C2);
    expect(w.store.listFindings(w.alex.id, w.shop.id).filter((f) => f.kind === 'failed_assertion')).toHaveLength(0);

    const onOne = await runOn(ctx, C1);
    expect(onOne.commitRelations[C2]).toBe('behind');
    const finding = w.store.listFindings(w.alex.id, w.shop.id).find((f) => f.kind === 'failed_assertion')!;
    // The pass on C2 is stored and C2 descends from C1, so the failure that arrived later is
    // already settled by it: the order the results arrived in does not matter.
    expect(finding.status).toBe('verified_fixed');
    expect(finding.resolvedRunId).toBe(onTwo.id);

    const again = await runOn(ctx, C2);
    expect(again.commitRelations[C1]).toBe('ahead');
    expect(again.commitRelations[C2]).toBe('identical');
    const after = w.store.getFinding(w.alex.id, finding.id)!;
    expect(after.finding.status).toBe('verified_fixed');
    expect(after.finding.resolvedRunId).toBe(onTwo.id);
    expect(after.events.map((e) => e.type)).toEqual(['opened', 'verified_fixed']);

    const cmp = reviews.compareRuns(w.alex.id, onOne.id, onTwo.id)!;
    expect(cmp.relation).toBe('ahead');
    const reverse = reviews.compareRuns(w.alex.id, onTwo.id, onOne.id)!;
    expect(reverse.relation).toBe('behind');
  });
});
