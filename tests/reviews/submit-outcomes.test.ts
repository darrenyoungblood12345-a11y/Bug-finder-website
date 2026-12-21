import { afterEach, describe, expect, it } from 'vitest';
import { LabRejectedError, LabUnavailableError } from '../../src/core/errors.ts';
import type { LabAdapter } from '../../src/core/ports.ts';
import { CONTRACT_VERSION } from '../../src/lab/contract.ts';
import type { JobAcceptedV1, JobRequestV1, JobStatusV1 } from '../../src/lab/contract.ts';
import { createInProcessLabAdapter } from '../../src/lab/adapters.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import { idempotencyKeyFor } from '../../src/reviews/index.ts';
import { fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { ALL_CHECKS, C1, COOKIE, SHOP, cookieResult, quietLogger, scriptedLab, service, token, world } from './helpers.ts';
import type { Script } from './helpers.ts';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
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

/** An in-process lab that accepts the first submission, loses its answer, then turns calls away with `refusal` until cleared. */
function laterRefusingLab(engine: LabEngine) {
  const inner = createInProcessLabAdapter(engine);
  const state = { submits: 0, refusal: null as LabRejectedError | null, accepted: [] as JobAcceptedV1[] };
  const lab: LabAdapter = {
    health: () => inner.health(),
    status: (jobId) => inner.status(jobId),
    async submit(request) {
      state.submits += 1;
      if (state.refusal) throw state.refusal;
      const accepted = await inner.submit(request);
      state.accepted.push(accepted);
      if (state.submits === 1) throw new LabUnavailableError('The lab did not answer in time.');
      return accepted;
    },
  };
  return { lab, state };
}

describe('a resubmission turned away by a lab that cannot be used right now keeps the run waiting', () => {
  it.each(['unauthorized', 'not_found', 'unsupported_contract_version', 'internal', 'invalid_response'])(
    '%s: the run stays waiting and marked unreachable, and is attached once the lab is usable again',
    async (code) => {
      const w = world();
      const engine = fixtureEngine();
      const { lab, state } = laterRefusingLab(engine);
      const reviews = service(w, lab);
      const started = (await reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: ALL_CHECKS, requestToken: token() })).run;
      expect(started.labJobId).toBeNull();

      state.refusal = new LabRejectedError(code, 'Turned away.');
      const waiting = (await reviews.syncRun(w.alex.id, started.id))!;
      expect(waiting.state).toBe('queued');
      expect(waiting.failure).toBeNull();
      expect(waiting.labUnreachableSince).not.toBeNull();
      expect(w.github.discarded).toEqual([]);

      state.refusal = null;
      await engine.idle();
      const synced = (await reviews.syncRun(w.alex.id, started.id))!;
      expect(synced.labJobId).toBe(state.accepted[0]!.job_id);
      expect(synced.state).toBe('complete');
      expect(w.store.getRunReport(w.alex.id, synced.id)?.checks).toHaveLength(ALL_CHECKS.length);
    },
  );

  it.each(['invalid_request', 'check_not_allowed', 'mode_not_supported', 'idempotency_conflict'])('%s: a refusal of the request itself fails the run', async (code) => {
    const ctx = { w: world(), lab: scriptedLab() };
    const reviews = service(ctx.w, ctx.lab);
    ctx.lab.submit = async () => {
      throw new LabUnavailableError();
    };
    const started = (await reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    ctx.lab.submit = async () => {
      throw new LabRejectedError(code, 'No.');
    };
    const synced = (await reviews.syncRun(ctx.w.alex.id, started.id))!;
    expect(synced.state).toBe('failed');
    expect(synced.failure?.code).toBe('lab_refused');
    expect(ctx.w.github.discarded).toEqual([SNAPSHOT_C1]);
  });
});

