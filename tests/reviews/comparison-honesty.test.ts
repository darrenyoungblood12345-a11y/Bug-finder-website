import { describe, expect, it } from 'vitest';
import { buildChangeSummary } from '../../src/assistant/summary.ts';
import type { Run } from '../../src/core/types.ts';
import type { CheckRef, CheckResultV1 } from '../../src/lab/contract.ts';
import { compareReports } from '../../src/reviews/compare.ts';
import { renderCompare } from '../../src/web/views/compare.ts';
import { C1, C2, C3, COOKIE, COOKIE_KEY, SOURCE, cookieResult, scriptedLab, service, sourceResult, token, world } from './helpers.ts';
import type { Script } from './helpers.ts';

function setup() {
  const w = world();
  const lab = scriptedLab();
  const reviews = service(w, lab);
  return { w, lab, reviews };
}

type Ctx = ReturnType<typeof setup>;

async function run(ctx: Ctx, sha: string, results: CheckResultV1[] | Script, checks?: CheckRef[]): Promise<Run> {
  if (Array.isArray(results)) ctx.lab.nextResults = results;
  else ctx.lab.nextScript = results;
  const requested = checks ?? (Array.isArray(results) ? results.map((r) => r.check) : [COOKIE]);
  const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: sha, checks: requested, requestToken: token() })).run;
  ctx.w.clock.advance(1000);
  return (await ctx.reviews.syncRun(ctx.w.alex.id, started.id)) as Run;
}

function page(ctx: Ctx, base: Run, head: Run): string {
  const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, base.id, head.id)!;
  return renderCompare({ mode: 'fixture', user: ctx.w.alex, csrfToken: null }, ctx.w.shop.id, ctx.w.shop.repoFullName, cmp);
}

describe('a pairwise pass is not shown as a verified fix while the finding is open', () => {
  it('comparison, API data, page and record-backed summary all say the finding is still open', async () => {
    const ctx = setup();
    // X on C3 is a sibling branch: C2 does not descend from it.
    ctx.w.github.relationOverrides.set(`${C3}>${C2}`, 'diverged');
    ctx.w.github.relationOverrides.set(`${C2}>${C3}`, 'diverged');
    await run(ctx, C3, [cookieResult('fail')]);
    const a = await run(ctx, C1, [cookieResult('fail')]);
    const b = await run(ctx, C2, [cookieResult('pass')]);
    const finding = ctx.w.store.findFinding(ctx.w.shop.id, COOKIE.id, COOKIE_KEY)!;
    expect(finding.status).toBe('open');

    const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!;
    expect(cmp.relation).toBe('ahead');
    const o = cmp.checks[0]!.observations.find((x) => x.key === COOKIE_KEY)!;
    expect(o.change).toBe('passed_finding_open');
    expect(o.findingStatus).toBe('open');
    expect(o.explanation).toMatch(/still open/);
    expect(o.explanation).toContain(C3.slice(0, 7));
    expect(JSON.stringify(cmp)).not.toMatch(/"fixed"|verified/i);

    const html = page(ctx, a, b);
    expect(html).not.toContain('Verified fixed');
    expect(html).toContain('Passed on a newer commit, but the finding is still open');

    // The default assistant comparison is the two latest finished runs: A and B.
    const summary = buildChangeSummary(ctx.w.store, ctx.reviews, ctx.w.alex.id, ctx.w.shop.id);
    expect(summary.baseRun?.id).toBe(a.id);
    expect(summary.headRun?.id).toBe(b.id);
    const text = summary.lines.map((l) => l.text).join('\n');
    expect(text).not.toMatch(/verified fixed/i);
    expect(text).toMatch(/still open/);
  });

  it('a resolved finding is still shown as verified fixed', async () => {
    const ctx = setup();
    const a = await run(ctx, C1, [cookieResult('fail')]);
    const b = await run(ctx, C2, [cookieResult('pass')]);
    const o = ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations[0]!;
    expect(o.change).toBe('fixed');
    expect(o.findingStatus).toBe('verified_fixed');
    expect(page(ctx, a, b)).toContain('Verified fixed');
  });
});

describe('the comparison says why a side has no result', () => {
  it('tells apart not requested, still pending, did not finish and a stored result', async () => {
    const ctx = setup();
    const done = await run(ctx, C1, [cookieResult('fail')]);
    const failed = await run(ctx, C2, { kind: 'failed', failure: { code: 'worker_interrupted', message: 'The worker stopped twice.' } });
    const queued = await run(ctx, C2, { kind: 'status', state: 'queued' });
    const other = await run(ctx, C3, [sourceResult('nothing_flagged')]);

    const vsFailed = ctx.reviews.compareRuns(ctx.w.alex.id, done.id, failed.id)!.checks.find((c) => c.check.id === COOKIE.id)!;
    expect(vsFailed.baseState).toBe('result');
    expect(vsFailed.head).toBeNull();
    expect(vsFailed.headState).toBe('incomplete');
    const failedPage = page(ctx, done, failed);
    expect(failedPage).not.toContain('not part of this run');
    expect(failedPage).toContain('Requested; the run did not finish, so there is no result');

    const vsQueued = ctx.reviews.compareRuns(ctx.w.alex.id, done.id, queued.id)!.checks.find((c) => c.check.id === COOKIE.id)!;
    expect(vsQueued.headState).toBe('pending');
    expect(page(ctx, done, queued)).toContain('Requested; the run has not finished yet');

    const vsOther = ctx.reviews.compareRuns(ctx.w.alex.id, done.id, other.id)!;
    expect(vsOther.checks.find((c) => c.check.id === COOKIE.id)!.headState).toBe('not_requested');
    expect(vsOther.checks.find((c) => c.check.id === SOURCE.id)!.baseState).toBe('not_requested');
    expect(page(ctx, done, other)).toContain('Not requested in this run');
  });

  it('a finished run with no stored result for a requested check is "missing", not "not requested"', () => {
    const ctx = setup();
    const { store } = ctx.w;
    const make = (sha: string, n: number) => {
      const r = store.createRun({
        projectId: ctx.w.shop.id,
        userId: ctx.w.alex.id,
        mode: 'fixture',
        commitSha: sha,
        commitSummary: 'x',
        commitCommittedAt: null,
        checksRequested: [COOKIE],
        idempotencyKey: `rv_missing_result_${n}`,
        snapshotId: 'e'.repeat(64),
        commitRelations: {},
      });
      return store.updateRun(r.id, { state: 'complete', reconciled: true });
    };
    const base = make(C1, 1);
    store.saveRunResults(base.id, [cookieResult('pass')]);
    const head = make(C2, 2);
    const cmp = compareReports(store, store.getRunReportUnscoped(base.id)!, store.getRunReportUnscoped(head.id)!);
    expect(cmp.checks[0]!.headState).toBe('missing');
    expect(cmp.checks[0]!.observations[0]!.explanation).toContain('finished without a stored result');
  });
});
