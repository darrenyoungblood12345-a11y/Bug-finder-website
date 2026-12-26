import { describe, expect, it } from 'vitest';
import { LabRejectedError, LabUnavailableError } from '../../src/core/errors.ts';
import type { Run } from '../../src/core/types.ts';
import type { CheckRef, CheckResultV1, JobStatusV1 } from '../../src/lab/contract.ts';
import { createReviewService } from '../../src/reviews/index.ts';
import { reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { C1, C2, C3, COOKIE, COOKIE_KEY, SOURCE, SOURCE_KEY, cookieResult, eventsOf, scriptedLab, service, sourceResult, token, world } from './helpers.ts';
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

function cookieFinding(ctx: Ctx) {
  return ctx.w.store.findFinding(ctx.w.shop.id, COOKIE.id, COOKIE_KEY)!;
}

function types(ctx: Ctx, findingId: string) {
  return eventsOf(ctx.w.store, ctx.w.alex.id, findingId).map((e) => e.type);
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('1. results for checks the run never requested', () => {
  it('a result for an unrequested check is a lab_mismatch and fixes nothing', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    // The run on C2 asks only for the source check; the lab answers with a cookie pass.
    const bad = await run(ctx, C2, [cookieResult('pass')], [SOURCE]);
    expect(bad.state).toBe('failed');
    expect(bad.failure?.code).toBe('lab_mismatch');
    expect(ctx.w.store.getRunReport(ctx.w.alex.id, bad.id)?.checks).toEqual([]);
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(types(ctx, f.id)).toEqual(['opened']);
  });

  it('a source check reported as an assertion cannot open a finding that a later pass would "fix"', async () => {
    const ctx = setup();
    const asAssertion = (outcome: 'pass' | 'fail'): CheckResultV1 => ({ ...cookieResult(outcome), check: { ...SOURCE } });
    const first = await run(ctx, C1, [asAssertion('fail')], [SOURCE]);
    expect(first.failure?.code).toBe('lab_mismatch');
    const second = await run(ctx, C2, [asAssertion('pass')], [SOURCE]);
    expect(second.failure?.code).toBe('lab_mismatch');
    expect(ctx.w.store.listFindingsForProject(ctx.w.shop.id)).toEqual([]);
  });

  for (const [name, mutate] of [
    ['checks_requested', (s: JobStatusV1) => ({ ...s, checks_requested: [{ ...COOKIE }, { ...SOURCE }] })],
    ['checks_requested order', (s: JobStatusV1) => ({ ...s, checks_requested: [...s.checks_requested].reverse() })],
    ['idempotency_key', (s: JobStatusV1) => ({ ...s, idempotency_key: 'rv_someone_else_entirely' })],
    ['mode', (s: JobStatusV1) => ({ ...s, mode: 'live' as const })],
    ['job_id', (s: JobStatusV1) => ({ ...s, job_id: 'job_00000000someoneelse' })],
    ['snapshot_id', (s: JobStatusV1) => ({ ...s, source: { ...s.source, snapshot_id: 'f'.repeat(64) } })],
    ['result kind', (s: JobStatusV1) => ({ ...s, results: (s.results ?? []).map((r) => ({ ...r, kind: 'source_review' as const, outcome: 'nothing_flagged' as const, observations: [] })) })],
  ] as const) {
    it(`a status with a different ${name} is a lab_mismatch with no results stored`, async () => {
      const ctx = setup();
      await run(ctx, C1, [cookieResult('fail')]);
      const original = ctx.lab.status;
      ctx.lab.status = async (jobId) => {
        const s = await original(jobId);
        return s ? mutate(s) : s;
      };
      const checks = name === 'checks_requested order' ? [COOKIE, SOURCE] : [COOKIE];
      const results = name === 'checks_requested order' ? [cookieResult('pass'), sourceResult('nothing_flagged')] : [cookieResult('pass')];
      const bad = await run(ctx, C2, results, checks);
      expect(bad.state).toBe('failed');
      expect(bad.failure?.code).toBe('lab_mismatch');
      expect(ctx.w.store.getRunReport(ctx.w.alex.id, bad.id)?.checks).toEqual([]);
      expect(cookieFinding(ctx).status).toBe('open');
      expect(types(ctx, cookieFinding(ctx).id)).toEqual(['opened', 'not_evaluated']);
    });
  }

  it('reconciliation ignores stored results for checks the run did not request (defence in depth)', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    const stray = ctx.w.store.createRun({
      projectId: ctx.w.shop.id,
      userId: ctx.w.alex.id,
      mode: 'fixture',
      commitSha: C2,
      commitSummary: 'x',
      commitCommittedAt: null,
      checksRequested: [SOURCE],
      idempotencyKey: 'rv_handmade_stray_results_run',
      snapshotId: 'e'.repeat(64),
      commitRelations: { [C1]: 'ahead' },
    });
    ctx.w.store.transaction(() => {
      ctx.w.store.saveRunResults(stray.id, [cookieResult('pass'), sourceResult('nothing_flagged')]);
      reconcileCompletedRun(ctx.w.store, stray);
    });
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(types(ctx, f.id)).toEqual(['opened']);
  });
});

