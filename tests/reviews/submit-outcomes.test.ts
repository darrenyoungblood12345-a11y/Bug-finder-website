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
import { RequestTokenConflictError, idempotencyKeyFor } from '../../src/reviews/index.ts';
import { fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { ALL_CHECKS, C1, C2, COOKIE, SHOP, cookieResult, quietLogger, scriptedLab, service, token, world } from './helpers.ts';
import type { Script, World } from './helpers.ts';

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
    cancel: (jobId) => inner.cancel(jobId),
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
    '%s: the lab did not take the new job, so the user is told and the run says that it was refused',
    async (code) => {
      const w = world();
      const lab = scriptedLab();
      lab.submit = async () => {
        throw new LabRejectedError(code, 'No.');
      };
      const reviews = service(w, lab);
      const input = { commitSha: C1, checks: [COOKIE], requestToken: token() };
      await expect(reviews.startReview(w.alex, w.shop.id, input)).rejects.toBeInstanceOf(LabRejectedError);
      const [run, ...others] = w.store.listRuns(w.alex.id, w.shop.id);
      expect(others).toEqual([]);
      expect(run).toMatchObject({ state: 'failed', labJobId: null, failure: { code: 'lab_refused', message: expect.stringContaining(code) } });
      expect(w.github.discarded).toEqual([SNAPSHOT_C1]);
      // The same form again names the same run, and does not start another attempt.
      expect(await reviews.startReview(w.alex, w.shop.id, input)).toEqual({ run, created: false });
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
    ['failed (the lab answered for another commit)', { kind: 'mismatch', results: [cookieResult('pass')] } as Script, 'failed'],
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
  /** A run without a request on record whose job the lab took under the name the repository had then. */
  function legacyRun(firstName = SHOP.fullName) {
    const w = world();
    const engine = fixtureEngine();
    const inner = createInProcessLabAdapter(engine);
    const sent: string[] = [];
    const lab: LabAdapter = { ...inner, submit: (request) => (sent.push(request.source.repository), inner.submit(request)) };
    const idempotencyKey = idempotencyKeyFor(w.alex.id, w.shop.id, token());
    const accepted = engine.submit({
      contract_version: CONTRACT_VERSION,
      idempotency_key: idempotencyKey,
      mode: 'fixture',
      subject: { user_ref: w.alex.id, project_ref: w.shop.id },
      source: { repository: firstName, commit_sha: C1, snapshot_id: SNAPSHOT_C1 },
      checks: ALL_CHECKS,
      submitted_at: '2026-12-19T11:59:59.000Z',
    } satisfies JobRequestV1);
    const run = w.store.createRun({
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
    w.clock.advance(3_600_000);
    const rename = (repoFullName: string) => w.store.createProject({ mode: 'fixture', installationId: null, defaultBranch: 'main', userId: w.alex.id, repoId: SHOP.id, repoFullName });
    return { w, engine, reviews: service(w, lab), sent, accepted, run, rename };
  }

  it('is linked to its job with the name the repository had, however often it was renamed since', async () => {
    const ctx = legacyRun();
    ctx.rename('example/renamed-shop');
    ctx.rename('example/renamed-again');
    await ctx.engine.idle();
    await ctx.reviews.syncActiveRuns();
    expect(ctx.w.store.getRunUnscoped(ctx.run.id)).toMatchObject({ state: 'complete', labJobId: ctx.accepted.job_id, failure: null });
    expect(ctx.w.store.getRunReport(ctx.w.alex.id, ctx.run.id)?.checks).toHaveLength(ALL_CHECKS.length);
    expect(ctx.sent[0]).toBe('example/renamed-again');
    expect(ctx.sent.at(-1)).toBe(SHOP.fullName);
  });

  it.each([
    ["another user's project of the same repository", (w: World) => w.store.createProject({ mode: 'fixture', installationId: null, defaultBranch: 'main', userId: w.blake.id, repoId: SHOP.id, repoFullName: 'example/first-name' })],
    [
      'the request of a later run',
      (w: World) => {
        const idempotencyKey = idempotencyKeyFor(w.alex.id, w.shop.id, token());
        const labRequest: JobRequestV1 = {
          contract_version: CONTRACT_VERSION,
          idempotency_key: idempotencyKey,
          mode: 'fixture',
          subject: { user_ref: w.alex.id, project_ref: w.shop.id },
          source: { repository: 'example/first-name', commit_sha: C2, snapshot_id: SNAPSHOT_C1 },
          checks: [COOKIE],
          submitted_at: '2026-12-19T12:00:00.000Z',
        };
        const later = w.store.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: C2, commitSummary: 'x', commitCommittedAt: null, checksRequested: [COOKIE], idempotencyKey, snapshotId: SNAPSHOT_C1, commitRelations: {}, labRequest });
        w.store.updateRun(later.id, { state: 'complete', reconciled: true });
      },
    ],
    ["the operator's approval", (w: World) => w.store.bindApprovedRepo('https://api.github.com', 'example/first-name', SHOP.id)],
  ])('finds the name in %s when the project itself never had it on record', async (_where, record) => {
    const ctx = legacyRun('example/first-name');
    record(ctx.w);
    await ctx.engine.idle();
    await ctx.reviews.syncActiveRuns();
    expect(ctx.w.store.getRunUnscoped(ctx.run.id)).toMatchObject({ state: 'complete', labJobId: ctx.accepted.job_id });
  });

  it('says that the lab has a job when no name on record fits, and starts no second one', async () => {
    const ctx = legacyRun('example/name-nobody-recorded');
    ctx.rename('example/renamed-shop');
    await ctx.reviews.syncActiveRuns();
    const ended = ctx.w.store.getRunUnscoped(ctx.run.id)!;
    expect(ended).toMatchObject({ state: 'failed', labJobId: null, failure: { code: 'lab_request_not_kept' } });
    expect(ended.failure?.message).toMatch(/^The lab has a job for this review, but its result cannot be fetched/);
    expect(ctx.sent).toEqual(['example/renamed-shop', SHOP.fullName]);
    await ctx.engine.idle();
    expect(ctx.engine.health()).toMatchObject({ queued: 0, running: 0 });
  });

  it('goes on waiting when the lab stops answering in the middle, and finds the job later', async () => {
    const ctx = legacyRun();
    ctx.rename('example/renamed-shop');
    const lab = createInProcessLabAdapter(ctx.engine);
    let calls = 0;
    const failing: LabAdapter = {
      ...lab,
      async submit(request) {
        calls += 1;
        if (calls === 2) throw new LabUnavailableError();
        return lab.submit(request);
      },
    };
    const reviews = service(ctx.w, failing);
    await reviews.syncActiveRuns();
    expect(ctx.w.store.getRunUnscoped(ctx.run.id)).toMatchObject({ state: 'queued', failure: null });
    await ctx.engine.idle();
    await reviews.syncActiveRuns();
    expect(ctx.w.store.getRunUnscoped(ctx.run.id)).toMatchObject({ state: 'complete', labJobId: ctx.accepted.job_id });
  });
});

