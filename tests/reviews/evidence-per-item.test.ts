import { describe, expect, it } from 'vitest';
import type { Run } from '../../src/core/types.ts';
import type { CheckResultV1, SourceCoverageV1 } from '../../src/lab/contract.ts';
import { C1, C2, COOKIE, COOKIE_KEY, SOURCE_KEY, cookieResult, eventsOf, scriptedLab, service, sourceResult, token, world } from './helpers.ts';

/*
 * A result says something about an item only when it reported that item (assertions) or read
 * its file (source reviews). This holds for both runs of a comparison and for the ledger.
 */

const OTHER_KEY = 'sign-in:cookie:other';

function setup() {
  const w = world();
  const lab = scriptedLab();
  return { w, lab, reviews: service(w, lab) };
}
type Ctx = ReturnType<typeof setup>;

async function run(ctx: Ctx, sha: string, result: CheckResultV1): Promise<Run> {
  ctx.lab.nextResults = [result];
  const started = await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: sha, checks: [result.check], requestToken: token() });
  ctx.w.clock.advance(1000);
  return (await ctx.reviews.syncRun(ctx.w.alex.id, started.run.id))!;
}

async function compared(base: CheckResultV1, head: CheckResultV1, key: string) {
  const ctx = setup();
  const a = await run(ctx, C1, base);
  const b = await run(ctx, C2, head);
  return { ctx, observation: ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations.find((o) => o.key === key)! };
}

function passFor(key: string): CheckResultV1 {
  const result = cookieResult('pass');
  result.observations[0]!.key = key;
  return result;
}

const notFlagged = (coverage?: SourceCoverageV1): CheckResultV1 => ({ ...sourceResult('nothing_flagged'), ...(coverage ? { coverage } : {}) });

describe('a pass that did not report the failed item is not evidence about it', () => {
  it('leaves the finding open, says so in its history, and is not a fix in the comparison', async () => {
    const { ctx, observation } = await compared(cookieResult('fail'), passFor(OTHER_KEY), COOKIE_KEY);
    const finding = ctx.w.store.findFinding(ctx.w.shop.id, COOKIE.id, COOKIE_KEY)!;
    expect(finding.status).toBe('open');
    expect(eventsOf(ctx.w.store, ctx.w.alex.id, finding.id).map((e) => e.type)).toEqual(['opened', 'not_evaluated']);
    expect(observation.change).toBe('not_evaluated');
  });

  it.each([
    ['passed on other items', passFor(OTHER_KEY)],
    ['failed on other items', cookieResult('fail', { otherKeyViolated: true })],
  ])('does not call a failure new when the base run %s', async (_name, base) => {
    const { observation } = await compared(base, cookieResult('fail'), COOKIE_KEY);
    expect(observation.change).toBe('not_evaluated');
    expect(observation.explanation).toContain('cannot be called new');
  });
});

describe('a flag is new only when the base run read that file', () => {
  it.each<[string, SourceCoverageV1 | undefined]>([
    ['left the file out', { complete: false, unreviewed_paths: ['server.js'], indeterminate: false }],
    ['cannot say what it left out', { complete: false, unreviewed_paths: [], indeterminate: true }],
    ['was stored without coverage', undefined],
  ])('not evaluated when the base run %s', async (_name, coverage) => {
    const { observation } = await compared(notFlagged(coverage), sourceResult('flagged'), SOURCE_KEY);
    expect(observation.change).toBe('not_evaluated');
    expect(observation.explanation).toContain('does not show that server.js was reviewed in full');
  });

  it('new when the base run read the file and did not flag it', async () => {
    const { observation } = await compared(notFlagged({ complete: false, unreviewed_paths: ['big.js'], indeterminate: false }), sourceResult('flagged'), SOURCE_KEY);
    expect(observation.change).toBe('new');
  });
});
