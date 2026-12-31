import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_REPOS_DIR } from '../../fixtures/manifest.ts';
import { probeTimeMs } from '../../lab-probe/probe.mjs';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import type { ModelClient } from '../../src/core/ports.ts';
import { startCheckTime } from '../../src/lab/check-time.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { checkRefKey } from '../../src/lab/contract.ts';
import type { CheckRef, CheckResultV1, JobStatusV1 } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { runChecksInOrder } from '../../src/lab/executors/common.ts';
import type { CheckHandler } from '../../src/lab/executors/common.ts';
import { createDockerExecutor } from '../../src/lab/executors/docker.ts';
import type { DockerExecutor, DockerRunResult } from '../../src/lab/executors/docker.ts';
import { runFixtureInputs } from '../../src/lab/executors/fixture.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { JobExecutor, SourceReviewer } from '../../src/lab/ports.ts';
import { makeTempDirs, mountedAt, ok, PROBE_PASS_LINE, stateDocker, TEST_DOCKER, writeProbeDir, writeSnapshot } from './docker-fakes.ts';
import { expectValidResult, makeContext, makeJob } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const temps = makeTempDirs();
const executors: DockerExecutor[] = [];
afterEach(() => {
  for (const executor of executors.splice(0)) executor.close();
  temps.cleanup();
});

const OUT_OF_TIME = 'The time for this check ran out, so it has no verdict.';
/** Context of a job that ends in `ms`. */
function jobOf(ms: number, signal?: AbortSignal) {
  const endsAt = performance.now() + ms;
  return { ...makeContext(signal).ctx, timeLeftMs: () => Math.max(0, endsAt - performance.now()) };
}

describe('the time one check may use', () => {
  const shareOf = (jobMs: number, later: number) => {
    const time = startCheckTime({ signal: new AbortController().signal, timeLeftMs: () => jobMs }, later);
    time.end();
    return time.leftMs();
  };

  it('keeps time for cleaning up and for the checks that follow', () => {
    // The normal job of 15 minutes: more than any check takes at its longest.
    expect(shareOf(900_000, 0)).toBe(885_000);
    expect(shareOf(900_000, 3)).toBe(705_000);
    expect(shareOf(6000, 0)).toBe(4500);
    expect(shareOf(6000, 2)).toBe(2250);
    expect(shareOf(0, 2)).toBe(0);
  });

  it('has no end when the job has none, and tells its own end from that of the job', async () => {
    const controller = new AbortController();
    const open = startCheckTime({ signal: controller.signal }, 3);
    expect(open.leftMs()).toBe(Number.POSITIVE_INFINITY);
    controller.abort();
    expect([open.signal.aborted, open.isUp()]).toEqual([true, false]);

    const short = startCheckTime(jobOf(40), 0);
    await expect.poll(() => short.signal.aborted, { timeout: 2000, interval: 5 }).toBe(true);
    expect(short.isUp()).toBe(true);
  });

  it('ends one check without a verdict and lets the others keep theirs', async () => {
    const job = makeJob({ repository: 'a/b', commitSha: 'a'.repeat(40), snapshotId: 'b'.repeat(64), checks: [CHECK_MODEL_SOURCE_REVIEW, CHECK_COOKIE_FLAGS_SOURCE] });
    const slow: CheckHandler = (_check, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    const quick: CheckHandler = async (check) => ({ check, kind: 'source_review', outcome: 'nothing_flagged', summary: 'ok', reason: null, observations: [], duration_ms: 1 });
    const handlers = new Map([[checkRefKey(CHECK_MODEL_SOURCE_REVIEW), slow], [checkRefKey(CHECK_COOKIE_FLAGS_SOURCE), quick]]);
    const results = await runChecksInOrder(job, jobOf(300), handlers);
    results.forEach(expectValidResult);
    expect(results.map((r) => [r.kind, r.outcome, r.summary])).toEqual([['source_review', 'error', OUT_OF_TIME], ['source_review', 'nothing_flagged', 'ok']]);

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('job stopped')), 20);
    await expect(runChecksInOrder(job, jobOf(60_000, controller.signal), handlers)).rejects.toThrow('job stopped');
  });

  it('hands each result to the engine at once, so a later check that does not stop cannot lose it', async () => {
    const job = makeJob({ repository: 'a/b', commitSha: 'a'.repeat(40), snapshotId: 'b'.repeat(64), checks: [CHECK_COOKIE_FLAGS_SOURCE, CHECK_MODEL_SOURCE_REVIEW] });
    let release = (_result: CheckResultV1) => {};
    const quick: CheckHandler = async (check) => ({ check, kind: 'source_review', outcome: 'nothing_flagged', summary: 'ok', reason: null, observations: [], duration_ms: 1 });
    const stuck: CheckHandler = () => new Promise((resolve) => (release = resolve));
    const handlers = new Map([[checkRefKey(CHECK_COOKIE_FLAGS_SOURCE), quick], [checkRefKey(CHECK_MODEL_SOURCE_REVIEW), stuck]]);
    const executor: JobExecutor = { runner: 'fixture', modes: ['fixture'], supportedChecks: () => job.checks, execute: (request, ctx) => runChecksInOrder(request, ctx, handlers) };
    const engine = createLabEngine({ executor, jobs: createMemoryJobStore(), workerId: 'lab-test', maxAttempts: 1, jobTimeoutMs: 60 });
    engine.start();
    try {
      const { job_id } = engine.submit(job);
      await expect.poll(() => engine.status(job_id)!.state, { timeout: 5000, interval: 5 }).toBe('complete');
      expect(engine.status(job_id)!.results!.map((r) => r.outcome)).toEqual(['nothing_flagged', 'error']);
    } finally {
      release(await quick(CHECK_MODEL_SOURCE_REVIEW, startCheckTime(jobOf(60), 0)));
      await engine.stop();
    }
  });
});