describe('a repeated request while the lab has not answered the first one', () => {
  /** Starts a review and stops at the lab call, after the run row was recorded. */
  async function heldAtLab() {
    const w = world();
    const lab = scriptedLab();
    const accept = lab.submit.bind(lab);
    const gate = deferred<Error | null>();
    const submitting = deferred();
    lab.submit = async (request) => {
      submitting.resolve();
      const refusal = await gate.promise;
      if (refusal) throw refusal;
      return accept(request);
    };
    const reviews = service(w, lab);
    const input = { commitSha: C1, checks: [COOKIE], requestToken: token() };
    const outcome = (p: Promise<{ created: boolean }>) => p.then((value) => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
    const first = outcome(reviews.startReview(w.alex, w.shop.id, input));
    await submitting.promise;
    const [row] = w.store.listActiveRuns();
    expect(row?.labJobId).toBeNull();
    return { w, lab, reviews, input, outcome, first, gate, row: row! };
  }

  it.each(['check_not_allowed', 'unauthorized'])('%s: gets the same refusal, and the run stays on record as refused', async (code) => {
    const ctx = await heldAtLab();
    let answered = false;
    const second = ctx.outcome(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, ctx.input)).finally(() => {
      answered = true;
    });
    await settle();
    expect(answered).toBe(false);
    const refusal = new LabRejectedError(code, 'No.');
    ctx.gate.resolve(refusal);
    expect(await ctx.first).toEqual({ value: null, error: refusal });
    expect(await second).toEqual({ value: null, error: refusal });
    expect(ctx.w.store.getRunUnscoped(ctx.row.id)).toMatchObject({ state: 'failed', failure: { code: 'lab_refused' } });
  });

  it('gets the run with its job once the lab accepted it', async () => {
    const ctx = await heldAtLab();
    const second = ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, ctx.input);
    await settle();
    ctx.gate.resolve(null);
    const replayed = await second;
    expect(replayed.created).toBe(false);
    expect(replayed.run.id).toBe(ctx.row.id);
    expect(replayed.run.labJobId).toMatch(/^job_/);
    expect(ctx.lab.submits).toBe(1);
  });

  it('gets the waiting run when the answer was lost, and that run stays', async () => {
    const ctx = await heldAtLab();
    const second = ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, ctx.input);
    await settle();
    ctx.gate.resolve(new LabUnavailableError());
    const replayed = await second;
    expect(replayed).toMatchObject({ created: false, run: { id: ctx.row.id, state: 'queued', labJobId: null } });
    expect(ctx.w.store.getRunUnscoped(ctx.row.id)).toEqual(replayed.run);
  });

  it('is refused at once when it asks for another selection', async () => {
    const ctx = await heldAtLab();
    await expect(ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { ...ctx.input, commitSha: C2 })).rejects.toBeInstanceOf(RequestTokenConflictError);
    ctx.gate.resolve(null);
    expect((await ctx.first).value?.created).toBe(true);
  });

  it('a run somebody opened before the refusal ends as failed instead of disappearing', async () => {
    const ctx = await heldAtLab();
    expect((await ctx.reviews.syncRun(ctx.w.alex.id, ctx.row.id))?.state).toBe('queued');
    const refusal = new LabRejectedError('check_not_allowed', 'No.');
    ctx.gate.resolve(refusal);
    expect((await ctx.first).error).toBe(refusal);
    const kept = (await ctx.reviews.syncRun(ctx.w.alex.id, ctx.row.id))!;
    expect(kept.state).toBe('failed');
    expect(kept.failure).toMatchObject({ code: 'lab_refused', message: expect.stringContaining('check_not_allowed') });
    expect(ctx.w.github.discarded).toEqual([SNAPSHOT_C1]);
  });

  it.each(['check_not_allowed', 'unauthorized'])('%s: a run whose id got out in a way the service does not see stays on record too', async (code) => {
    const ctx = await heldAtLab();
    // The project page, the API, an export and another website process read the stored runs directly.
    const listed = ctx.w.store.listRuns(ctx.w.alex.id, ctx.w.shop.id).map((run) => run.id);
    const elsewhere = await service(ctx.w, ctx.lab).startReview(ctx.w.alex, ctx.w.shop.id, ctx.input);
    ctx.gate.resolve(new LabRejectedError(code, 'No.'));
    expect((await ctx.first).error).toBeInstanceOf(LabRejectedError);
    expect(listed).toEqual([elsewhere.run.id]);
    expect(ctx.w.store.getRun(ctx.w.alex.id, elsewhere.run.id)).toMatchObject({ state: 'failed', failure: { code: 'lab_refused' } });
  });

  it('after a restart, a run handed to a repeated request stays readable when the lab then refuses it', async () => {
    const ctx = await heldAtLab();
    // A new process on the same database; the first one never hears from the lab.
    const lab = scriptedLab();
    lab.submit = async () => {
      throw new LabRejectedError('check_not_allowed', 'No.');
    };
    const restarted = service(ctx.w, lab);
    restarted.recover!();
    const replayed = await restarted.startReview(ctx.w.alex, ctx.w.shop.id, ctx.input);
    expect(replayed).toMatchObject({ created: false, run: { id: ctx.row.id } });
    await restarted.syncActiveRuns();
    expect(ctx.w.store.getRun(ctx.w.alex.id, ctx.row.id)).toMatchObject({ state: 'failed', failure: { code: 'lab_refused' } });
  });
});

