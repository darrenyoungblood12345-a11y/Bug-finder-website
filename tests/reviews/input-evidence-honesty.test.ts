import { describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import type { Run } from '../../src/core/types.ts';
import { C1, C2, C3, cookieResult, eventsOf, scriptedLab, service, testEntry, token, world } from './helpers.ts';

const BODY = 'input:/notes:body';
const TITLE = 'input:/notes:title';
function input(outcome: 'pass' | 'fail', key: string): CheckResultV1 {
  const result = cookieResult(outcome);
  result.check = CHECK_INPUT_NOT_LOGGED;
  result.observations[0]!.key = key;
  result.observations[0]!.evidence = [testEntry({ in_logs: outcome === 'fail' })];
  return result;
}
function setup() {
  const w = world();
  const lab = scriptedLab();
  return { w, lab, reviews: service(w, lab) };
}
async function run(ctx: ReturnType<typeof setup>, sha: string, result: CheckResultV1): Promise<Run> {
  ctx.lab.nextResults = [result];
  const started = await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: sha, checks: [CHECK_INPUT_NOT_LOGGED], requestToken: token() });
  ctx.w.clock.advance(1000);
  return (await ctx.reviews.syncRun(ctx.w.alex.id, started.run.id))!;
}

describe('input evidence belongs to the individual field', () => {
  it('does not resolve a missing field when another field passes', async () => {
    const ctx = setup();
    const a = await run(ctx, C1, input('fail', BODY));
    const b = await run(ctx, C2, input('pass', TITLE));
    const finding = ctx.w.store.findFinding(ctx.w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!;
    expect(finding.status).toBe('open');
    expect(eventsOf(ctx.w.store, ctx.w.alex.id, finding.id).map(e => e.type)).toEqual(['opened', 'not_evaluated']);
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations.find(o => o.key === BODY)!.change).toBe('not_evaluated');
  });

  it.each(['pass', 'fail'] as const)('does not call a finding new when base %s omitted the field', async (outcome) => {
    const ctx = setup();
    const a = await run(ctx, C1, input(outcome, TITLE));
    const b = await run(ctx, C2, input('fail', BODY));
    const observation = ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations.find(o => o.key === BODY)!;
    expect(observation.change).toBe('not_evaluated');
  });

  it('keeps an earlier finding visible in comparisons of later omissions even after it is fixed', async () => {
    const ctx = setup();
    await run(ctx, C1, input('fail', BODY));
    ctx.w.clock.advance(1);
    const a = await run(ctx, C2, input('pass', TITLE));
    const b = await run(ctx, C3, input('pass', TITLE));
    const before = () => ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations.find(o => o.key === BODY)?.change;
    expect(before()).toBe('not_evaluated');
    await run(ctx, C3, input('pass', BODY));
    expect(before()).toBe('not_evaluated');
  });

  it('does not insert a finding discovered after the compared runs', async () => {
    const ctx = setup();
    const a = await run(ctx, C1, input('pass', TITLE));
    const b = await run(ctx, C2, input('pass', TITLE));
    await run(ctx, C3, input('fail', BODY));
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations.find(o => o.key === BODY)).toBeUndefined();
  });

  it('allows an explicit satisfied field to resolve only on a descendant', async () => {
    const ctx = setup();
    const a = await run(ctx, C1, input('fail', BODY));
    const same = await run(ctx, C1, input('pass', BODY));
    expect(ctx.w.store.findFinding(ctx.w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!.status).toBe('open');
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, same.id)!.checks[0]!.observations[0]!.change).toBe('passed_not_newer');
    const b = await run(ctx, C2, input('pass', BODY));
    expect(ctx.w.store.findFinding(ctx.w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!.resolvedRunId).toBe(b.id);
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations[0]!.change).toBe('fixed');
  });

  it('calls a leak new when the base explicitly satisfied that field', async () => {
    const ctx = setup();
    const a = await run(ctx, C1, input('pass', BODY));
    const b = await run(ctx, C2, input('fail', BODY));
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations[0]!.change).toBe('new');
  });

  it('uses a satisfied item even when another item fails the same result', async () => {
    const ctx = setup();
    const a = await run(ctx, C1, input('fail', BODY));
    const mixed = input('fail', TITLE);
    mixed.observations.push(input('pass', BODY).observations[0]!);
    const b = await run(ctx, C2, mixed);
    expect(ctx.w.store.findFinding(ctx.w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!.status).toBe('verified_fixed');
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations.find(o => o.key === BODY)!.change).toBe('fixed');
  });

  it('does not use an earlier imported unrelated-field pass to resolve a late failure', async () => {
    const ctx = setup();
    await run(ctx, C2, input('pass', TITLE));
    await run(ctx, C1, input('fail', BODY));
    expect(ctx.w.store.findFinding(ctx.w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!.status).toBe('open');
  });

  it('does not treat an explicit satisfied item on a diverged branch as a fix', async () => {
    const ctx = setup();
    ctx.w.github.relationOverrides.set(`${C1}>${C2}`, 'diverged');
    ctx.w.github.relationOverrides.set(`${C2}>${C1}`, 'diverged');
    const a = await run(ctx, C1, input('fail', BODY));
    const b = await run(ctx, C2, input('pass', BODY));
    expect(ctx.w.store.findFinding(ctx.w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!.status).toBe('open');
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations[0]!.change).toBe('passed_not_newer');
  });

  it('does not infer discovery order from equal timestamps', async () => {
    const ctx = setup();
    await run(ctx, C1, input('fail', BODY));
    const a = await run(ctx, C2, input('pass', TITLE));
    const b = await run(ctx, C3, input('pass', TITLE));
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations.find(o => o.key === BODY)).toBeUndefined();
  });

  it('does not insert a finding from an earlier-started run completed after the pair', async () => {
    const ctx = setup();
    ctx.lab.nextResults = [input('fail', BODY)];
    const pending = await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [CHECK_INPUT_NOT_LOGGED], requestToken: token() });
    ctx.w.clock.advance(1000);
    const a = await run(ctx, C2, input('pass', TITLE));
    const b = await run(ctx, C3, input('pass', TITLE));
    ctx.w.clock.advance(1000);
    await ctx.reviews.syncRun(ctx.w.alex.id, pending.run.id);
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations.find(o => o.key === BODY)).toBeUndefined();
  });
});