interface Fake {
  /** `docker logs`, with everything the lab submitted. */
  logs?: (values: string[], password: string, args: string[], signal: AbortSignal | undefined) => DockerRunResult | Promise<DockerRunResult>;
  /** What the probe container ends with, instead of a report on a normal app. */
  probe?: DockerRunResult;
  /** The app never finishes by itself. */
  neverDrains?: boolean;
  /** Commands that do not come back at all, not even when they are stopped. */
  silent?: (args: string[]) => boolean;
  reviewer?: SourceReviewer;
}

/** A command that does not come back before it is stopped, as defaultDockerRun reports it. */
function hangs(opts: { timeoutMs: number; signal?: AbortSignal }): Promise<DockerRunResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ code: 1, stdout: '', stderr: '\n[stopped: time limit or output limit reached]', cutOff: true }), opts.timeoutMs);
    opts.signal?.addEventListener('abort', () => (clearTimeout(timer), reject(opts.signal!.reason)), { once: true });
  });
}

async function setup(checks: CheckRef[], fake: Fake, revision = 'team-notes/rev-2-quiet-logs') {
  const probes: Array<{ timeoutMs: number; endsInMs: number; submissions: number }> = [];
  let values: string[] = [];
  let password = '';
  let probeOutput: DockerRunResult = ok(`${PROBE_PASS_LINE}\n`);
  const docker = stateDocker((args, opts) => {
    if (fake.silent?.(args)) return new Promise(() => {});
    if (args[0] === 'run' && args.includes('-d')) password = args.find((a) => a.startsWith('LAB_SYNTHETIC_PASSWORD='))!.split('=')[1]!;
    const probeCommand = docker.isProbe(args.at(-1)!);
    if (args[0] === 'wait' && fake.neverDrains && !probeCommand) return hangs(opts);
    if (args[0] === 'logs') return probeCommand ? probeOutput : (fake.logs?.(values, password, args, opts.signal) ?? ok('listening\n'));
    if (args[0] !== 'create') return undefined;
    const endsAt = Number(args.find((a) => a.startsWith('LAB_PROBE_ENDS_AT='))?.split('=')[1]);
    const seen = { timeoutMs: opts.timeoutMs, endsInMs: endsAt - Date.now(), submissions: 0 };
    probes.push(seen);
    probeOutput = ok(`${PROBE_PASS_LINE}\n`);
    if (!args.includes('--inputs')) return undefined;
    const plan = JSON.parse(readFileSync(path.join(mountedAt(args, '/probe'), 'inputs.json'), 'utf8')) as { submissions: Array<{ fields: Record<string, string> }> };
    values = plan.submissions.flatMap((s) => Object.values(s.fields));
    seen.submissions = plan.submissions.length;
    if (fake.probe) { probeOutput = fake.probe; return undefined; }
    const { session, wrongPassword, signedInAgain } = JSON.parse(PROBE_PASS_LINE);
    probeOutput = ok(JSON.stringify({ reachable: true, signIn: { status: 302, cookieCount: 1 }, signInSentAt: 1, session, wrongPassword, signedInAgain, submissions: plan.submissions.map(() => ({ status: 303, toSignIn: false, accepted: true })), error: null }));
    return undefined;
  });
  const snapshotDir = temps.make();
  const snapshotId = await writeSnapshot(snapshotDir, revision);
  const executor = createDockerExecutor({
    docker: TEST_DOCKER,
    snapshotDir,
    workDir: path.join(temps.make(), 'work'),
    probeDir: writeProbeDir(temps.make()),
    sourceReviewer: fake.reviewer ?? null,
    trafficWriters: fakeWriters().writers,
    run: docker.run,
    owner: 'ownerkey-tests',
  });
  executors.push(executor);
  await executor.recoverLeftovers();
  expect(executor.readiness().ok).toBe(true);
  const job = makeJob({ repository: 'example-org/shop-app', commitSha: 'a'.repeat(40), snapshotId, checks });
  job.mode = 'live';
  return { executor, job, probes };
}

