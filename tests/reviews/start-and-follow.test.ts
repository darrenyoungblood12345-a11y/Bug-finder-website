import { afterEach, describe, expect, it } from 'vitest';
import { LabRejectedError, LabUnavailableError } from '../../src/core/errors.ts';
import type { LabAdapter, ReviewService } from '../../src/core/ports.ts';
import type { Run } from '../../src/core/types.ts';
import { CONTRACT_VERSION } from '../../src/lab/contract.ts';
import type { JobAcceptedV1, JobRequestV1, JobStatusV1 } from '../../src/lab/contract.ts';
import { createInProcessLabAdapter } from '../../src/lab/adapters.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import { RequestTokenConflictError, idempotencyKeyFor } from '../../src/reviews/index.ts';
import { fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { ALL_CHECKS, C1, C2, COOKIE, SHOP, SOURCE, cookieResult, quietLogger, scriptedLab, service, token, world } from './helpers.ts';
import type { World } from './helpers.ts';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Lets pending promise callbacks run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function setup() {
  const w = world();
  const lab = scriptedLab();
  const reviews = service(w, lab);
  return { w, lab, reviews };
}

const engines: LabEngine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

function fixtureEngine(): LabEngine {
  const engine = createLabEngine({ executor: createFixtureExecutor(), jobs: createMemoryJobStore(), workerId: 'test', maxAttempts: 2, jobTimeoutMs: 30000, logger: quietLogger });
  engine.start();
  engines.push(engine);
  return engine;
}

const SNAPSHOT_C1 = fixtureSnapshotId(SHOP.fullName, C1);

describe('snapshot-cleanup-misses-pending-reviews: a finishing review keeps a pending review snapshot', () => {
  it('keeps the archive while a second review of the same commit is still preparing it', async () => {
    const ctx = setup();
    ctx.lab.nextResults = [cookieResult('fail')];
    const a = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;

    const original = ctx.w.github.prepareSnapshot.bind(ctx.w.github);
    const gate = deferred();
    const preparing = deferred();
    ctx.w.github.prepareSnapshot = async (...args) => {
      preparing.resolve();
      await gate.promise;
      return original(...args);
    };
    const b = ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
    await preparing.promise;

    expect((await ctx.reviews.syncRun(ctx.w.alex.id, a.id))?.state).toBe('complete');
    expect(ctx.w.github.discarded).toEqual([]);

    gate.resolve();
    const second = (await b).run;
    await settle();
    expect(ctx.w.github.discarded).toEqual([]);
    expect(second.snapshotId).toBe(SNAPSHOT_C1);

    expect((await ctx.reviews.syncRun(ctx.w.alex.id, second.id))?.state).not.toBe('queued');
    expect(ctx.w.github.discarded).toEqual([SNAPSHOT_C1]);
  });

  it('keeps the archive while the lab has not yet answered the second submission', async () => {
    const ctx = setup();
    ctx.lab.nextResults = [cookieResult('fail')];
    const a = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;

    const original = ctx.lab.submit.bind(ctx.lab);
    const gate = deferred();
    const submitting = deferred();
    ctx.lab.submit = async (request) => {
      submitting.resolve();
      await gate.promise;
      return original(request);
    };
    const b = ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
    await submitting.promise;

    expect((await ctx.reviews.syncRun(ctx.w.alex.id, a.id))?.state).toBe('complete');
    expect(ctx.w.github.discarded).toEqual([]);

    gate.resolve();
    const second = (await b).run;
    expect(second.labJobId).toMatch(/^job_/);
    expect(ctx.w.github.discarded).toEqual([]);
  });

  it('writes a new archive only after a delete already under way has finished', async () => {
    const ctx = setup();
    ctx.lab.nextResults = [cookieResult('fail')];
    const a = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;

    const files = new Set([SNAPSHOT_C1]);
    const gate = deferred();
    const deleting = deferred();
    ctx.w.github.discardSnapshot = async (id) => {
      deleting.resolve();
      await gate.promise;
      files.delete(id);
    };
    const original = ctx.w.github.prepareSnapshot.bind(ctx.w.github);
    ctx.w.github.prepareSnapshot = async (...args) => {
      const prepared = await original(...args);
      files.add(prepared.snapshotId);
      return prepared;
    };
    const finishing = ctx.reviews.syncRun(ctx.w.alex.id, a.id);
    await deleting.promise;
    const b = ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
    await settle();
    gate.resolve();
    await finishing;
    expect((await b).run.state).toBe('queued');
    expect(files).toEqual(new Set([SNAPSHOT_C1]));
  });
});

describe('review-token-replays-different-commit-or-checks: a token stands for one selection', () => {
  it('replays the same selection and refuses a different commit or different checks', async () => {
    const ctx = setup();
    const requestToken = token();
    const first = await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [SOURCE, COOKIE], requestToken });
    expect(first.created).toBe(true);

    const same = await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE, SOURCE], requestToken });
    expect(same).toEqual({ run: first.run, created: false });

    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C2, checks: [COOKIE, SOURCE], requestToken })).rejects.toBeInstanceOf(RequestTokenConflictError);
    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken })).rejects.toThrow(/different commit or set of checks/);
    expect(ctx.lab.submits).toBe(1);
    expect(ctx.w.store.listRuns(ctx.w.alex.id, ctx.w.shop.id)).toHaveLength(1);
  });

  it.each([
    ['a different commit', { commitSha: C2, checks: [COOKIE] }],
    ['different checks', { commitSha: C1, checks: [COOKIE, SOURCE] }],
  ])('refuses %s while the first submission is still in flight, before its run is recorded', async (_name, changed) => {
    const ctx = setup();
    // Held before the run row exists, so only the in-flight check can see the first request.
    const original = ctx.w.github.prepareSnapshot.bind(ctx.w.github);
    const gate = deferred();
    const preparing = deferred();
    ctx.w.github.prepareSnapshot = async (...args) => {
      preparing.resolve();
      await gate.promise;
      return original(...args);
    };
    const requestToken = token();
    const first = ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken });
    await preparing.promise;
    expect(ctx.w.store.listRuns(ctx.w.alex.id, ctx.w.shop.id)).toEqual([]);
    const second = ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { ...changed, requestToken }).then(
      () => 'replayed',
      (err: unknown) => err,
    );
    await settle();
    gate.resolve();
    expect(await second).toBeInstanceOf(RequestTokenConflictError);
    expect((await first).run.commitSha).toBe(C1);
    expect(ctx.lab.submits).toBe(1);
  });
});

