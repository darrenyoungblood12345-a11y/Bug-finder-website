import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { fixedClock } from '../../src/core/clock.ts';
import { JOB_STATES, checkResultSchema, jobProgressSchema, jobRequestSchema } from '../../src/lab/contract.ts';
import type { CheckResultV1, EarlierFindingV1, ModelUsageV1 } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFileJobStore } from '../../src/lab/job-store.ts';
import type { StoredJob } from '../../src/lab/job-store.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import { fakeExecutor, makeRequest, passResult, quietLogger, tempDir } from './helpers.ts';

const engines: LabEngine[] = [];
afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
  vi.restoreAllMocks();
});

const USAGE: ModelUsageV1 = {
  model: 'local-model',
  context_tokens: 8192,
  calls: 2,
  calls_without_usage: 0,
  input_tokens: 100,
  output_tokens: 20,
  total_tokens: 120,
  cached_input_tokens: null,
  reasoning_tokens: null,
  largest_prompt_tokens: 70,
  in_flight: null,
};

/**
 * A job file as a worker from before `model_usage` reads it: strict, so a key it does not know
 * makes it skip the whole job. The keys are written out, not derived, so any key added to the
 * job file later is refused here as well.
 */
const timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);
const shape = checkResultSchema.shape;
const asked = jobRequestSchema.shape;
const olderJobFile = z.strictObject({
  format: z.literal(1),
  job_id: z.string().regex(/^job_[0-9a-z]{8,40}$/),
  seq: z.number().int().min(0),
  request: z.strictObject({
    contract_version: asked.contract_version,
    idempotency_key: asked.idempotency_key,
    mode: asked.mode,
    subject: asked.subject,
    source: asked.source,
    checks: asked.checks,
    submitted_at: asked.submitted_at,
  }),
  state: z.enum(JOB_STATES),
  attempt: z.number().int().min(1),
  progress: jobProgressSchema,
  results: z
    .array(
      z.strictObject({
        check: shape.check,
        kind: shape.kind,
        outcome: shape.outcome,
        summary: shape.summary,
        reason: shape.reason,
        observations: shape.observations,
        duration_ms: shape.duration_ms,
        coverage: z.strictObject({ complete: z.boolean(), unreviewed_paths: z.array(z.string()), indeterminate: z.boolean() }).optional(),
      }),
    )
    .nullable(),
  failure: z.strictObject({ code: z.enum(['worker_interrupted', 'snapshot_missing', 'snapshot_invalid', 'runtime_unavailable', 'timeout', 'internal']), message: z.string().max(1000) }).nullable(),
  accepted_at: timestamp,
  started_at: timestamp.nullable(),
  finished_at: timestamp.nullable(),
});

/** What the older worker does with each name in the folder at its start. */
function olderWorkerReads(dir: string) {
  const jobs = [];
  for (const name of fs.readdirSync(dir)) {
    expect(name).not.toMatch(/^\.job_[0-9a-z]{8,40}\.[0-9a-f]+\.tmp$/); // It would delete this one.
    if (!name.endsWith('.json')) continue;
    jobs.push(olderJobFile.parse(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))));
  }
  return jobs;
}

function engineOn(dir: string, execute?: Parameters<typeof fakeExecutor>[0]): LabEngine {
  const engine = createLabEngine({
    executor: fakeExecutor(execute),
    jobs: createFileJobStore(dir, { logger: quietLogger }),
    workerId: 'lab-test',
    maxAttempts: 2,
    jobTimeoutMs: 5000,
    clock: fixedClock(),
    logger: quietLogger,
  });
  engines.push(engine);
  engine.start();
  return engine;
}

const finished = (overrides: Partial<StoredJob> = {}): StoredJob => {
  const request = makeRequest();
  return {
    job_id: 'job_rollback0001',
    seq: 0,
    request,
    state: 'complete',
    attempt: 1,
    progress: { phase: 'complete', checks_done: 2, checks_total: 2 },
    results: request.checks.map(passResult),
    failure: null,
    accepted_at: '2026-12-19T12:00:00.000Z',
    started_at: '2026-12-19T12:00:01.000Z',
    finished_at: '2026-12-19T12:00:09.000Z',
    model_usage: [USAGE],
    ...overrides,
  };
};
const usageFile = (dir: string, jobId = 'job_rollback0001') => path.join(dir, `${jobId}.model-usage`);