describe('2. a stale status never overwrites a finished run', () => {
  async function interleave(heldScript: Script) {
    const ctx = setup();
    ctx.lab.nextResults = [cookieResult('fail')];
    const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    const jobId = started.labJobId!;
    const final = ctx.lab.script.get(jobId)!;
    ctx.lab.script.set(jobId, heldScript);

    const original = ctx.lab.status;
    const answered = deferred();
    const gate = deferred();
    let calls = 0;
    ctx.lab.status = async (id) => {
      calls += 1;
      if (calls === 1) {
        // Sync A: read the stale answer now, deliver it only after sync B has finished.
        let answer: JobStatusV1 | null = null;
        let failure: unknown = null;
        try {
          answer = await original(id);
        } catch (err) {
          failure = err;
        }
        answered.resolve();
        await gate.promise;
        if (failure) throw failure;
        return answer;
      }
      return original(id);
    };

    // Syncs of one run are serialized within a process, so sync B runs in a second website
    // process on the same database: only the terminal guard keeps A's stale answer out.
    const otherProcess = service(ctx.w, ctx.lab);
    const syncA = ctx.reviews.syncRun(ctx.w.alex.id, started.id);
    await answered.promise;
    ctx.lab.script.set(jobId, final);
    const b = (await otherProcess.syncRun(ctx.w.alex.id, started.id))!;
    expect(b.state).toBe('complete');
    gate.resolve();
    const a = (await syncA)!;

    const stored = ctx.w.store.getRunUnscoped(started.id)!;
    expect(stored.state).toBe('complete');
    expect(stored.reconciled).toBe(true);
    expect(stored.labUnreachableSince).toBeNull();
    expect(a.state).toBe('complete');
    expect(ctx.w.store.listActiveRuns().map((r) => r.id)).not.toContain(started.id);
    expect(types(ctx, cookieFinding(ctx).id)).toEqual(['opened']);
  }

  it('a delayed "running" answer lands after completion and changes nothing', async () => {
    await interleave({ kind: 'status', state: 'running' });
  });

  it('a delayed "unreachable" answer lands after completion and changes nothing', async () => {
    await interleave({ kind: 'unreachable' });
  });
});