describe('accepted-review-can-lose-its-job-link: the run is recorded before the lab and resubmitted after a lost answer', () => {
  /** An in-process lab whose answers can be lost after it accepted the job. */
  function flakyLab(engine: LabEngine) {
    const inner = createInProcessLabAdapter(engine);
    const state = { loseAnswers: 0, hang: false, accepted: [] as JobAcceptedV1[], requests: [] as JobRequestV1[] };
    const lab: LabAdapter = {
      health: () => inner.health(),
      status: (jobId) => inner.status(jobId),
      cancel: (jobId) => inner.cancel(jobId),
      async submit(request) {
        state.requests.push(request);
        const accepted = await inner.submit(request);
        state.accepted.push(accepted);
        if (state.hang) return new Promise<JobAcceptedV1>(() => {});
        if (state.loseAnswers > 0) {
          state.loseAnswers -= 1;
          throw new LabUnavailableError('The lab did not answer in time.');
        }
        return accepted;
      },
    };
    return { lab, state };
  }

  it('keeps the run and its snapshot after a lost answer, then attaches the job the lab already has', async () => {
    const w = world();
    const engine = fixtureEngine();
    const { lab, state } = flakyLab(engine);
    const reviews = service(w, lab);
    state.loseAnswers = 1;

    const started = await reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: ALL_CHECKS, requestToken: token() });
    expect(started.created).toBe(true);
    expect(started.run.labJobId).toBeNull();
    expect(started.run.state).toBe('queued');
    expect(started.run.labUnreachableSince).not.toBeNull();
    expect(w.github.discarded).toEqual([]);

    await engine.idle();
    const synced = (await reviews.syncRun(w.alex.id, started.run.id))!;
    expect(state.requests).toHaveLength(2);
    expect(state.requests[1]).toEqual(state.requests[0]);
    expect(state.accepted[1]).toMatchObject({ job_id: state.accepted[0]!.job_id, duplicate: true });
    expect(synced.labJobId).toBe(state.accepted[0]!.job_id);
    expect(synced.state).toBe('complete');
    expect(w.store.getRunReport(w.alex.id, synced.id)?.checks).toHaveLength(ALL_CHECKS.length);
  });

  it('after a restart, a run the lab accepted but the website never linked is attached, not lost', async () => {
    const w = world();
    const engine = fixtureEngine();
    const { lab, state } = flakyLab(engine);
    state.hang = true;
    void service(w, lab).startReview(w.alex, w.shop.id, { commitSha: C1, checks: ALL_CHECKS, requestToken: token() });
    while (state.accepted.length === 0) await settle();
    const [row] = w.store.listActiveRuns();
    expect(row?.labJobId).toBeNull();

    // A new process on the same database.
    state.hang = false;
    const restarted = service(w, lab);
    await restarted.syncActiveRuns();
    const linked = w.store.getRunUnscoped(row!.id)!;
    expect(linked.labJobId).toBe(state.accepted[0]!.job_id);
    expect(linked.state).not.toBe('failed');
    await engine.idle();
    expect((await restarted.syncRun(w.alex.id, row!.id))?.state).toBe('complete');
  });

  it('a run recorded before requests were kept gets its request rebuilt and its job attached', async () => {
    const w = world();
    const engine = fixtureEngine();
    const reviews = service(w, createInProcessLabAdapter(engine));
    const idempotencyKey = idempotencyKeyFor(w.alex.id, w.shop.id, token());
    const request: JobRequestV1 = {
      contract_version: CONTRACT_VERSION,
      idempotency_key: idempotencyKey,
      mode: 'fixture',
      subject: { user_ref: w.alex.id, project_ref: w.shop.id },
      source: { repository: SHOP.fullName, commit_sha: C1, snapshot_id: SNAPSHOT_C1 },
      checks: ALL_CHECKS,
      submitted_at: '2026-12-19T11:59:59.000Z',
    };
    const accepted = engine.submit(request);
    const legacy = w.store.createRun({
      projectId: w.shop.id,
      userId: w.alex.id,
      mode: 'fixture',
      commitSha: C1,
      commitSummary: 'x',
      commitCommittedAt: null,
      checksRequested: ALL_CHECKS,
      idempotencyKey,
      snapshotId: SNAPSHOT_C1,
      commitRelations: {},
    });
    expect(w.store.getRunLabRequest(legacy.id)).toBeNull();

    await engine.idle();
    await reviews.syncActiveRuns();
    const synced = w.store.getRunUnscoped(legacy.id)!;
    expect(synced.labJobId).toBe(accepted.job_id);
    expect(synced.state).toBe('complete');
  });

  it('after a restart, a repository renamed in between does not change the request that is sent again', async () => {
    const w = world();
    const engine = fixtureEngine();
    const { lab, state } = flakyLab(engine);
    state.hang = true;
    void service(w, lab).startReview(w.alex, w.shop.id, { commitSha: C1, checks: ALL_CHECKS, requestToken: token() });
    while (state.accepted.length === 0) await settle();
    const [row] = w.store.listActiveRuns();
    w.store.updateProjectRepo(w.shop.id, { repoFullName: 'example/renamed-shop', defaultBranch: 'main', installationId: null });

    state.hang = false;
    const restarted = service(w, lab);
    await engine.idle();
    await restarted.syncActiveRuns();
    expect(state.requests[1]).toEqual(state.requests[0]);
    expect(w.store.getRunUnscoped(row!.id)).toMatchObject({ state: 'complete', labJobId: state.accepted[0]!.job_id });
  });

  it('a refusal of the resubmitted request fails the run and releases the snapshot', async () => {
    const ctx = setup();
    ctx.lab.submit = async () => {
      throw new LabUnavailableError();
    };
    const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    expect(started.labJobId).toBeNull();
    ctx.lab.submit = async () => {
      throw new LabRejectedError('idempotency_conflict', 'This idempotency key was already used for a different request.');
    };
    const synced = (await ctx.reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(synced.state).toBe('failed');
    expect(synced.failure?.code).toBe('lab_refused');
    expect(ctx.w.github.discarded).toEqual([SNAPSHOT_C1]);
  });

  it('an unanswered resubmission leaves the run waiting, not lost', async () => {
    const ctx = setup();
    ctx.lab.submit = async () => {
      throw new LabUnavailableError();
    };
    const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    const synced = (await ctx.reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(synced.state).toBe('queued');
    expect(synced.labJobId).toBeNull();
    expect(synced.failure).toBeNull();
    expect(ctx.w.github.discarded).toEqual([]);
  });

  it('a refusal at the start is recorded as how the review ended, and releases the snapshot', async () => {
    const ctx = setup();
    ctx.lab.submit = async () => {
      throw new LabRejectedError('check_not_allowed', 'Not on the allowlist.');
    };
    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toBeInstanceOf(LabRejectedError);
    expect(ctx.w.store.listRuns(ctx.w.alex.id, ctx.w.shop.id)).toMatchObject([{ state: 'failed', failure: { code: 'lab_refused' } }]);
    expect(ctx.w.github.discarded).toEqual([SNAPSHOT_C1]);
  });

  it('records the exact request before the lab is called', async () => {
    const ctx = setup();
    let seen: Run[] = [];
    const original = ctx.lab.submit.bind(ctx.lab);
    ctx.lab.submit = async (request) => {
      seen = ctx.w.store.listActiveRuns();
      return original(request);
    };
    const started = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    expect(seen.map((r) => r.id)).toEqual([started.id]);
    expect(ctx.w.store.getRunLabRequest(started.id)).toEqual(ctx.lab.requests[0]);
  });
});