/** The whole job as the worker runs it, with its real time limit. */
async function runJob(jobTimeoutMs: number, checks: CheckRef[], fake: Fake): Promise<JobStatusV1> {
  const { executor, job } = await setup(checks, fake);
  const engine = createLabEngine({ executor, jobs: createMemoryJobStore(), workerId: 'lab-test', maxAttempts: 1, jobTimeoutMs });
  engine.start();
  try {
    const { job_id } = engine.submit(job);
    await engine.idle();
    return engine.status(job_id)!;
  } finally {
    await engine.stop();
  }
}

describe('docker executor: the limit of the probe container', () => {
  const longest = (submissions: number, signIn: boolean) =>
    probeTimeMs({
      startupTimeoutMs: TEST_DOCKER.startupTimeoutMs,
      requestTimeoutMs: 5000,
      inputs: signIn ? { signIn: { path: '/login', usernameField: 'u', passwordField: 'p' }, submissions: Array(submissions).fill({ path: '/', fields: {} }) } : null,
    });

  it('regression: covers every request the probe can make, controls included, in both checks', async () => {
    const { executor, job, probes } = await setup([CHECK_SESSION_COOKIE_HTTPONLY, CHECK_INPUT_NOT_LOGGED], {});
    const results = await executor.execute(job, jobOf(900_000));
    expect(results.map((r) => r.outcome)).toEqual(['pass', 'pass']);
    const [cookie, input] = probes;
    expect(input!.submissions).toBeGreaterThan(0);
    expect(cookie!.timeoutMs).toBeGreaterThan(longest(0, false));
    expect(input!.timeoutMs).toBeGreaterThan(longest(input!.submissions, true));
    expect(cookie!.endsInMs).toBeGreaterThanOrEqual(longest(0, false));
    expect(input!.endsInMs).toBeGreaterThanOrEqual(longest(input!.submissions, true));
    // The probe is done, and has printed, before its container is stopped.
    for (const probe of probes) expect(probe.timeoutMs - probe.endsInMs).toBeGreaterThanOrEqual(1000);
  });

  it('is within the time of the check in a short job', async () => {
    const { executor, job, probes } = await setup([CHECK_SESSION_COOKIE_HTTPONLY, CHECK_INPUT_NOT_LOGGED], {});
    await executor.execute(job, jobOf(6000));
    expect(probes).toHaveLength(2);
    for (const probe of probes) {
      expect(probe.timeoutMs).toBeLessThan(4500);
      expect(probe.endsInMs).toBeLessThan(probe.timeoutMs);
      expect(probe.endsInMs).toBeGreaterThan(500);
    }
  });

  it('regression: reads what the app printed also when the probe was stopped before it reported', async () => {
    const stopped = { code: 1, stdout: '', stderr: '\n[stopped: time limit or output limit reached]', cutOff: true };
    const run = async (logs: Fake['logs']) => {
      const { executor, job } = await setup([CHECK_INPUT_NOT_LOGGED], { probe: stopped, logs });
      const [result] = await executor.execute(job, makeContext().ctx);
      expectValidResult(result!);
      return result!;
    };
    const leaked = await run((values) => ok(`saved ${values[0]}\n`));
    expect(leaked.outcome).toBe('fail');
    expect(leaked.observations.map((o) => o.status)).toEqual(['violated']);
    expect(await run(() => ok('listening\n'))).toMatchObject({ outcome: 'error', observations: [], summary: 'The input probe did not return a readable result, so the check has no verdict.' });
  });
});