describe('going back to a worker from before the model use was counted', () => {
  it.each([
    ['a job that asked no model', []],
    ['a job that asked one', [USAGE]],
  ])('it can read the file of %s, results and all', async (_name, usage) => {
    const dir = tempDir();
    const engine = engineOn(dir, async (job, ctx) => {
      ctx.onModelUsage?.(usage);
      return job.checks.map(passResult);
    });
    const request = makeRequest();
    const { job_id } = engine.submit(request);
    await engine.idle();
    // Finished, and its acceptance may have been lost: the older worker finds both by this file.
    const [job, ...others] = olderWorkerReads(dir);
    expect(others).toEqual([]);
    expect(job).toMatchObject({ job_id, state: 'complete', request: { idempotency_key: request.idempotency_key } });
    expect(job!.results).toHaveLength(2);
    // This worker still knows the numbers after a restart.
    await engine.stop();
    expect(engineOn(dir).status(job_id)?.model_usage).toEqual(usage);
  });

  it('it can read the files of failed, queued and running jobs too', () => {
    const dir = tempDir();
    const store = createFileJobStore(dir, { logger: quietLogger });
    const open = { results: null, finished_at: null, progress: { phase: 'x', checks_done: 0, checks_total: 2 } };
    store.save(finished({ job_id: 'job_rollback0002', request: makeRequest(), state: 'failed', results: null, failure: { code: 'timeout', message: 'Too long.' } }));
    store.save(finished({ job_id: 'job_rollback0003', request: makeRequest(), state: 'running', ...open }));
    store.save(finished({ job_id: 'job_rollback0004', request: makeRequest(), state: 'queued', ...open, started_at: null }));
    expect(olderWorkerReads(dir).map((job) => job.state).sort()).toEqual(['failed', 'queued', 'running']);
  });
});

/** A job file as the one release wrote it that kept the model use inside. */
function writeInside(dir: string, job: Record<string, unknown> & { job_id: string }): string {
  const file = path.join(dir, `${job.job_id}.json`);
  fs.writeFileSync(file, JSON.stringify({ format: 1, ...job }));
  return file;
}

describe('job files of the release that kept the model use inside', () => {
  it('regression: this release makes them readable for an older worker when it starts, usage and lookup kept', async () => {
    const dir = tempDir();
    const done = finished();
    const failed = finished({ job_id: 'job_rollback0002', seq: 1, request: makeRequest(), state: 'failed', results: null, failure: { code: 'timeout', message: 'Too long.' }, model_usage: [] });
    for (const job of [done, failed]) expect(olderJobFile.safeParse(JSON.parse(fs.readFileSync(writeInside(dir, { ...job }), 'utf8'))).success).toBe(false);
    const engine = engineOn(dir);
    const { results: _results, model_usage: _usage, ...plain } = done;
    expect(olderWorkerReads(dir)).toEqual([expect.objectContaining(plain), expect.objectContaining({ job_id: failed.job_id, state: 'failed' })]);
    // Its status, its numbers and the lookup by key are what they were, now and after the next start.
    for (const running of [engine, engineOn(dir)]) {
      expect(running.status(done.job_id)).toMatchObject({ state: 'complete', model_usage: [USAGE] });
      expect(running.status(failed.job_id)).toMatchObject({ state: 'failed', model_usage: [] });
      expect(running.submit(done.request)).toMatchObject({ job_id: done.job_id, duplicate: true });
    }
  });

  it('a file whose numbers cannot be read keeps its job', () => {
    const dir = tempDir();
    writeInside(dir, { ...finished(), model_usage: [{ model: 'x' }] });
    const job = createFileJobStore(dir, { logger: quietLogger }).get('job_rollback0001');
    expect(job?.state).toBe('complete');
    expect(job).not.toHaveProperty('model_usage');
    expect(olderWorkerReads(dir)).toHaveLength(1);
  });

  it('one that cannot be written again stays whole, is still read, and is tried at the next start', () => {
    const dir = tempDir();
    const file = writeInside(dir, { ...finished() });
    const before = fs.readFileSync(file, 'utf8');
    for (const refused of ['.model-usage', '.json']) {
      const rename = fs.renameSync.bind(fs);
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(to).endsWith(refused)) throw new Error('simulated full disk');
        rename(from, to);
      });
      const warnings: string[] = [];
      const store = createFileJobStore(dir, { logger: { warn: (m) => warnings.push(m) } });
      vi.restoreAllMocks();
      expect(store.get('job_rollback0001')).toMatchObject({ state: 'complete', model_usage: [USAGE] });
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(warnings).toEqual([expect.stringContaining('job_rollback0001')]);
    }
    expect(createFileJobStore(dir, { logger: quietLogger }).get('job_rollback0001')?.model_usage).toEqual([USAGE]);
    expect(olderWorkerReads(dir)).toHaveLength(1);
  });
});