describe('late-active-polls-regress-run-progress: an older status never replaces a newer one', () => {
  function statusFor(run: Run, patch: Partial<JobStatusV1>): JobStatusV1 {
    return {
      contract_version: '1',
      job_id: run.labJobId!,
      idempotency_key: run.idempotencyKey,
      mode: run.mode,
      state: 'queued',
      attempt: 1,
      max_attempts: 2,
      source: { repository: SHOP.fullName, commit_sha: run.commitSha, snapshot_id: run.snapshotId },
      checks_requested: run.checksRequested,
      progress: { phase: 'queued', checks_done: 0, checks_total: run.checksRequested.length },
      results: null,
      failure: null,
      accepted_at: '2026-12-19T12:00:00.000Z',
      started_at: null,
      finished_at: null,
      lab: { worker_id: 'scripted', runner: 'fixture' },
      ...patch,
    };
  }

  it('one status read at a time: a sync asked for during a slow read joins it, a later one reads again', async () => {
    const ctx = setup();
    const run = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE, SOURCE], requestToken: token() })).run;
    const slow = deferred<JobStatusV1>();
    let calls = 0;
    let outstanding = 0;
    let mostOutstanding = 0;
    ctx.lab.status = async () => {
      calls += 1;
      outstanding += 1;
      mostOutstanding = Math.max(mostOutstanding, outstanding);
      try {
        if (calls === 1) return await slow.promise;
        return statusFor(run, { state: 'running', started_at: '2026-12-19T12:00:01.000Z', progress: { phase: 'checks', checks_done: 1, checks_total: 2 } });
      } finally {
        outstanding -= 1;
      }
    };
    const poller = ctx.reviews.syncRun(ctx.w.alex.id, run.id);
    await settle();
    const page = ctx.reviews.syncRun(ctx.w.alex.id, run.id);
    await settle();
    slow.resolve(statusFor(run, {}));
    const [fromPoller, fromPage] = await Promise.all([poller, page]);
    expect(calls).toBe(1);
    expect(fromPage).toEqual(fromPoller);
    // A sync asked for after that read finished reads again, and its newer answer stays.
    await ctx.reviews.syncRun(ctx.w.alex.id, run.id);
    expect(calls).toBe(2);
    expect(mostOutstanding).toBe(1);
    const stored = ctx.w.store.getRunUnscoped(run.id)!;
    expect(stored.state).toBe('running');
    expect(stored.progress?.checks_done).toBe(1);
    expect(stored.startedAt).toBe('2026-12-19T12:00:01.000Z');
  });

  const PHASES: Array<[string, Partial<JobStatusV1>]> = [
    ['queued', {}],
    ['running', { state: 'running', progress: { phase: 'running', checks_done: 0, checks_total: 2 } }],
    ['preparing', { state: 'running', progress: { phase: 'preparing', checks_done: 0, checks_total: 2 } }],
    ['the first check', { state: 'running', progress: { phase: 'running session-cookie-httponly', checks_done: 0, checks_total: 2 } }],
    ['the second check', { state: 'running', progress: { phase: 'running cookie-flags-source', checks_done: 1, checks_total: 2 } }],
    ['a phase this website does not know', { state: 'running', progress: { phase: 'tidying up', checks_done: 1, checks_total: 2 } }],
    ['queued again', { attempt: 2 }],
    ['preparing again', { attempt: 2, state: 'running', progress: { phase: 'preparing', checks_done: 0, checks_total: 2 } }],
  ];
  const shown = (seen: Pick<Run, 'attempt' | 'state' | 'progress'>) => ({ attempt: seen.attempt, state: seen.state, progress: seen.progress });

  it('of two answers to overlapping website processes the older one never wins, whatever its phase and whichever arrives first', async () => {
    for (const [older, [olderName, olderPatch]] of PHASES.entries()) {
      for (const [newerName, newerPatch] of PHASES.slice(older + 1)) {
        for (const lateAnswer of ['older', 'newer']) {
          const w = world();
          const lab = scriptedLab();
          const processes = [service(w, lab), service(w, lab)] as const;
          const run = (await processes[0].startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE, SOURCE], requestToken: token() })).run;
          const answers = [deferred<JobStatusV1>(), deferred<JobStatusV1>()] as const;
          let calls = 0;
          lab.status = () => answers[calls++]!.promise;
          const reads = [processes[0].syncRun(w.alex.id, run.id), settle().then(() => processes[1].syncRun(w.alex.id, run.id))] as const;
          await settle();
          await settle();
          expect(calls).toBe(2);
          const statuses = [statusFor(run, olderPatch), statusFor(run, newerPatch)] as const;
          const [firstIn, lastIn] = lateAnswer === 'older' ? [1, 0] : [0, 1];
          answers[firstIn]!.resolve(statuses[firstIn]!);
          await reads[firstIn];
          answers[lastIn]!.resolve(statuses[lastIn]!);
          await reads[lastIn];
          const what = `${olderName}, then ${newerName}; the ${lateAnswer} one arrives last`;
          // When the newer one comes last and differs only in its phase it can be dropped, so only this order is certain.
          if (lateAnswer === 'older') expect(shown(w.store.getRunUnscoped(run.id)!), what).toEqual(shown(statuses[1]));
          // The next sync shows the present phase in any case.
          lab.status = async () => statuses[1];
          expect(shown((await processes[0].syncRun(w.alex.id, run.id))!), what).toEqual(shown(statuses[1]));
        }
      }
    }
  });

  it('ignores a lower attempt and a same-attempt step back, and accepts a requeue at a higher attempt', async () => {
    const ctx = setup();
    const run = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE, SOURCE], requestToken: token() })).run;
    const answers: JobStatusV1[] = [];
    ctx.lab.status = async () => answers.shift()!;
    const sync = async (status: JobStatusV1) => {
      answers.push(status);
      return (await ctx.reviews.syncRun(ctx.w.alex.id, run.id))!;
    };

    const running = await sync(statusFor(run, { state: 'running', progress: { phase: 'checks', checks_done: 1, checks_total: 2 } }));
    expect(running.state).toBe('running');
    // Same attempt, progress moving back.
    expect((await sync(statusFor(run, { state: 'running', progress: { phase: 'checks', checks_done: 0, checks_total: 2 } }))).progress?.checks_done).toBe(1);
    // Same attempt, running back to queued.
    expect((await sync(statusFor(run, {}))).state).toBe('running');
    // A worker restart requeues the job at a higher attempt.
    const requeued = await sync(statusFor(run, { attempt: 2 }));
    expect(requeued.state).toBe('queued');
    expect(requeued.attempt).toBe(2);
    // A delayed answer from before the restart.
    const late = await sync(statusFor(run, { attempt: 1, state: 'running', progress: { phase: 'checks', checks_done: 1, checks_total: 2 } }));
    expect(late.state).toBe('queued');
    expect(late.attempt).toBe(2);
  });
});