describe('a check that runs out of time costs the job no other result', () => {
  const MIXED = [CHECK_SESSION_COOKIE_HTTPONLY, CHECK_INPUT_NOT_LOGGED, CHECK_COOKIE_FLAGS_SOURCE];

  it('regression: an app that never drains, in a job of 6 seconds', async () => {
    const status = await runJob(6000, MIXED, { neverDrains: true });
    expect(status).toMatchObject({ state: 'complete', failure: null });
    expect(status.results!.map((r) => r.outcome)).toEqual(['pass', 'error', 'nothing_flagged']);
    expect(status.results![1]!.summary).toBe('The lab could not confirm that it read everything the app printed, so the check has no verdict.');
  }, 15_000);

  it('regression: keeps a leak it read when the last read of the log does not come back', async () => {
    let reads = 0;
    const status = await runJob(6000, MIXED, {
      logs: (values, _password, _args, signal) => (++reads > 2 ? hangs({ timeoutMs: 30_000, ...(signal ? { signal } : {}) }) : ok(`saved ${values[0]}\n`)),
    });
    expect(status.state).toBe('complete');
    expect(status.results!.map((r) => r.outcome)).toEqual(['pass', 'fail', 'nothing_flagged']);
    expect(status.results![1]!.summary).toContain('The output was incomplete');
  }, 15_000);

  it('regression: a cleanup that Docker does not answer takes no more than its part, and no other app is started after it', async () => {
    const status = await runJob(6000, MIXED, { silent: (args) => args[0] === 'rm' });
    expect(status).toMatchObject({ state: 'complete', failure: null });
    expect(status.results!.map((r) => r.outcome)).toEqual(['pass', 'error', 'nothing_flagged']);
    expect(status.results![1]!.reason).toContain('of an earlier check of this review are gone');
  }, 15_000);

  it('regression: a leak it read is kept when Docker answers nothing after that', async () => {
    let read = false;
    const status = await runJob(6000, [CHECK_INPUT_NOT_LOGGED, CHECK_COOKIE_FLAGS_SOURCE], {
      logs: (values) => ((read = true), ok(`saved ${values[0]}\n`)),
      silent: () => read,
    });
    expect(status).toMatchObject({ state: 'complete', failure: null });
    expect(status.results!.map((r) => r.outcome)).toEqual(['fail', 'nothing_flagged']);
    expect(status.results![0]!.summary).toContain('The output was incomplete');
  }, 15_000);

  it.each([1000, 1500, 3000])('keeps every result of an app that never drains, in a job of %d ms', async (jobTimeoutMs) => {
    const quiet = await runJob(jobTimeoutMs, MIXED, { neverDrains: true });
    expect(quiet).toMatchObject({ state: 'complete', failure: null });
    expect(quiet.results!.map((r) => r.outcome)).toEqual(['pass', 'error', 'nothing_flagged']);
    const leaking = await runJob(jobTimeoutMs, MIXED, { neverDrains: true, logs: (values) => ok(`saved ${values[0]}\n`) });
    expect(leaking.results!.map((r) => r.outcome)).toEqual(['pass', 'fail', 'nothing_flagged']);
  }, 15_000);

  it('keeps a password it read when there is no time left to find out where it came from', async () => {
    const status = await runJob(4000, [CHECK_INPUT_NOT_LOGGED], {
      logs: (_values, password, args, signal) => (args.includes('--until') ? hangs({ timeoutMs: 30_000, ...(signal ? { signal } : {}) }) : ok(`config ${password}\n`)),
    });
    expect(status.results?.[0]?.observations.find((o) => o.key === 'sign-in-password')).toMatchObject({ status: 'violated', title: 'Synthetic password written to the logs' });
  }, 15_000);

  it('regression: the source rules keep what they found when their time runs out between two files', async () => {
    const dir = path.join(temps.make(), 'rev');
    mkdirSync(dir);
    for (const name of ['a.js', 'b.js', 'c.js']) writeFileSync(path.join(dir, name), "res.cookie('sid', id);\n");
    const { executor, job } = await setup([CHECK_COOKIE_FLAGS_SOURCE], {}, path.relative(FIXTURE_REPOS_DIR, dir));
    // The job goes on; only the part of this check is used up, once the first file has been read.
    let reading = false;
    let asked = 0;
    const ctx = makeContext().ctx;
    const results = await executor.execute(job, {
      ...ctx,
      onProgress: (p) => void (reading = p.phase === 'running cookie-flags-source'),
      timeLeftMs: () => (reading && ++asked > 3 ? 0 : 60_000),
    });
    results.forEach(expectValidResult);
    expect(results[0]).toMatchObject({ outcome: 'flagged', coverage: { complete: false, unreviewed_paths: ['b.js', 'c.js'] } });
    expect(results[0]!.observations).toHaveLength(1);
  });

  /** A model that answers after `ms`, or stops when it is told to, as the real client does. */
  const slowModel = (ms: number, content: string): ModelClient => ({
    describe: () => ({ configured: true, model: 'example-model', contextTokens: 100_000, maxOutputTokens: null, replyReserveTokens: 1000 }),
    available: async () => true,
    estimateTokens: (text) => Math.ceil(text.length / 3.5),
    chat: ({ signal }) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ content, model: 'example-model', usage: null }), ms);
        signal?.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true });
      }),
  });

  it.each<[string, SourceReviewer]>([
    ['two slow replies it cannot read', createModelSourceReviewer({ model: slowModel(1200, 'I found nothing.') })],
    ['a reviewer that never answers, not even to a stop', () => new Promise(() => {})],
  ])('regression: the model source review ends without a verdict on %s', async (_name, reviewer) => {
    const status = await runJob(2000, [CHECK_COOKIE_FLAGS_SOURCE, CHECK_MODEL_SOURCE_REVIEW], { reviewer });
    expect(status.state).toBe('complete');
    expect(status.results!.map((r) => r.outcome)).toEqual(['nothing_flagged', 'error']);
    expect(status.results![1]!.summary).toBe(OUT_OF_TIME);
  }, 15_000);
});