describe('a refusal of one attempt while another website process works on the same review', () => {
  const REFUSED = ['check_not_allowed', 'idempotency_conflict'];
  const UNUSABLE = ['unauthorized', 'unsupported_contract_version'];

  /** The first submission waits for `refuse`; what any other one gets is up to `answer` (the lab takes it by default). */
  async function overlapping(options: { opened: boolean }) {
    const w = world();
    const lab = scriptedLab();
    const accept = lab.submit.bind(lab);
    const gate = deferred<Error | null>();
    const submitting = deferred();
    const state = { calls: 0, answer: accept as LabAdapter['submit'] };
    lab.submit = async (request) => {
      state.calls += 1;
      if (state.calls > 1) return state.answer(request);
      submitting.resolve();
      const refusal = await gate.promise;
      if (refusal === null) return accept(request);
      throw refusal;
    };
    const first = service(w, lab);
    const second = service(w, lab);
    const input = { commitSha: C1, checks: [COOKIE], requestToken: token() };
    const outcome = first.startReview(w.alex, w.shop.id, input).then((value) => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
    await submitting.promise;
    const [row] = w.store.listActiveRuns();
    if (options.opened) expect((await first.syncRun(w.alex.id, row!.id))?.labJobId).toBeNull();
    return { w, lab, state, accept, first, second, input, outcome, refuse: (code: string) => gate.resolve(new LabRejectedError(code, 'No.')), accepted: () => gate.resolve(null), runId: row!.id };
  }

  it.each([...REFUSED, ...UNUSABLE].flatMap((code) => [[code, true] as const, [code, false] as const]))(
    '%s (opened: %s): a job the other process linked stays linked, and its results are imported',
    async (code, opened) => {
      const ctx = await overlapping({ opened });
      ctx.lab.nextScript = { kind: 'status', state: 'running' };
      const linked = (await ctx.second.syncRun(ctx.w.alex.id, ctx.runId))!;
      expect(linked.labJobId).toMatch(/^job_/);

      ctx.refuse(code);
      // The review goes on, so whoever started it is sent to it, not told that it was refused.
      expect(await ctx.outcome).toEqual({ value: { run: linked, created: true }, error: null });
      expect(ctx.w.store.getRunUnscoped(ctx.runId)).toEqual(linked);
      expect(ctx.w.github.discarded).toEqual([]);

      ctx.lab.script.set(linked.labJobId!, { kind: 'complete', results: [cookieResult('fail')] });
      await ctx.first.syncActiveRuns();
      expect(ctx.w.store.getRunReport(ctx.w.alex.id, ctx.runId)).toMatchObject({ run: { state: 'complete', failure: null }, checks: [{ outcome: 'fail' }] });
      expect(ctx.w.github.discarded).toEqual([SNAPSHOT_C1]);
    },
  );

  it.each(UNUSABLE)('%s: the first attempt ends the run in the same way whether or not somebody has opened it', async (code) => {
    for (const opened of [true, false]) {
      const ctx = await overlapping({ opened });
      const repeated = ctx.first.startReview(ctx.w.alex, ctx.w.shop.id, ctx.input).catch((error: unknown) => error);
      ctx.refuse(code);
      const { error } = await ctx.outcome;
      expect(error).toMatchObject({ labCode: code });
      expect(await repeated).toBe(error);
      expect(ctx.w.store.getRunUnscoped(ctx.runId)).toMatchObject({ state: 'failed', failure: { code: 'lab_refused', message: expect.stringContaining(code) } });
      // It was said not to run, so it is not sent again behind the user's back.
      await ctx.first.syncActiveRuns();
      expect(ctx.state.calls).toBe(1);
    }
  });

  it.each([...REFUSED, ...UNUSABLE].flatMap((code) => [[code, true] as const, [code, false] as const]))(
    '%s (opened: %s): a run whose other attempt lost its answer is kept until the lab names the job',
    async (code, opened) => {
      const ctx = await overlapping({ opened });
      let taken: JobAcceptedV1 | null = null;
      ctx.lab.nextResults = [cookieResult('pass')];
      ctx.state.answer = async (request) => {
        taken = await ctx.accept(request);
        throw new LabUnavailableError();
      };
      expect((await ctx.second.syncRun(ctx.w.alex.id, ctx.runId))?.labUnreachableSince).not.toBeNull();

      ctx.refuse(code);
      expect(await ctx.outcome).toMatchObject({ value: { created: true, run: { id: ctx.runId, state: 'queued' } }, error: null });
      expect(ctx.w.github.discarded).toEqual([]);

      ctx.state.answer = async () => ({ ...taken!, duplicate: true });
      await ctx.second.syncActiveRuns();
      expect(ctx.w.store.getRunUnscoped(ctx.runId)).toMatchObject({ state: 'complete', labJobId: taken!.job_id });
    },
  );

  it('a kept run still ends as refused when the lab refuses it again', async () => {
    const ctx = await overlapping({ opened: false });
    ctx.state.answer = async () => {
      throw new LabUnavailableError();
    };
    await ctx.second.syncRun(ctx.w.alex.id, ctx.runId);
    ctx.refuse('check_not_allowed');
    await ctx.outcome;
    ctx.state.answer = async () => {
      throw new LabRejectedError('check_not_allowed', 'No.');
    };
    await ctx.first.syncActiveRuns();
    expect(ctx.w.store.getRunUnscoped(ctx.runId)).toMatchObject({ state: 'failed', failure: { code: 'lab_refused' } });
    expect(ctx.w.github.discarded).toEqual([SNAPSHOT_C1]);
  });

  it('when every attempt is refused, the last refusal ends the run, and the user is told', async () => {
    const ctx = await overlapping({ opened: false });
    ctx.state.answer = async () => {
      throw new LabRejectedError('check_not_allowed', 'No.');
    };
    // The first attempt has no answer yet, so this refusal does not speak for it.
    expect(await ctx.second.syncRun(ctx.w.alex.id, ctx.runId)).toMatchObject({ state: 'queued', failure: null });
    expect(ctx.w.github.discarded).toEqual([]);
    ctx.refuse('check_not_allowed');
    expect((await ctx.outcome).error).toBeInstanceOf(LabRejectedError);
    expect(ctx.w.store.getRunUnscoped(ctx.runId)).toMatchObject({ state: 'failed', failure: { code: 'lab_refused' } });
    expect(ctx.w.github.discarded).toEqual([SNAPSHOT_C1]);
  });

  it.each([...REFUSED, ...UNUSABLE])('%s: neither order of a refusal and a slow acceptance loses the job', async (code) => {
    for (const refusedFirst of ['the submission', 'the resubmission']) {
      const ctx = await overlapping({ opened: false });
      const slow = deferred();
      const sent = deferred();
      ctx.lab.nextResults = [cookieResult('fail')];
      if (refusedFirst === 'the submission') {
        ctx.state.answer = async (request) => {
          sent.resolve();
          await slow.promise;
          return ctx.accept(request);
        };
        const other = ctx.second.syncRun(ctx.w.alex.id, ctx.runId);
        await sent.promise;
        ctx.refuse(code);
        expect(await ctx.outcome).toMatchObject({ value: { run: { id: ctx.runId, state: 'queued', failure: null } }, error: null });
        expect(ctx.w.github.discarded).toEqual([]);
        slow.resolve();
        await other;
      } else {
        ctx.state.answer = async () => {
          throw new LabRejectedError(code, 'No.');
        };
        await ctx.second.syncRun(ctx.w.alex.id, ctx.runId);
        expect(ctx.w.store.getRunUnscoped(ctx.runId)).toMatchObject({ state: 'queued', failure: null });
        expect(ctx.w.github.discarded).toEqual([]);
        ctx.state.answer = ctx.accept;
        ctx.accepted();
        expect((await ctx.outcome).value?.run.labJobId).toMatch(/^job_/);
      }
      await ctx.second.syncActiveRuns();
      expect(ctx.w.store.getRunReport(ctx.w.alex.id, ctx.runId)).toMatchObject({ run: { state: 'complete' }, checks: [{ outcome: 'fail' }] });
    }
  });

  /** A run waiting for a second submission, which the first process has sent and which is refused only later. */
  async function resubmitting() {
    const w = world();
    const lab = scriptedLab();
    const accept = lab.submit.bind(lab);
    lab.submit = async () => {
      throw new LabRejectedError('internal', 'Something broke inside the lab.');
    };
    const first = service(w, lab);
    const { run } = await first.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
    const gate = deferred();
    lab.submit = async () => {
      await gate.promise;
      throw new LabRejectedError('check_not_allowed', 'No.');
    };
    const refused = first.syncRun(w.alex.id, run.id);
    await settle();
    lab.submit = accept;
    return { w, lab, run, second: service(w, lab), refused, refuse: gate.resolve };
  }

  it('a refused resubmission leaves a run the other process linked meanwhile to polling', async () => {
    const ctx = await resubmitting();
    ctx.lab.nextScript = { kind: 'status', state: 'running' };
    const linked = (await ctx.second.syncRun(ctx.w.alex.id, ctx.run.id))!;
    expect(linked.labJobId).toMatch(/^job_/);
    ctx.refuse();
    expect(await ctx.refused).toMatchObject({ state: 'running', labJobId: linked.labJobId, failure: null });
    expect(ctx.w.github.discarded).toEqual([]);
  });
});

describe('attempts that overlap on a run which already waits for the lab', () => {
  /** A waiting run, and two website processes on it whose attempts are answered one by one. */
  async function twoResubmissions() {
    const w = world();
    const lab = scriptedLab();
    const accept = lab.submit.bind(lab);
    lab.submit = async () => {
      throw new LabUnavailableError();
    };
    const first = service(w, lab);
    const { run } = await first.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
    expect(run.labUnreachableSince).not.toBeNull();
    const answers = [deferred<Error>(), deferred<Error>()] as const;
    let calls = 0;
    lab.submit = async () => {
      throw await answers[calls++]!.promise;
    };
    const second = service(w, lab);
    const a = first.syncRun(w.alex.id, run.id);
    await settle();
    const b = second.syncRun(w.alex.id, run.id);
    await settle();
    expect(calls).toBe(2);
    return { w, lab, accept, run, second, answers, a, b };
  }

  it('a refusal does not end it when the answer to the other attempt was lost meanwhile', async () => {
    const ctx = await twoResubmissions();
    ctx.answers[1].resolve(new LabUnavailableError());
    await ctx.b;
    ctx.answers[0].resolve(new LabRejectedError('check_not_allowed', 'No.'));
    expect(await ctx.a).toMatchObject({ state: 'queued', failure: null });
    expect(ctx.w.github.discarded).toEqual([]);

    // Asked again with nothing else under way, the refusal is final.
    ctx.lab.submit = async () => {
      throw new LabRejectedError('check_not_allowed', 'No.');
    };
    expect(await ctx.second.syncRun(ctx.w.alex.id, ctx.run.id)).toMatchObject({ state: 'failed', failure: { code: 'lab_refused' } });
  });

  it('a refusal does not end it while the other attempt has no answer, and an attempt that never gets one does not hold it for ever', async () => {
    const ctx = await twoResubmissions();
    ctx.answers[0].resolve(new LabRejectedError('check_not_allowed', 'No.'));
    expect(await ctx.a).toMatchObject({ state: 'queued', failure: null });

    // The other process has gone away without a word.
    ctx.lab.submit = async () => {
      throw new LabRejectedError('check_not_allowed', 'No.');
    };
    const third = service(ctx.w, ctx.lab);
    ctx.w.clock.advance(60_000);
    expect(await third.syncRun(ctx.w.alex.id, ctx.run.id)).toMatchObject({ state: 'queued', failure: null });
    ctx.w.clock.advance(121_000);
    expect(await third.syncRun(ctx.w.alex.id, ctx.run.id)).toMatchObject({ state: 'failed', failure: { code: 'lab_refused' } });
    expect(ctx.w.store.listSubmissions(ctx.run.id)).toEqual([]);
  });
});

describe('a run that a website of an earlier version may still be submitting', () => {
  /** The row as that version makes it: its attempt is recorded nowhere else. */
  function runOfEarlierVersion() {
    const w = world();
    const idempotencyKey = idempotencyKeyFor(w.alex.id, w.shop.id, token());
    const run = w.store.createRun({
      projectId: w.shop.id,
      userId: w.alex.id,
      mode: 'fixture',
      commitSha: C1,
      commitSummary: 'x',
      commitCommittedAt: null,
      checksRequested: [COOKIE],
      idempotencyKey,
      snapshotId: SNAPSHOT_C1,
      commitRelations: {},
      labRequest: {
        contract_version: CONTRACT_VERSION,
        idempotency_key: idempotencyKey,
        mode: 'fixture',
        subject: { user_ref: w.alex.id, project_ref: w.shop.id },
        source: { repository: SHOP.fullName, commit_sha: C1, snapshot_id: SNAPSHOT_C1 },
        checks: [COOKIE],
        submitted_at: '2026-12-19T12:00:00.000Z',
      },
    });
    const lab = scriptedLab();
    lab.submit = async () => {
      throw new LabRejectedError('check_not_allowed', 'No.');
    };
    return { w, lab, run };
  }

  it('is not ended by a refusal while that website can still get its answer', async () => {
    const ctx = runOfEarlierVersion();
    const reviews = service(ctx.w, ctx.lab);
    await reviews.syncActiveRuns();
    const waiting = ctx.w.store.getRunUnscoped(ctx.run.id)!;
    expect(waiting).toMatchObject({ state: 'queued', failure: null });
    // What that version looks at before it removes or fails a run after a refusal.
    expect(waiting.labUnreachableSince).not.toBeNull();
    expect(ctx.w.github.discarded).toEqual([]);

    ctx.w.clock.advance(181_000);
    await reviews.syncActiveRuns();
    expect(ctx.w.store.getRunUnscoped(ctx.run.id)).toMatchObject({ state: 'failed', failure: { code: 'lab_refused' } });
  });

  it('is ended by the first refusal when it was made long ago', async () => {
    const ctx = runOfEarlierVersion();
    ctx.w.clock.advance(3_600_000);
    await service(ctx.w, ctx.lab).syncActiveRuns();
    expect(ctx.w.store.getRunUnscoped(ctx.run.id)).toMatchObject({ state: 'failed', failure: { code: 'lab_refused' } });
  });
});

describe('an attempt whose answer was lost while another website process linked the job', () => {
  it('does not mark the lab as unreachable', async () => {
    const w = world();
    const lab = scriptedLab();
    const accept = lab.submit.bind(lab);
    const gate = deferred();
    const submitting = deferred();
    let calls = 0;
    lab.submit = async (request) => {
      calls += 1;
      if (calls > 1) return accept(request);
      submitting.resolve();
      await gate.promise;
      throw new LabUnavailableError();
    };
    const started = service(w, lab).startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
    await submitting.promise;
    lab.nextScript = { kind: 'status', state: 'running' };
    const linked = (await service(w, lab).syncRun(w.alex.id, w.store.listActiveRuns()[0]!.id))!;
    gate.resolve();
    expect(await started).toEqual({ run: linked, created: true });
    expect(linked.labUnreachableSince).toBeNull();
  });
});