describe('3. verified fixed must be ahead of every commit where the problem was seen', () => {
  it('fail on C3, fail on C1, pass on C2 is not a fix, and names C3', async () => {
    const ctx = setup();
    await run(ctx, C3, [cookieResult('fail')]);
    const onC1 = await run(ctx, C1, [cookieResult('fail')]);
    expect(cookieFinding(ctx).lastSeenCommitSha).toBe(C1);
    const onC2 = await run(ctx, C2, [cookieResult('pass')]);
    expect(onC2.commitRelations[C3]).toBe('behind');
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(f.resolvedRunId).toBeNull();
    expect(f.lastSeenRunId).toBe(onC1.id);
    expect(types(ctx, f.id)).toEqual(['opened', 'observed_again', 'passed_unrelated_commit']);
    const detail = eventsOf(ctx.w.store, ctx.w.alex.id, f.id)[2]!.detail;
    expect(detail).toContain(C3.slice(0, 7));
    expect(detail).toContain('behind');

    // Pairwise C1 -> C2 passed on a newer commit, but the finding is still open, so it is not "fixed".
    const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, onC1.id, onC2.id)!;
    const obs = cmp.checks[0]!.observations.find((o) => o.key === COOKIE_KEY)!;
    expect(obs.change).toBe('passed_finding_open');
    expect(obs.findingStatus).toBe('open');
    expect(obs.findingId).toBe(f.id);
    expect(obs.explanation).toMatch(/still open/);
    expect(obs.explanation).toContain(C3.slice(0, 7));
  });

  it('a pass on a commit ahead of every observed commit is verified fixed', async () => {
    const ctx = setup();
    await run(ctx, C2, [cookieResult('fail')]);
    const onC1 = await run(ctx, C1, [cookieResult('fail')]);
    const onC3 = await run(ctx, C3, [cookieResult('pass')]);
    const f = cookieFinding(ctx);
    expect(f.status).toBe('verified_fixed');
    expect(f.resolvedRunId).toBe(onC3.id);
    const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, onC1.id, onC3.id)!;
    const obs = cmp.checks[0]!.observations.find((o) => o.key === COOKIE_KEY)!;
    expect(obs.change).toBe('fixed');
    expect(obs.explanation).not.toMatch(/still open/);
  });

  it('an identical observed commit wins: passed_same_commit', async () => {
    const ctx = setup();
    await run(ctx, C3, [cookieResult('fail')]);
    await run(ctx, C1, [cookieResult('fail')]);
    await run(ctx, C1, [cookieResult('pass')]);
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(types(ctx, f.id)).toEqual(['opened', 'observed_again', 'passed_same_commit']);
  });

  // Changed deliberately: every observation counts, whenever it was stored (one resolving run
  // must descend from all of them), so a pass on a commit not known to descend from C1 does
  // not resolve it even though C1 was settled once before.
  // C3 is on another branch than C1 and C2 (a C3 descending from C2 would descend from C1 too:
  // ancestry is chained). The pass on C3 is blocked by C1, observed before the resolution.
  it('every observation counts, also those before an earlier resolution', async () => {
    const ctx = setup();
    ctx.w.github.relationOverrides.set(`${C1}>${C3}`, 'diverged');
    ctx.w.github.relationOverrides.set(`${C2}>${C3}`, 'diverged');
    await run(ctx, C1, [cookieResult('fail')]);
    await run(ctx, C2, [cookieResult('pass')]);
    expect(cookieFinding(ctx).status).toBe('verified_fixed');
    await run(ctx, C2, [cookieResult('fail')]);
    expect(cookieFinding(ctx).status).toBe('open');
    const onC3 = await run(ctx, C3, [cookieResult('pass')]);
    expect(onC3.commitRelations[C1]).toBe('diverged');
    expect(cookieFinding(ctx).status).toBe('open');
    const events = eventsOf(ctx.w.store, ctx.w.alex.id, cookieFinding(ctx).id);
    expect(events.map((e) => e.type)).toEqual(['opened', 'verified_fixed', 'reopened', 'passed_unrelated_commit']);
    expect(events[3]!.detail).toContain(`commit ${C1.slice(0, 7)}`);
  });

  it('source suspicions follow the same rule', async () => {
    const ctx = setup();
    await run(ctx, C3, [sourceResult('flagged')]);
    const onC1 = await run(ctx, C1, [sourceResult('flagged')]);
    // A source review that read every file; without coverage, not flagging proves nothing.
    const reviewed = { ...sourceResult('nothing_flagged'), coverage: { complete: true, unreviewed_paths: [], indeterminate: false } };
    const onC2 = await run(ctx, C2, [reviewed]);
    const f = ctx.w.store.findFinding(ctx.w.shop.id, SOURCE.id, SOURCE_KEY)!;
    expect(f.status).toBe('open');
    const events = eventsOf(ctx.w.store, ctx.w.alex.id, f.id);
    expect(events.map((e) => e.type)).toEqual(['opened', 'observed_again', 'passed_unrelated_commit']);
    expect(events[2]!.detail).toContain(C3.slice(0, 7));
    expect(events[2]!.detail).not.toMatch(/\bpassed\b|\bfixed\b/i);
    const obs = ctx.reviews.compareRuns(ctx.w.alex.id, onC1.id, onC2.id)!.checks[0]!.observations[0]!;
    // Pairwise C1 -> C2 is not flagged on a newer commit, but the finding is still open.
    expect(obs.change).toBe('not_flagged_finding_open');
    expect(obs.explanation).toMatch(/still open/);
    expect(obs.explanation).toContain(C3.slice(0, 7));
  });

  it('startReview computes relations for observed commits of open findings beyond the 20 most recent', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    for (let i = 0; i < 25; i += 1) {
      ctx.w.clock.advance(1000);
      const filler = ctx.w.store.createRun({
        projectId: ctx.w.shop.id,
        userId: ctx.w.alex.id,
        mode: 'fixture',
        commitSha: i.toString(16).padStart(40, 'e'),
        commitSummary: 'x',
        commitCommittedAt: null,
        checksRequested: [SOURCE],
        idempotencyKey: `rv_handmade_filler_${i}`,
        snapshotId: 'e'.repeat(64),
        commitRelations: {},
      });
      ctx.w.store.updateRun(filler.id, { state: 'complete' });
    }
    const head = await run(ctx, C2, [cookieResult('pass')]);
    expect(Object.keys(head.commitRelations)).toHaveLength(21);
    expect(head.commitRelations[C1]).toBe('ahead');
    expect(cookieFinding(ctx).status).toBe('verified_fixed');
  });
});

