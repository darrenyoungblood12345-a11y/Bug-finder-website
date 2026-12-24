import { describe, expect, it } from 'vitest';
import { AccessRevokedError, GitHubAuthRequiredError, LabUnavailableError, NotFoundError, RepoNotApprovedError, ValidationError } from '../../src/core/errors.ts';
import type { Run } from '../../src/core/types.ts';
import type { CheckRef, CheckResultV1 } from '../../src/lab/contract.ts';
import { CHECK_CATALOG } from '../../src/checks/catalog.ts';
import { fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { idempotencyKeyFor } from '../../src/reviews/index.ts';
import {
  C1,
  C2,
  C3,
  COOKIE,
  COOKIE_KEY,
  MODEL,
  SHOP,
  SOURCE,
  SOURCE_KEY,
  cookieResult,
  eventsOf,
  scriptedLab,
  service,
  sourceResult,
  token,
  world,
} from './helpers.ts';
import type { Script, ScriptedLab, World } from './helpers.ts';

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

describe('finding reconciliation with a scripted lab', () => {
  it('a pass on the same commit is not a fix', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    const again = await run(ctx, C1, [cookieResult('pass')]);
    expect(again.commitRelations[C1]).toBe('identical');
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(types(ctx, f.id)).toEqual(['opened', 'passed_same_commit']);
  });

  it('a pass on an older commit is not a fix', async () => {
    const ctx = setup();
    await run(ctx, C2, [cookieResult('fail')]);
    const older = await run(ctx, C1, [cookieResult('pass')]);
    expect(older.commitRelations[C2]).toBe('behind');
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(types(ctx, f.id)).toEqual(['opened', 'passed_unrelated_commit']);
    const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, ctx.w.store.getRun(ctx.w.alex.id, f.firstRunId)!.id, older.id)!;
    expect(cmp.relation).toBe('behind');
    expect(cmp.checks[0]?.observations[0]?.change).toBe('passed_not_newer');
    expect(cmp.checks[0]?.observations[0]?.explanation).toMatch(/does not count as a fix/);
  });

  it('a pass on diverged history is not a fix', async () => {
    const ctx = setup();
    ctx.w.github.relationOverrides.set(`${C1}>${C2}`, 'diverged');
    await run(ctx, C1, [cookieResult('fail')]);
    const head = await run(ctx, C2, [cookieResult('pass')]);
    expect(head.commitRelations[C1]).toBe('diverged');
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(types(ctx, f.id)).toEqual(['opened', 'passed_unrelated_commit']);
  });

  it('a failing compare call leaves the relation unknown, which is not a fix', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    ctx.w.github.failCompare = true;
    const head = await run(ctx, C2, [cookieResult('pass')]);
    expect(head.commitRelations[C1]).toBe('unknown');
    expect(cookieFinding(ctx).status).toBe('open');
  });

  it('a run that requests only a different check adds no events', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    await run(ctx, C2, [sourceResult('nothing_flagged')]);
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(types(ctx, f.id)).toEqual(['opened']);
  });

  it('skipped and unsupported outcomes are recorded as not evaluated', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    await run(ctx, C2, [cookieResult('skipped')]);
    await run(ctx, C2, [cookieResult('unsupported')]);
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(types(ctx, f.id)).toEqual(['opened', 'not_evaluated', 'not_evaluated']);
    const events = eventsOf(ctx.w.store, ctx.w.alex.id, f.id);
    expect(events[1]?.detail).toContain('skipped');
    expect(events[1]?.detail).toContain('Scripted skipped reason');
    expect(events[2]?.detail).toContain('unsupported');
  });

  it('a fail that does not mention the key is neither a pass nor a fix', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    await run(ctx, C2, [cookieResult('fail', { otherKeyViolated: true })]);
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(types(ctx, f.id)).toEqual(['opened']);
  });

  it('a failed lab job marks open findings not evaluated and stores no results', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    const failed = await run(ctx, C2, { kind: 'failed', failure: { code: 'worker_interrupted', message: 'The worker stopped twice.' } });
    expect(failed.state).toBe('failed');
    expect(failed.failure?.code).toBe('worker_interrupted');
    expect(failed.finishedAt).not.toBeNull();
    expect(ctx.w.store.getRunReport(ctx.w.alex.id, failed.id)?.checks).toEqual([]);
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(types(ctx, f.id)).toEqual(['opened', 'not_evaluated']);
    expect(eventsOf(ctx.w.store, ctx.w.alex.id, f.id)[1]?.detail).toContain('worker_interrupted');
    expect(ctx.w.github.discarded).toContain(failed.snapshotId);

    const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, f.firstRunId, failed.id)!;
    expect(cmp.checks[0]?.head).toBeNull();
    expect(cmp.checks[0]?.observations[0]?.change).toBe('not_evaluated');
    expect(cmp.checks[0]?.observations[0]?.explanation).toContain('did not finish');
  });

  it('reopens a fixed finding when it fails again on a newer commit', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    const fixedRun = await run(ctx, C2, [cookieResult('pass')]);
    expect(cookieFinding(ctx).status).toBe('verified_fixed');
    expect(cookieFinding(ctx).resolvedRunId).toBe(fixedRun.id);
    const broken = await run(ctx, C3, [cookieResult('fail')]);
    const f = cookieFinding(ctx);
    expect(f.status).toBe('open');
    expect(f.resolvedRunId).toBeNull();
    expect(f.lastSeenRunId).toBe(broken.id);
    expect(f.lastSeenCommitSha).toBe(C3);
    expect(types(ctx, f.id)).toEqual(['opened', 'verified_fixed', 'reopened']);
    const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, fixedRun.id, broken.id)!;
    expect(cmp.checks[0]?.observations[0]?.change).toBe('new');
  });

  it('observes an open finding again and keeps it open', async () => {
    const ctx = setup();
    const a = await run(ctx, C1, [cookieResult('fail')]);
    const b = await run(ctx, C2, [cookieResult('fail')]);
    const f = cookieFinding(ctx);
    expect(f.lastSeenRunId).toBe(b.id);
    expect(f.firstRunId).toBe(a.id);
    expect(types(ctx, f.id)).toEqual(['opened', 'observed_again']);
    const cmp = ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)!;
    expect(cmp.checks[0]?.observations[0]?.change).toBe('still_present');
  });

  it('source suspicions are "not flagged", never "fixed", and only on newer commits', async () => {
    const ctx = setup();
    await run(ctx, C2, [sourceResult('flagged')]);
    await run(ctx, C1, [sourceResult('nothing_flagged')]);
    const f = ctx.w.store.findFinding(ctx.w.shop.id, SOURCE.id, SOURCE_KEY)!;
    expect(f.kind).toBe('source_suspicion');
    expect(f.status).toBe('open');
    await run(ctx, C3, [sourceResult('skipped')]);
    // Only a review that shows it read the file can stop flagging it.
    const head = await run(ctx, C3, [{ ...sourceResult('nothing_flagged'), coverage: { complete: true, unreviewed_paths: [], indeterminate: false } }]);
    const after = ctx.w.store.getFinding(ctx.w.alex.id, f.id)!;
    expect(after.finding.status).toBe('no_longer_flagged');
    expect(after.finding.resolvedRunId).toBe(head.id);
    expect(after.events.map((e) => e.type)).toEqual(['opened', 'passed_unrelated_commit', 'not_evaluated', 'no_longer_flagged']);
    for (const e of after.events.slice(1)) expect(e.detail).not.toMatch(/\bpassed\b|\bfixed\b/i);
    expect(after.events[1]?.detail).toMatch(/not flag/);
  });
});