describe('the first submission of a review', () => {
  it.each(['invalid_request', 'check_not_allowed', 'mode_not_supported', 'idempotency_conflict', 'unauthorized', 'not_found', 'unsupported_contract_version'])(
    '%s: the lab did not take the new job, so the user is told and nothing is recorded',
    async (code) => {
      const w = world();
      const lab = scriptedLab();
      lab.submit = async () => {
        throw new LabRejectedError(code, 'No.');
      };
      await expect(service(w, lab).startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).rejects.toBeInstanceOf(LabRejectedError);
      expect(w.store.listRuns(w.alex.id, w.shop.id)).toEqual([]);
      expect(w.github.discarded).toEqual([SNAPSHOT_C1]);
    },
  );

  it('an internal error may hide a saved job: the run is kept and submitted again later', async () => {
    const w = world();
    const lab = scriptedLab();
    const original = lab.submit.bind(lab);
    lab.submit = async () => {
      throw new LabRejectedError('internal', 'Something broke inside the lab.');
    };
    const started = await service(w, lab).startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
    expect(started.created).toBe(true);
    expect(started.run.labJobId).toBeNull();
    expect(started.run.labUnreachableSince).not.toBeNull();
    expect(w.github.discarded).toEqual([]);
    lab.submit = original;
    lab.nextResults = [cookieResult('pass')];
    expect((await service(w, lab).syncRun(w.alex.id, started.run.id))?.state).toBe('complete');
  });
});

describe('a finished run is never changed by an active status that arrives afterwards', () => {
  // The stale answer is chosen so that it does not look older than the stored run (same
  // attempt, no lost progress): only the terminal guard can keep it out.
  it.each([
    ['failed (the lab lost the job)', { kind: 'null' } as Script, 'failed'],
    ['complete', { kind: 'complete', results: [cookieResult('fail')] } as Script, 'complete'],
  ])('a stale "running" answer read by one website process lands after another process marked the run %s', async (_name, finalScript, finalState) => {
    const w = world();
    const lab = scriptedLab();
    const first = service(w, lab);
    const second = service(w, lab);
    const run = (await first.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    const jobId = run.labJobId!;

    const original = lab.status;
    const gate = deferred();
    const read = deferred();
    let calls = 0;
    lab.status = async (id) => {
      calls += 1;
      if (calls === 1) {
        lab.script.set(jobId, { kind: 'status', state: 'running' });
        const stale = (await original(id))!;
        lab.script.set(jobId, finalScript);
        read.resolve();
        await gate.promise;
        return { ...stale, progress: { phase: 'checks', checks_done: 1, checks_total: 1 } };
      }
      return original(id);
    };

    const syncA = first.syncRun(w.alex.id, run.id);
    await read.promise;
    const fromSecond = (await second.syncRun(w.alex.id, run.id))!;
    expect(fromSecond.state).toBe(finalState);
    gate.resolve();
    const a = (await syncA)!;
    expect(a.state).toBe(finalState);
    expect(w.store.getRunUnscoped(run.id)).toEqual(fromSecond);
  });
});

describe('page reloads during a slow sync join it', () => {
  it('k syncs asked for during one hung status read make one lab call, not k', async () => {
    const w = world();
    const lab = scriptedLab();
    const reviews = service(w, lab);
    const run = (await reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() })).run;
    lab.script.set(run.labJobId!, { kind: 'status', state: 'running' });
    const original = lab.status;
    const hung = deferred<JobStatusV1 | null>();
    let calls = 0;
    lab.status = async (id) => {
      calls += 1;
      if (calls === 1) {
        const answer = await original(id);
        await hung.promise;
        return answer;
      }
      return original(id);
    };
    const poller = reviews.syncRun(w.alex.id, run.id);
    await settle();
    const reloads = [1, 2, 3].map(() => reviews.syncRun(w.alex.id, run.id));
    await settle();
    expect(calls).toBe(1);
    hung.resolve(null);
    const results = await Promise.all([poller, ...reloads]);
    expect(calls).toBe(1);
    expect(results.map((r) => r?.state)).toEqual(['running', 'running', 'running', 'running']);
  });
});

describe('a run recorded before requests were kept, on a renamed repository', () => {
  it('fails as a request that could not be rebuilt, not as a lab refusal', async () => {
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
    engine.submit(request);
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
    // The repository was renamed on GitHub after the run was recorded.
    w.store.createProject({ mode: 'fixture', installationId: null, defaultBranch: 'main', userId: w.alex.id, repoId: SHOP.id, repoFullName: 'example/renamed-shop' });

    await reviews.syncActiveRuns();
    const synced = w.store.getRunUnscoped(legacy.id)!;
    expect(synced.state).toBe('failed');
    expect(synced.failure?.code).toBe('lab_request_not_kept');
    expect(synced.failure?.message).toMatch(/could not be rebuilt/);
  });
});