describe('4. compare: a failing assertion that does not report the key never evaluated it', () => {
  it('base failed on another item, head passed: not_evaluated', async () => {
    const ctx = setup();
    const a = await run(ctx, C1, [cookieResult('fail', { otherKeyViolated: true })]);
    const b = await run(ctx, C2, [cookieResult('pass')]);
    const obs = ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations.find((o) => o.key === COOKIE_KEY)!;
    expect(obs.change).toBe('not_evaluated');
    expect(obs.explanation).toMatch(/base run/);
    expect(obs.explanation).toMatch(/not a pass and not a fix/);
  });

  it('base passed, head failed on another item: not_evaluated', async () => {
    const ctx = setup();
    const a = await run(ctx, C1, [cookieResult('pass')]);
    const b = await run(ctx, C2, [cookieResult('fail', { otherKeyViolated: true })]);
    const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!;
    const obs = cmp.checks[0]!.observations.find((o) => o.key === COOKIE_KEY)!;
    expect(obs.change).toBe('not_evaluated');
    expect(obs.explanation).toMatch(/head run/);
    expect(cmp.checks[0]!.observations.find((o) => o.key === 'sign-in:cookie:other')!.change).toBe('not_evaluated');
  });
});

describe('5. a rejected lab answer while syncing', () => {
  it('records labUnreachableSince, keeps the state, warns, and does not throw', async () => {
    const ctx = setup();
    const warnings: string[] = [];
    const reviews = createReviewService({
      store: ctx.w.store,
      github: ctx.w.github,
      lab: ctx.lab,
      mode: 'fixture',
      clock: ctx.w.clock,
      logger: { info() {}, warn: (m) => warnings.push(m), error() {} },
    });
    const started = (await reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    ctx.lab.status = async () => {
      throw new LabRejectedError('invalid_response', 'The lab answered with something unreadable.');
    };
    const synced = (await reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(synced.state).toBe('queued');
    expect(synced.labUnreachableSince).toBe('2026-12-19T12:00:00.000Z');
    expect(warnings.some((w) => w.includes('invalid_response'))).toBe(true);
    ctx.w.clock.advance(5000);
    await expect(reviews.syncActiveRuns()).resolves.toBeUndefined();
    expect(ctx.w.store.getRunUnscoped(started.id)?.labUnreachableSince).toBe('2026-12-19T12:00:00.000Z');
  });
});

describe('6. createRun failing after the lab accepted the job', () => {
  it('discards the snapshot and rethrows', async () => {
    const ctx = setup();
    ctx.w.store.createRun = () => {
      throw new Error('disk full');
    };
    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toThrow('disk full');
    // The run is recorded before the lab is called, so a failed record never reaches the lab.
    expect(ctx.lab.submits).toBe(0);
    expect(ctx.w.github.discarded).toHaveLength(1);
  });

  it('keeps the snapshot when another active run still uses it', async () => {
    const ctx = setup();
    (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    ctx.w.store.createRun = () => {
      throw new Error('disk full');
    };
    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toThrow('disk full');
    expect(ctx.w.github.discarded).toEqual([]);
  });
});

describe('7. remaining coverage', () => {
  it('compareRuns: not_flagged_not_newer', async () => {
    const ctx = setup();
    const a = await run(ctx, C2, [sourceResult('flagged')]);
    const b = await run(ctx, C1, [sourceResult('nothing_flagged')]);
    const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!;
    expect(cmp.relation).toBe('behind');
    const obs = cmp.checks[0]!.observations[0]!;
    expect(obs.change).toBe('not_flagged_not_newer');
    expect(obs.explanation).toMatch(/does not count as resolved/);
  });

  it('compareRuns: unchanged_ok', async () => {
    const ctx = setup();
    const a = await run(ctx, C1, [cookieResult('pass')]);
    const b = await run(ctx, C2, [cookieResult('pass')]);
    const obs = ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!.checks[0]!.observations[0]!;
    expect(obs.change).toBe('unchanged_ok');
    expect(obs.findingId).toBeNull();
  });

  it('two concurrent startReview calls with the same token share one run, one submit, one snapshot', async () => {
    const ctx = setup();
    const input = { commitSha: C1, checks: [COOKIE], requestToken: token() };
    const [a, b] = await Promise.all([
      ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, input),
      ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, input),
    ]);
    expect(b.run.id).toBe(a.run.id);
    expect(ctx.lab.submits).toBe(1);
    expect(ctx.w.github.calls.prepareSnapshot).toBe(1);
    expect(ctx.w.store.listRuns(ctx.w.alex.id, ctx.w.shop.id)).toHaveLength(1);
    expect(ctx.w.github.discarded).toEqual([]);
  });

  it('a lab that is unavailable while syncing still only marks the run', async () => {
    const ctx = setup();
    const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    ctx.lab.status = async () => {
      throw new LabUnavailableError();
    };
    const synced = (await ctx.reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(synced.state).toBe('queued');
    expect(synced.labUnreachableSince).not.toBeNull();
  });
});