describe('sync', () => {
  it('copies queued and running state, then completes once', async () => {
    const ctx = setup();
    ctx.lab.nextResults = [cookieResult('fail')];
    const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    expect(started.state).toBe('queued');
    expect(started.labJobId).toMatch(/^job_/);
    const jobId = started.labJobId!;
    const final = ctx.lab.script.get(jobId)!;

    ctx.lab.script.set(jobId, { kind: 'status', state: 'running' });
    const running = (await ctx.reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(running.state).toBe('running');
    expect(running.startedAt).not.toBeNull();
    expect(running.labWorkerId).toBe('scripted');

    ctx.lab.script.set(jobId, final);
    const done = (await ctx.reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(done.state).toBe('complete');
    expect(done.reconciled).toBe(true);
    const f = cookieFinding(ctx);
    expect(types(ctx, f.id)).toEqual(['opened']);

    const calls = ctx.lab.statusCalls;
    const again = (await ctx.reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(again.state).toBe('complete');
    expect(ctx.lab.statusCalls).toBe(calls);
    await ctx.reviews.syncActiveRuns();
    expect(types(ctx, f.id)).toEqual(['opened']);
    expect(ctx.w.store.listFindingEventsForRun(ctx.w.alex.id, started.id)).toHaveLength(1);
  });

  it('keeps the state while the lab is unreachable, then clears the marker', async () => {
    const ctx = setup();
    ctx.lab.nextScript = { kind: 'unreachable' };
    const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    const first = (await ctx.reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(first.state).toBe('queued');
    expect(first.labUnreachableSince).toBe('2026-12-19T12:00:00.000Z');
    ctx.w.clock.advance(60_000);
    const second = (await ctx.reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(second.labUnreachableSince).toBe('2026-12-19T12:00:00.000Z');
    expect(second.state).toBe('queued');

    ctx.lab.script.set(started.labJobId!, { kind: 'status', state: 'running' });
    const back = (await ctx.reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(back.state).toBe('running');
    expect(back.labUnreachableSince).toBeNull();
  });

  it('fails the run when the lab does not know the job for a whole day', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    const waiting = await run(ctx, C2, { kind: 'null' });
    expect(waiting.state).toBe('queued');
    expect(types(ctx, cookieFinding(ctx).id)).toEqual(['opened']);
    ctx.w.clock.advance(24 * 3_600_000);
    const lost = (await ctx.reviews.syncRun(ctx.w.alex.id, waiting.id))!;
    expect(lost.state).toBe('failed');
    expect(lost.failure?.code).toBe('lab_lost_job');
    expect(lost.finishedAt).not.toBeNull();
    expect(types(ctx, cookieFinding(ctx).id)).toEqual(['opened', 'not_evaluated']);
  });

  it('refuses results for a different commit', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    const mismatch = await run(ctx, C2, { kind: 'mismatch', results: [cookieResult('pass')] });
    expect(mismatch.state).toBe('failed');
    expect(mismatch.failure?.code).toBe('lab_mismatch');
    expect(ctx.w.store.getRunReport(ctx.w.alex.id, mismatch.id)?.checks).toEqual([]);
    expect(cookieFinding(ctx).status).toBe('open');
    expect(types(ctx, cookieFinding(ctx).id)).toEqual(['opened', 'not_evaluated']);
  });

  it('syncActiveRuns syncs every active run and never throws', async () => {
    const ctx = setup();
    ctx.lab.nextResults = [cookieResult('fail')];
    const a = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    ctx.lab.nextResults = [cookieResult('pass')];
    const b = (await ctx.reviews.startReview(ctx.w.blake, ctx.w.blakeShop.id, { commitSha: C2, checks: [COOKIE], requestToken: token() })).run;
    const broken = ctx.w.store.createRun({
      projectId: ctx.w.shop.id,
      userId: ctx.w.alex.id,
      mode: 'fixture',
      commitSha: C2,
      commitSummary: 'x',
      commitCommittedAt: null,
      checksRequested: [COOKIE],
      idempotencyKey: 'rv_handmade_run_without_job',
      snapshotId: 'e'.repeat(64),
      commitRelations: {},
    });
    const original = ctx.lab.status;
    let calls = 0;
    ctx.lab.status = async (jobId) => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return original(jobId);
    };
    // A run without a job id was never confirmed by the lab: it is submitted again, not failed.
    ctx.lab.nextScript = { kind: 'status', state: 'queued' };
    await expect(ctx.reviews.syncActiveRuns()).resolves.toBeUndefined();
    expect(ctx.w.store.getRunUnscoped(a.id)?.state).toBe('queued');
    expect(ctx.w.store.getRunUnscoped(b.id)?.state).toBe('complete');
    expect(ctx.w.store.getRunUnscoped(broken.id)?.state).toBe('queued');
    expect(ctx.w.store.getRunUnscoped(broken.id)?.labJobId).toMatch(/^job_/);
  });
});

describe('startReview', () => {
  it('returns the same run for a repeated request token', async () => {
    const ctx = setup();
    ctx.lab.nextResults = [cookieResult('fail')];
    const input = { commitSha: C1, checks: [COOKIE], requestToken: token() };
    const a = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, input)).run;
    const b = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, input)).run;
    expect(b.id).toBe(a.id);
    expect(ctx.lab.submits).toBe(1);
    expect(ctx.w.github.calls.prepareSnapshot).toBe(1);
    expect(ctx.w.github.calls.checkRepoAccess).toBe(1);
    expect(a.idempotencyKey).toBe(idempotencyKeyFor(ctx.w.alex.id, ctx.w.shop.id, input.requestToken));
    expect(a.idempotencyKey).toHaveLength(60);
  });

  it('builds the job request from the project, never from free text', async () => {
    const ctx = setup();
    const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, {
      commitSha: C1,
      checks: [MODEL, COOKIE, SOURCE],
      requestToken: token(),
    })).run;
    const req = ctx.lab.requests[0]!;
    expect(req).toMatchObject({
      contract_version: '1',
      mode: 'fixture',
      idempotency_key: started.idempotencyKey,
      subject: { user_ref: ctx.w.alex.id, project_ref: ctx.w.shop.id },
      source: { repository: SHOP.fullName, commit_sha: C1, snapshot_id: fixtureSnapshotId(SHOP.fullName, C1) },
      submitted_at: '2026-12-19T12:00:00.000Z',
    });
    // Catalog order, whatever order they were asked in.
    const inCatalogOrder = CHECK_CATALOG.map((e) => e.ref).filter((ref) => [MODEL, COOKIE, SOURCE].some((c) => c.id === ref.id));
    expect(inCatalogOrder).toHaveLength(3);
    expect(req.checks).toEqual(inCatalogOrder);
    expect(started.checksRequested).toEqual(inCatalogOrder);
    expect(started.commitSummary).toBe(SHOP.commits[0]!.summary);
    expect(ctx.w.store.getProject(ctx.w.alex.id, ctx.w.shop.id)?.accessState).toBe('ok');
  });

  it('a request key that belongs to someone else is refused', async () => {
    const ctx = setup();
    const requestToken = token();
    ctx.w.store.createRun({
      projectId: ctx.w.blakeShop.id,
      userId: ctx.w.blake.id,
      mode: 'fixture',
      commitSha: C1,
      commitSummary: 'x',
      commitCommittedAt: null,
      checksRequested: [COOKIE],
      idempotencyKey: idempotencyKeyFor(ctx.w.alex.id, ctx.w.shop.id, requestToken),
      snapshotId: 'e'.repeat(64),
      commitRelations: {},
    });
    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken })).rejects.toBeInstanceOf(ValidationError);
    expect(ctx.lab.submits).toBe(0);
  });

  it('the same token in another project starts a separate run', async () => {
    const ctx = setup();
    const requestToken = token();
    (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken })).run;
    // Same token, different project: the key differs, so this is simply a new run.
    const other = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.notes.id, { commitSha: 'd4c6b8a0e2f4d6c8b0a2e4f6d8c0b2a4e6f8d0c2', checks: [COOKIE], requestToken })).run;
    expect(other.projectId).toBe(ctx.w.notes.id);
  });

  it('refuses when access was revoked and records it', async () => {
    const ctx = setup();
    ctx.w.github.revoked = true;
    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toBeInstanceOf(AccessRevokedError);
    expect(ctx.w.store.getProject(ctx.w.alex.id, ctx.w.shop.id)?.accessState).toBe('revoked');
    expect(ctx.lab.submits).toBe(0);
    expect(ctx.w.github.calls.prepareSnapshot).toBe(0);
  });

  it('propagates GitHub sign-in and approval errors', async () => {
    const ctx = setup();
    ctx.w.github.checkRepoAccess = async () => {
      throw new GitHubAuthRequiredError();
    };
    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toBeInstanceOf(GitHubAuthRequiredError);
    ctx.w.github.checkRepoAccess = async () => {
      throw new RepoNotApprovedError();
    };
    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toBeInstanceOf(RepoNotApprovedError);
    expect(ctx.lab.submits).toBe(0);
  });

  it('validates the input', async () => {
    const ctx = setup();
    const start = (input: Record<string, unknown>) =>
      ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token(), ...input } as never);
    await expect(start({ commitSha: '0'.repeat(40) })).rejects.toThrow('Unknown commit');
    await expect(start({ commitSha: C1.toUpperCase() })).rejects.toBeInstanceOf(ValidationError);
    await expect(start({ commitSha: C1.slice(0, 7) })).rejects.toBeInstanceOf(ValidationError);
    await expect(start({ checks: [{ id: 'no-such-check', version: '1' }] })).rejects.toBeInstanceOf(ValidationError);
    await expect(start({ checks: [{ id: COOKIE.id, version: '2' }] })).rejects.toBeInstanceOf(ValidationError);
    await expect(start({ checks: [] })).rejects.toBeInstanceOf(ValidationError);
    await expect(start({ checks: [COOKIE, { ...COOKIE }] })).rejects.toBeInstanceOf(ValidationError);
    await expect(start({ checks: 'all' })).rejects.toBeInstanceOf(ValidationError);
    await expect(start({ requestToken: 'short' })).rejects.toBeInstanceOf(ValidationError);
    await expect(start({ requestToken: 'has spaces in it, sadly' })).rejects.toBeInstanceOf(ValidationError);
    expect(ctx.lab.submits).toBe(0);
    expect(ctx.w.store.listRuns(ctx.w.alex.id, ctx.w.shop.id)).toHaveLength(0);
  });

  it('records nothing when the lab is offline and does not prepare a snapshot', async () => {
    const ctx = setup();
    ctx.lab.offline = true;
    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toBeInstanceOf(LabUnavailableError);
    expect(ctx.w.store.listRuns(ctx.w.alex.id, ctx.w.shop.id)).toHaveLength(0);
    // The lab's health is checked first, so nothing is downloaded and nothing reaches the lab.
    expect(ctx.w.github.calls.prepareSnapshot).toBe(0);
    expect(ctx.lab.submits).toBe(0);
  });

  it('computes relations only against distinct earlier commits', async () => {
    const ctx = setup();
    await run(ctx, C1, [cookieResult('fail')]);
    await run(ctx, C1, [cookieResult('fail')]);
    const before = ctx.w.github.calls.compareCommits;
    const third = await run(ctx, C2, [cookieResult('pass')]);
    expect(ctx.w.github.calls.compareCommits - before).toBe(1);
    expect(third.commitRelations).toEqual({ [C1]: 'ahead' });
  });
});