describe('the model use kept next to a job file', () => {
  it('is read from inside a job file that still has it there', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'job_rollback0001.json'), JSON.stringify({ format: 1, ...finished() }));
    expect(createFileJobStore(dir, { logger: quietLogger }).get('job_rollback0001')?.model_usage).toEqual([USAGE]);
  });

  it('is not reported, and costs nothing else, when its file is missing or damaged', () => {
    for (const damage of [null, 'x', '{}', '[]', JSON.stringify({ format: 1, attempt: 1, finished_at: '2026-12-19T12:00:09.000Z', model_usage: [{}] })]) {
      const dir = tempDir();
      createFileJobStore(dir, { logger: quietLogger }).save(finished());
      if (damage === null) fs.rmSync(usageFile(dir));
      else fs.writeFileSync(usageFile(dir), damage);
      const job = createFileJobStore(dir, { logger: quietLogger }).get('job_rollback0001');
      expect(job?.state).toBe('complete');
      expect(job).not.toHaveProperty('model_usage');
    }
  });

  it('belongs to one ending of one attempt: a stop between the two files leaves an unfinished job without it', () => {
    const dir = tempDir();
    const running = finished({ state: 'running', results: null, finished_at: null });
    delete running.model_usage;
    const store = createFileJobStore(dir, { logger: quietLogger });
    store.save(running);
    // The worker stops after the first of the two files, whichever that is.
    const rename = fs.renameSync.bind(fs);
    let renames = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (++renames > 1) throw new Error('simulated stop');
      rename(from, to);
    });
    expect(() => store.save(finished())).toThrow('simulated stop');
    vi.restoreAllMocks();
    const job = createFileJobStore(dir, { logger: quietLogger }).get('job_rollback0001');
    expect(job?.state).toBe('running');
    expect(job).not.toHaveProperty('model_usage');
    expect(fs.existsSync(usageFile(dir))).toBe(false);
  });

  it('does not keep a job from being saved when only the numbers cannot be', () => {
    const dir = tempDir();
    const warnings: string[] = [];
    const store = createFileJobStore(dir, { logger: { warn: (m) => warnings.push(m) } });
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('.model-usage')) throw new Error('simulated');
      rename(from, to);
    });
    store.save(finished());
    vi.restoreAllMocks();
    expect(warnings).toEqual([expect.stringContaining('job_rollback0001')]);
    expect(store.get('job_rollback0001')?.model_usage).toEqual([USAGE]);
    expect(createFileJobStore(dir, { logger: quietLogger }).get('job_rollback0001')).toMatchObject({ state: 'complete' });
    expect(fs.readdirSync(dir)).toEqual(['job_rollback0001.json']);
  });

  it('goes with its job: a start removes one whose job file is gone, and leaves other files alone', () => {
    const dir = tempDir();
    createFileJobStore(dir, { logger: quietLogger }).save(finished());
    fs.rmSync(path.join(dir, 'job_rollback0001.json'));
    fs.writeFileSync(path.join(dir, 'notes.model-usage'), 'not ours');
    // A job file that cannot be read keeps its numbers: the file may be repaired.
    fs.writeFileSync(path.join(dir, 'job_rollback0002.json'), '{');
    fs.writeFileSync(usageFile(dir, 'job_rollback0002'), '{}');
    createFileJobStore(dir, { logger: quietLogger });
    expect(fs.readdirSync(dir).sort()).toEqual(['job_rollback0002.json', 'job_rollback0002.model-usage', 'notes.model-usage']);
  });
});

