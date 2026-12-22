import { describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { C1, C2, C3, COOKIE, COOKIE_KEY, cookieResult, eventsOf, scriptedLab, service, token, world } from './helpers.ts';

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
function events(ctx: ReturnType<typeof setup>, check = CHECK_INPUT_NOT_LOGGED.id, key = BODY) {
  const finding = ctx.w.store.findFinding(ctx.w.shop.id, check, key)!;
  return eventsOf(ctx.w.store, ctx.w.alex.id, finding.id);
}
function expectItemWording(detail: string) {
  expect(detail).toContain('reported this item satisfied');
  expect(detail).not.toMatch(/check "[^"]+" passed/);
}

describe('input finding event wording for mixed outcomes', () => {
  it('describes the resolved item rather than claiming the whole check passed', async () => {
    const ctx = setup();
    await run(ctx, C1, input('fail', BODY));
    await run(ctx, C2, mixed());
    const event = events(ctx).at(-1)!;
    expect(event.type).toBe('verified_fixed');
    expectItemWording(event.detail);
  });

  it('describes the satisfied item on the same commit', async () => {
    const ctx = setup();
    await run(ctx, C1, input('fail', BODY));
    await run(ctx, C1, mixed());
    const event = events(ctx).at(-1)!;
    expect(event.type).toBe('passed_same_commit');
    expectItemWording(event.detail);
  });

  it('describes the satisfied item on an unrelated commit', async () => {
    const ctx = setup();
    ctx.w.github.relationOverrides.set(`${C1}>${C2}`, 'diverged');
    ctx.w.github.relationOverrides.set(`${C2}>${C1}`, 'diverged');
    await run(ctx, C1, input('fail', BODY));
    await run(ctx, C2, mixed());
    const event = events(ctx).at(-1)!;
    expect(event.type).toBe('passed_unrelated_commit');
    expectItemWording(event.detail);
  });

  it('uses item wording when a mixed resolver was imported before its failure', async () => {
    const ctx = setup();
    await run(ctx, C2, mixed());
    await run(ctx, C1, input('fail', BODY));
    const event = events(ctx).at(-1)!;
    expect(event.type).toBe('verified_fixed');
    expectItemWording(event.detail);
  });

  it('uses item wording when an older failure arrives after a mixed resolver', async () => {
    const ctx = setup();
    await run(ctx, C2, input('fail', BODY));
    await run(ctx, C3, mixed());
    await run(ctx, C1, input('fail', BODY));
    const event = events(ctx).at(-1)!;
    expect(event.type).toBe('observed_again');
    expectItemWording(event.detail);
  });

  it('refers to satisfied items when a later failure reopens a mixed-result fix', async () => {
    const ctx = setup();
    await run(ctx, C1, input('fail', BODY));
    await run(ctx, C2, mixed());
    await run(ctx, C2, input('fail', BODY));
    const event = events(ctx).at(-1)!;
    expect(event.type).toBe('reopened');
    expectItemWording(event.detail);
  });

  it('preserves existing wording for mixed results of other checks', async () => {
    const ctx = setup();
    await run(ctx, C1, cookieResult('fail'));
    const result = cookieResult('fail');
    result.observations[0]!.key = TITLE;
    result.observations.push(cookieResult('pass').observations[0]!);
    await run(ctx, C2, result);
    const event = events(ctx, COOKIE.id, COOKIE_KEY).at(-1)!;
    expect(event.type).toBe('verified_fixed');
    expect(event.detail).toContain('\" passed on commit');
  });

  it('names the evidence for a passing input result, and retains whole-check wording for other checks', async () => {
    const ctx = setup();
    await run(ctx, C1, input('fail', BODY));
    await run(ctx, C2, input('pass', BODY));
    expectItemWording(events(ctx).at(-1)!.detail);
    expect(events(ctx).at(-1)!.detail).toMatch(/so this is verified fixed\. The evidence: the test entry for this field was not found in the complete captured output on commit \w{7}\. This is evidence about the test entries, not proof about all user input\. Content that the app logs shortened or changed is not detected by this check\.$/);
    await run(ctx, C1, cookieResult('fail'));
    await run(ctx, C2, cookieResult('pass'));
    expect(events(ctx, COOKIE.id, COOKIE_KEY).at(-1)!.detail).toContain('" passed on commit');
  });
});