describe('ownership', () => {
  it("another user's project is not found", async () => {
    const ctx = setup();
    await expect(ctx.reviews.startReview(ctx.w.blake, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toBeInstanceOf(NotFoundError);
    await expect(ctx.reviews.startReview(ctx.w.alex, 'prj_doesnotexist000', { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toBeInstanceOf(NotFoundError);
    expect(await ctx.reviews.refreshAccess(ctx.w.blake, ctx.w.shop.id)).toBeNull();
  });

  it('a project in the other mode is not found', async () => {
    const ctx = setup();
    const live = ctx.w.store.createProject({ userId: ctx.w.alex.id, mode: 'live', repoId: 5, repoFullName: 'example/app', installationId: 1, defaultBranch: 'main' });
    await expect(ctx.reviews.startReview(ctx.w.alex, live.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("syncRun and compareRuns return null for another user's runs or across projects", async () => {
    const ctx = setup();
    const a = await run(ctx, C1, [cookieResult('fail')]);
    const b = await run(ctx, C2, [cookieResult('pass')]);
    expect(await ctx.reviews.syncRun(ctx.w.blake.id, a.id)).toBeNull();
    expect(ctx.reviews.compareRuns(ctx.w.blake.id, a.id, b.id)).toBeNull();
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, b.id)).not.toBeNull();

    ctx.lab.nextResults = [cookieResult('pass')];
    const notesRun = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.notes.id, { commitSha: 'd4c6b8a0e2f4d6c8b0a2e4f6d8c0b2a4e6f8d0c2', checks: [COOKIE], requestToken: token() })).run;
    expect(ctx.reviews.compareRuns(ctx.w.alex.id, a.id, notesRun.id)).toBeNull();

    const requestToken = token();
    (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken })).run;
    // Blake reusing Alex's token gets a different key, so it does not reach Alex's run.
    const blakeRun = (await ctx.reviews.startReview(ctx.w.blake, ctx.w.blakeShop.id, { commitSha: C1, checks: [COOKIE], requestToken })).run;
    expect(blakeRun.userId).toBe(ctx.w.blake.id);
  });
});

describe('catalog, lab status and access refresh', () => {
  it('listChecks returns a fresh copy of the catalog', () => {
    const { reviews } = setup();
    const list = reviews.listChecks();
    expect(list.map((e) => e.ref)).toEqual(CHECK_CATALOG.map((e) => e.ref));
    list.pop();
    expect(reviews.listChecks()).toHaveLength(CHECK_CATALOG.length);
  });

  it('labStatus reports online only when the lab is ok', async () => {
    const ctx = setup();
    expect(await ctx.reviews.labStatus()).toEqual({ online: true, detail: null, checks: CHECK_CATALOG.map((e) => e.ref) });
    ctx.lab.offline = true;
    const off = await ctx.reviews.labStatus();
    expect(off.online).toBe(false);
    expect(off.detail).toBeTruthy();
    const notOk = service(ctx.w, {
      ...ctx.lab,
      health: async () => ({
        online: true,
        health: { contract_version: '1', ok: false, worker_id: 'w', runner: 'fixture', checks: [], queued: 0, running: 0, detail: null },
      }),
    } as ScriptedLab);
    const status = await notOk.labStatus();
    expect(status.online).toBe(false);
    expect(status.detail).toBeTruthy();
  });

  it('refreshAccess records ok, revoked, and keeps the state on other errors', async () => {
    const ctx = setup();
    expect((await ctx.reviews.refreshAccess(ctx.w.alex, ctx.w.shop.id))?.accessState).toBe('ok');
    ctx.w.github.revoked = true;
    expect((await ctx.reviews.refreshAccess(ctx.w.alex, ctx.w.shop.id))?.accessState).toBe('revoked');
    ctx.w.github.revoked = false;
    ctx.w.github.checkRepoAccess = async () => {
      throw new Error('network down');
    };
    expect((await ctx.reviews.refreshAccess(ctx.w.alex, ctx.w.shop.id))?.accessState).toBe('revoked');
    ctx.w.github.checkRepoAccess = async () => {
      throw new RepoNotApprovedError();
    };
    ctx.w.store.setProjectAccess(ctx.w.shop.id, 'ok', '2026-12-19T12:00:00.000Z');
    expect((await ctx.reviews.refreshAccess(ctx.w.alex, ctx.w.shop.id))?.accessState).toBe('revoked');
    ctx.w.github.checkRepoAccess = async () => {
      throw new GitHubAuthRequiredError();
    };
    await expect(ctx.reviews.refreshAccess(ctx.w.alex, ctx.w.shop.id)).rejects.toBeInstanceOf(GitHubAuthRequiredError);
  });
});