const EARLIER: EarlierFindingV1[] = [{ key: 'm:0123456789abcdef', title: 'SQL injection', severity: 'high', path: 'a.js', line: 3, excerpt: 'db.query(sql + input)' }];
const ANSWERS = [{ key: 'm:0123456789abcdef', state: 'line_gone' as const, reason: null }];
/** A finished review of the model that was asked about an earlier finding, as this release holds it. */
const followedUp = (overrides: Partial<StoredJob> = {}): StoredJob => {
  const request = { ...makeRequest(), earlier_findings: EARLIER };
  const results: CheckResultV1[] = request.checks.map(passResult);
  results[1] = { ...results[1]!, coverage: { complete: true, unreviewed_paths: [], indeterminate: false, earlier: ANSWERS } };
  return finished({ request, results, ...overrides });
};
const cancelled = (overrides: Partial<StoredJob> = {}): StoredJob => followedUp({ job_id: 'job_rollback0002', seq: 1, state: 'failed', results: null, failure: { code: 'cancelled', message: 'The review was cancelled.' }, ...overrides });
const addedFile = (dir: string, jobId = 'job_rollback0001') => path.join(dir, `${jobId}.added`);

describe('going back to a worker from before earlier findings and cancelling', () => {
  it('it reads every job, and this release still has all of them whole afterwards', () => {
    const dir = tempDir();
    const store = createFileJobStore(dir, { logger: quietLogger });
    const open = { results: null, finished_at: null, model_usage: undefined, progress: { phase: 'x', checks_done: 0, checks_total: 2 } };
    const jobs = [
      followedUp(),
      cancelled(),
      followedUp({ job_id: 'job_rollback0003', seq: 2, state: 'running', ...open, cancel_requested: true }),
      followedUp({ job_id: 'job_rollback0004', seq: 3, state: 'queued', ...open, started_at: null }),
    ].map(({ model_usage, ...job }): StoredJob => (model_usage ? { ...job, model_usage } : job));
    for (const job of jobs) store.save(job);

    const older = olderWorkerReads(dir);
    expect(older.map((job) => job.state)).toEqual(['complete', 'failed', 'running', 'queued']);
    // The website finds its job by the key, with the results or a failure that an older one knows.
    expect(older[0]!.request.idempotency_key).toBe(jobs[0]!.request.idempotency_key);
    expect(older[0]!.results?.[1]?.coverage).toEqual({ complete: true, unreviewed_paths: [], indeterminate: false });
    expect(older[1]!.failure).toEqual({ code: 'internal', message: 'The review was cancelled.' });
    expect(createFileJobStore(dir, { logger: quietLogger }).list()).toEqual(jobs);
  });

  it('a submission that is repeated is answered with the job, before and after', async () => {
    const dir = tempDir();
    const engine = engineOn(dir, async (job) => job.checks.map(passResult));
    const request = { ...makeRequest(), earlier_findings: EARLIER };
    const { job_id } = engine.submit(request);
    await engine.idle();
    await engine.stop();
    expect(olderWorkerReads(dir)).toEqual([expect.objectContaining({ job_id, state: 'complete' })]);
    expect(engineOn(dir).submit(request)).toMatchObject({ job_id, duplicate: true });
    expect(() => engineOn(dir).submit({ ...request, earlier_findings: [{ ...EARLIER[0]!, line: 4 }] })).toThrow('idempotency');
  });

  it('what an older worker wrote about a job is not mixed with what this one knew of another ending', () => {
    const dir = tempDir();
    createFileJobStore(dir, { logger: quietLogger }).save(followedUp());
    const file = path.join(dir, 'job_rollback0001.json');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...stored, attempt: 2, finished_at: '2026-12-19T13:00:00.000Z' }));
    const job = createFileJobStore(dir, { logger: quietLogger }).get('job_rollback0001')!;
    expect(job.request.earlier_findings).toEqual(EARLIER);
    expect(job.results?.[1]?.coverage).toEqual({ complete: true, unreviewed_paths: [], indeterminate: false });
    expect(job).not.toHaveProperty('model_usage');
  });
});

