import { describe, expect, it } from 'vitest';
import type { Run } from '../../src/core/types.ts';
import type { CheckResultV1, SourceCoverageV1 } from '../../src/lab/contract.ts';
import { C1, C2, SOURCE, SOURCE_KEY, eventsOf, scriptedLab, service, sourceResult, token, world } from './helpers.ts';

/*
 * A source review that did not flag something only says something about the files it read.
 * An earlier suspicion in server.js is "no longer flagged" only when the newer result's
 * coverage shows server.js was reviewed.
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

function notFlagged(coverage: SourceCoverageV1 | undefined): CheckResultV1 {
  const result = sourceResult('nothing_flagged');
  return coverage ? { ...result, coverage } : result;
}

async function afterSecondReview(coverage: SourceCoverageV1 | undefined) {
  const ctx = setup();
  const first = await run(ctx, C1, [sourceResult('flagged')]);
  const second = await run(ctx, C2, [notFlagged(coverage)]);
  const finding = ctx.w.store.findFinding(ctx.w.shop.id, SOURCE.id, SOURCE_KEY)!;
  const events = eventsOf(ctx.w.store, ctx.w.alex.id, finding.id);
  const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, first.id, second.id)!;
  return { ctx, finding, events, observation: cmp.checks[0]!.observations.find((o) => o.key === SOURCE_KEY)!, second };
}

describe('source coverage decides whether an absent suspicion means anything', () => {
  it('stores the coverage with the result, and none for a result without it', async () => {
    const { ctx, second } = await afterSecondReview({ complete: false, unreviewed_paths: ['big.js'], indeterminate: false });
    const stored = ctx.w.store.getRunReport(ctx.w.alex.id, second.id)!.checks[0]!;
    expect(stored.coverage).toEqual({ complete: false, unreviewed_paths: ['big.js'], indeterminate: false });
    const first = ctx.w.store.listRuns(ctx.w.alex.id, ctx.w.shop.id).find((r) => r.id !== second.id)!;
    expect(ctx.w.store.getRunReport(ctx.w.alex.id, first.id)!.checks[0]!.coverage).toBeNull();
  });

  it('the flagged file was not reviewed: not evaluated, stays open', async () => {
    const { finding, events, observation } = await afterSecondReview({ complete: false, unreviewed_paths: ['server.js'], indeterminate: false });
    expect(finding.status).toBe('open');
    expect(events.map((e) => e.type)).toEqual(['opened', 'not_evaluated']);
    expect(events[1]!.detail).toContain('server.js');
    expect(observation.change).toBe('not_evaluated');
    expect(observation.explanation).toContain('server.js');
  });

  it('coverage that cannot be tied to files proves nothing', async () => {
    const { finding, events, observation } = await afterSecondReview({ complete: false, unreviewed_paths: [], indeterminate: true });
    expect(finding.status).toBe('open');
    expect(events.map((e) => e.type)).toEqual(['opened', 'not_evaluated']);
    expect(observation.change).toBe('not_evaluated');
  });

  it('no coverage at all (as in results stored before it existed) proves nothing', async () => {
    const { finding, events, observation } = await afterSecondReview(undefined);
    expect(finding.status).toBe('open');
    expect(events.map((e) => e.type)).toEqual(['opened', 'not_evaluated']);
    expect(observation.change).toBe('not_evaluated');
  });

  it('a review that skipped other files but read this one: no longer flagged', async () => {
    const { finding, events, observation } = await afterSecondReview({ complete: false, unreviewed_paths: ['generated/table.js'], indeterminate: false });
    expect(finding.status).toBe('no_longer_flagged');
    expect(events.map((e) => e.type)).toEqual(['opened', 'no_longer_flagged']);
    expect(observation.change).toBe('no_longer_flagged');
  });

  it('a complete review: no longer flagged', async () => {
    const { finding, observation } = await afterSecondReview({ complete: true, unreviewed_paths: [], indeterminate: false });
    expect(finding.status).toBe('no_longer_flagged');
    expect(observation.change).toBe('no_longer_flagged');
  });
});
