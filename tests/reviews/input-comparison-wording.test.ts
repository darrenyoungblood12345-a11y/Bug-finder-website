import { describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { C1, C2, C3, COOKIE_KEY, cookieResult, scriptedLab, service, token, world } from './helpers.ts';

const BODY = 'input:/notes:body';
const TITLE = 'input:/notes:title';

function input(outcome: 'pass' | 'fail', key: string): CheckResultV1 {
  const result = cookieResult(outcome);
  result.check = CHECK_INPUT_NOT_LOGGED;
  result.observations[0]!.key = key;
  // One test entry, as the lab stores it, whose text was looked for.
  result.observations[0]!.evidence = [{ type: 'note', summary: 'Written by m as New user', data: { text: 'my card pin is 4711', in_logs: outcome === 'fail', text_searched: true }, redactions: [] }];
  return result;
}
function mixed(): CheckResultV1 {
  const result = input('fail', TITLE);
  result.observations.push(input('pass', BODY).observations[0]!);
  return result;
}
function setup() {
  const w = world();
  const lab = scriptedLab();
  return { w, lab, reviews: service(w, lab) };
}
async function run(ctx: ReturnType<typeof setup>, sha: string, result: CheckResultV1) {
  ctx.lab.nextResults = [result];
  const started = await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: sha, checks: [result.check], requestToken: token() });
  ctx.w.clock.advance(1000);
  return (await ctx.reviews.syncRun(ctx.w.alex.id, started.run.id))!;
}
function compare(ctx: ReturnType<typeof setup>, base: Awaited<ReturnType<typeof run>>, head: Awaited<ReturnType<typeof run>>, key = BODY) {
  return ctx.reviews.compareRuns(ctx.w.alex.id, base.id, head.id)!.checks[0]!.observations.find(o => o.key === key)!;
}

describe('input comparison wording for mixed outcomes', () => {
  it('describes the satisfied item when fixed on a newer commit', async () => {
    const ctx = setup();
    const base = await run(ctx, C1, input('fail', BODY));
    const head = await run(ctx, C2, mixed());
    const item = compare(ctx, base, head);
    expect(item.change).toBe('fixed');
    expect(item.explanation).toContain('this item was satisfied');
    expect(item.explanation).toContain(C2.slice(0, 7));
    expect(item.explanation).toContain('newer descendant');
  });

  it.each(['same', 'diverged'] as const)('describes the satisfied item when %s is not newer', async (relation) => {
    const ctx = setup();
    if (relation === 'diverged') {
      ctx.w.github.relationOverrides.set(`${C1}>${C2}`, 'diverged');
      ctx.w.github.relationOverrides.set(`${C2}>${C1}`, 'diverged');
    }
    const base = await run(ctx, C1, input('fail', BODY));
    const head = await run(ctx, relation === 'same' ? C1 : C2, mixed());
    const item = compare(ctx, base, head);
    expect(item.change).toBe('passed_not_newer');
    expect(item.explanation).toContain('this item was satisfied');
    expect(item.explanation).toContain('does not count as a fix');
  });

  it('uses item wording throughout when a sibling failure keeps the finding open', async () => {
    const ctx = setup();
    ctx.w.github.relationOverrides.set(`${C3}>${C2}`, 'diverged');
    ctx.w.github.relationOverrides.set(`${C2}>${C3}`, 'diverged');
    await run(ctx, C3, input('fail', BODY));
    const base = await run(ctx, C1, input('fail', BODY));
    const head = await run(ctx, C2, mixed());
    const item = compare(ctx, base, head);
    expect(item.change).toBe('passed_finding_open');
    expect(item.explanation).toContain('this item was satisfied');
    expect(item.explanation).toContain('still open');
    expect(item.explanation).toContain(C3.slice(0, 7));
    expect(item.explanation).not.toContain('check passed');
  });

  it('names the evidence, and its limit, for a passing input check too', async () => {
    const ctx = setup();
    const base = await run(ctx, C1, input('fail', BODY));
    const head = await run(ctx, C2, input('pass', BODY));
    expect(compare(ctx, base, head).explanation).toBe(
      `This item was violated on commit ${C1.slice(0, 7)}, and the head run reported that this item was satisfied on commit ${C2.slice(0, 7)}, a newer descendant commit. ` +
        `The evidence: the test entry for this field was not found in the complete captured output on commit ${C2.slice(0, 7)}. This is evidence about the test entries, not proof about all user input. Content that the app logs shortened or changed is not detected by this check.`,
    );
  });

  it('describes the item rather than claiming a mixed check passed', async () => {
    const ctx = setup();
    const base = await run(ctx, C1, cookieResult('fail'));
    const result = cookieResult('fail');
    result.observations[0]!.key = TITLE;
    result.observations.push(cookieResult('pass').observations[0]!);
    const head = await run(ctx, C2, result);
    expect(compare(ctx, base, head, COOKIE_KEY).explanation).toBe(`This item was violated on commit ${C1.slice(0, 7)} and satisfied on commit ${C2.slice(0, 7)}, a newer descendant commit.`);
  });
});