describe('failed-run-loses-final-attempt-metadata: a failure from the lab keeps its final attempt', () => {
  it('stores the attempt, progress, start time and worker of a matched failed status', async () => {
    const ctx = setup();
    ctx.lab.nextScript = { kind: 'failed', failure: { code: 'worker_interrupted', message: 'The worker stopped twice.' } };
    const run = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    expect(run.attempt).toBe(1);
    const failed = (await ctx.reviews.syncRun(ctx.w.alex.id, run.id))!;
    expect(failed.state).toBe('failed');
    expect(failed.failure?.code).toBe('worker_interrupted');
    expect(failed.attempt).toBe(2);
    expect(failed.startedAt).toBe('2026-12-19T12:00:01.000Z');
    expect(failed.labWorkerId).toBe('scripted');
    expect(failed.labRunner).toBe('fixture');
    expect(failed.progress).toEqual({ phase: 'queued', checks_done: 0, checks_total: 1 });
  });

  it('a failure the website decides itself keeps what the run last showed', async () => {
    const ctx = setup();
    ctx.lab.nextScript = { kind: 'null' };
    const run = (await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    await ctx.reviews.syncRun(ctx.w.alex.id, run.id);
    ctx.w.clock.advance(24 * 3_600_000);
    const failed = (await ctx.reviews.syncRun(ctx.w.alex.id, run.id))!;
    expect(failed.failure?.code).toBe('lab_lost_job');
    expect(failed.attempt).toBe(1);
    expect(failed.labWorkerId).toBeNull();
    expect(failed.startedAt).toBeNull();
  });
});

describe('concurrent-api-review-replays-both-report-created: only the creating request says created', () => {
  it('concurrent requests in one process: one created, one replayed', async () => {
    const ctx = setup();
    const input = { commitSha: C1, checks: [COOKIE], requestToken: token() };
    const results = await Promise.all([ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, input), ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, input)]);
    expect(results.map((r) => r.created).sort()).toEqual([false, true]);
    expect(results[0]!.run.id).toBe(results[1]!.run.id);
  });

  it('two processes racing on the database: the loser replays', async () => {
    const w: World = world();
    const lab = scriptedLab();
    const first: ReviewService = service(w, lab);
    const second: ReviewService = service(w, lab);
    const original = w.github.prepareSnapshot.bind(w.github);
    const gate = deferred();
    let waiting = 0;
    w.github.prepareSnapshot = async (...args) => {
      waiting += 1;
      await gate.promise;
      return original(...args);
    };
    const input = { commitSha: C1, checks: [COOKIE], requestToken: token() };
    const a = first.startReview(w.alex, w.shop.id, input);
    const b = second.startReview(w.alex, w.shop.id, input);
    while (waiting < 2) await settle();
    gate.resolve();
    const results = await Promise.all([a, b]);
    expect(results.map((r) => r.created).sort()).toEqual([false, true]);
    expect(results[0]!.run.id).toBe(results[1]!.run.id);
    expect(lab.submits).toBe(1);
  });
});