describe('fixture executor: an app that never drains, really started', () => {
  const SAVED = '    notes.push(note);\n';

  async function run(onSave: string, jobMs: number) {
    const dir = path.join(temps.make(), 'app');
    mkdirSync(dir);
    cpSync(path.join(FIXTURE_REPOS_DIR, 'team-notes/rev-2-quiet-logs'), dir, { recursive: true });
    const file = path.join(dir, 'server.js');
    const source = readFileSync(file, 'utf8');
    expect(source).toContain(SAVED);
    writeFileSync(file, source.replace(SAVED, `${SAVED}${onSave}\n`).replace("'use strict';", "'use strict';\nsetInterval(() => {}, 1000);"));
    const job = jobOf(jobMs);
    const time = startCheckTime(job, 1);
    try {
      const result = await runFixtureInputs(dir, fakeWriters().writers, 10_000, time);
      expectValidResult(result);
      return { result, leftMs: job.timeLeftMs() };
    } finally {
      time.end();
    }
  }

  it('regression: is done, without a verdict, before a job of 6 seconds is over', async () => {
    const { result, leftMs } = await run('', 6000);
    expect(result).toMatchObject({ outcome: 'error', observations: [], summary: 'The lab could not confirm that it read everything the app printed, so the check has no verdict.' });
    expect(leftMs).toBeGreaterThan(1000);
  }, 15_000);

  it('keeps the entries it found', async () => {
    const { result, leftMs } = await run('console.log(note.body);', 6000);
    expect(result.outcome).toBe('fail');
    expect(leftMs).toBeGreaterThan(1000);
  }, 15_000);
});