describe('job files of the releases that kept those inside', () => {
  it('regression: this release makes them readable for an older worker when it starts, and loses nothing', () => {
    const dir = tempDir();
    const jobs = [followedUp(), cancelled()].map(({ model_usage: _usage, ...job }) => job as StoredJob);
    for (const job of jobs) expect(olderJobFile.safeParse(JSON.parse(fs.readFileSync(writeInside(dir, { ...job }), 'utf8'))).success).toBe(false);
    for (let start = 0; start < 2; start++) {
      expect(createFileJobStore(dir, { logger: quietLogger }).list()).toEqual(jobs);
      expect(olderWorkerReads(dir).map((job) => job.state)).toEqual(['complete', 'failed']);
    }
  });

  it('one that cannot be written again stays whole, and is tried at the next start', () => {
    const dir = tempDir();
    const file = writeInside(dir, { ...followedUp() });
    const before = fs.readFileSync(file, 'utf8');
    for (const refused of ['.added', '.json']) {
      const rename = fs.renameSync.bind(fs);
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(to).endsWith(refused)) throw new Error('simulated full disk');
        rename(from, to);
      });
      const store = createFileJobStore(dir, { logger: quietLogger });
      vi.restoreAllMocks();
      expect(store.get('job_rollback0001')).toEqual(followedUp({ request: store.get('job_rollback0001')!.request }));
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    }
    createFileJobStore(dir, { logger: quietLogger });
    expect(olderWorkerReads(dir)).toHaveLength(1);
  });
});

describe('what is kept next to a job file because older workers cannot read it', () => {
  it('is written first, and a job whose part cannot be written is not taken', () => {
    const dir = tempDir();
    const store = createFileJobStore(dir, { logger: quietLogger });
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('.added')) throw new Error('simulated full disk');
      rename(from, to);
    });
    expect(() => store.save(followedUp())).toThrow('simulated full disk');
    vi.restoreAllMocks();
    expect(store.get('job_rollback0001')).toBeNull();
    expect(createFileJobStore(dir, { logger: quietLogger }).list()).toEqual([]);
  });

  it('does not cost the job when it is damaged or gone', () => {
    for (const damage of [null, '{', '{}', JSON.stringify({ format: 2 })]) {
      const dir = tempDir();
      createFileJobStore(dir, { logger: quietLogger }).save(followedUp());
      if (damage === null) fs.rmSync(addedFile(dir));
      else fs.writeFileSync(addedFile(dir), damage);
      const job = createFileJobStore(dir, { logger: quietLogger }).get('job_rollback0001')!;
      expect(job.state).toBe('complete');
      expect(job.request).not.toHaveProperty('earlier_findings');
      // Without the answers the review speaks for no earlier finding.
      expect(job.results?.[1]?.coverage).not.toHaveProperty('earlier');
    }
  });

  it('goes when there is nothing in it any more, and with its job', () => {
    const dir = tempDir();
    const store = createFileJobStore(dir, { logger: quietLogger });
    store.save(finished());
    expect(fs.existsSync(addedFile(dir))).toBe(false);
    store.save(cancelled());
    fs.rmSync(path.join(dir, 'job_rollback0002.json'));
    createFileJobStore(dir, { logger: quietLogger });
    expect(fs.readdirSync(dir).sort()).toEqual(['job_rollback0001.json', 'job_rollback0001.model-usage']);
  });
});
