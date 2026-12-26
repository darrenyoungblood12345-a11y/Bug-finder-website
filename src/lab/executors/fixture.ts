import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { CHECK_COMMITTED_SECRETS, CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../checks/catalog.ts';
import { resolveFixtureSnapshot } from '../../../fixtures/manifest.ts';
import { checkRefKey } from '../contract.ts';
import type { CheckRef, CheckResultV1, JobRequestV1 } from '../contract.ts';
import { JobFailure } from '../ports.ts';
import type { ExecutionContext, JobExecutor } from '../ports.ts';
import { probeTimeMs, runInputProbe, runSignInProbe } from '../../../lab-probe/probe.mjs';
import type { InputProbePlan } from '../../../lab-probe/probe.mjs';
import { stepTimeMs } from '../check-time.ts';
import type { CheckTime } from '../check-time.ts';
import { elapsedMs, noVerdictResult } from '../checks/common.ts';
import { committedSecretsResult } from '../checks/committed-secrets.ts';
import { cookieFlagsSourceResult } from '../checks/cookie-flags-source.ts';
import { inputLoggingResult, planInputLogging } from '../checks/input-logging.ts';
import { createModelMeter } from '../model-meter.ts';
import { meteredWriters, trafficDeadlineMs } from '../traffic.ts';
import type { TrafficWriter } from '../traffic.ts';
import { sessionCookieResult } from '../checks/session-cookie.ts';
import { prepareApp } from '../dependencies.ts';
import { readSourceFiles } from '../snapshots.ts';
import type { SourceReadResult } from '../snapshots.ts';
import { ALL_LAB_CHECKS, DRAINED_EXIT_CODE, DRAIN_NODE_ARGS, DRAIN_SIGNAL, DRAIN_WAIT_MS, OUTPUT_WAIT_MAX_MS, abortError, modelStates, readWhenQuiet, runChecksInOrder, untilAborted } from './common.ts';
import type { CheckHandler } from './common.ts';

export interface FixtureExecutorOptions {
  startupTimeoutMs?: number;
  /** Local models for the input-logging check. None, and that check is skipped. */
  trafficWriters?: readonly TrafficWriter[];
}

const REQUEST_TIMEOUT_MS = 3_000;
/** Far more than is shown: the check redacts before it clips, and needs to see where a secret starts. */
const STDERR_KEEP = 64 * 1024;
const OUTPUT_KEEP = 256 * 1024;
/** How long what a stopped app had printed may take to arrive. */
const PIPE_WAIT_MS = 1_000;

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('no port'))));
    });
  });
}

/** The whole environment of a demo app process. HOST keeps it on loopback: in fixture mode it runs on the host itself. */
export function fixtureAppEnv(port: number, username: string, password: string): NodeJS.ProcessEnv {
  return {
    PORT: String(port),
    HOST: '127.0.0.1',
    LAB_SYNTHETIC_USER: username,
    LAB_SYNTHETIC_PASSWORD: password,
    PATH: process.env.PATH ?? '',
  };
}

/**
 * Keeps what an app prints, each stream on its own up to `limit` characters, so a line that
 * arrives in two chunks is never split by a chunk of the other stream between them. The text
 * is stdout, then stderr, as the Docker executor reads it.
 */
export function createOutputKeeper(limit: number = OUTPUT_KEEP) {
  const kept = { stdout: '', stderr: '' };
  let complete = true;
  return {
    add(stream: 'stdout' | 'stderr', chunk: string): void {
      const room = limit - kept[stream].length;
      if (chunk.length > room) complete = false;
      if (room > 0) kept[stream] += chunk.slice(0, room);
    },
    output(): { text: string; complete: boolean } {
      return { text: kept.stderr ? `${kept.stdout}\n${kept.stderr}` : kept.stdout, complete };
    },
  };
}

interface FixtureApp {
  baseUrl: string;
  username: string;
  password: string;
  /** Aborts when the app exits or the job is aborted. */
  stopWaiting: AbortSignal;
  exitCode(): number | null;
  /** The last bytes the app wrote to stderr. */
  stderrTail(): string;
  /** Everything the app printed: stdout, then stderr, each up to OUTPUT_KEEP. */
  output(): { text: string; complete: boolean };
  /**
   * Asks the app to finish and waits for it. True only when it ended with nothing left to run
   * (see DRAIN_SIGNAL) and its output was read to the end. Otherwise it is stopped.
   */
  drain(time: CheckTime): Promise<boolean>;
  stop(): Promise<void>;
}

/** Whether `promise` settles within `ms`. Rejects when `signal` aborts. */
async function endsWithin(promise: Promise<void>, ms: number, signal: AbortSignal): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  try {
    return await untilAborted(Promise.race([promise.then(() => true as const), late]), signal);
  } finally {
    clearTimeout(timer);
  }
}

async function startFixtureApp(dir: string, signal: AbortSignal): Promise<FixtureApp> {
  const port = await reservePort();
  if (signal.aborted) throw abortError(signal);
  const username = `synthetic-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');

  const child = spawn(process.execPath, [...DRAIN_NODE_ARGS, 'server.js'], {
    cwd: dir,
    env: fixtureAppEnv(port, username, password),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  const kept = createOutputKeeper();
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => kept.add('stdout', chunk));
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_KEEP);
    kept.add('stderr', chunk);
  });

  const stopWaiting = new AbortController();
  let exitCode: number | null = null;
  let exited = false;
  const exitedPromise = new Promise<void>((resolve) => {
    const done = (code: number | null) => {
      if (!exited) {
        exited = true;
        exitCode = code;
      }
      stopWaiting.abort();
      resolve();
    };
    child.once('exit', (code) => done(code));
    child.once('error', () => done(null));
  });
  // Unlike 'exit', 'close' comes once both output streams have been read to their end.
  const outputEnded = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const onAbort = () => stopWaiting.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) stopWaiting.abort();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    username,
    password,
    stopWaiting: stopWaiting.signal,
    exitCode: () => (exited ? exitCode : null),
    stderrTail: () => stderr,
    output: () => kept.output(),
    async drain(time) {
      // An app that ended before it was asked to did not drain, whatever its exit code.
      const asked = !exited && child.kill(DRAIN_SIGNAL);
      const ended = await endsWithin(outputEnded, stepTimeMs(DRAIN_WAIT_MS, time.leftMs(), PIPE_WAIT_MS), signal);
      if (ended) return asked && exitCode === DRAINED_EXIT_CODE;
      if (!exited) child.kill('SIGKILL');
      // What it had printed can still be in the pipe. A process it started may hold that open.
      await endsWithin(outputEnded, stepTimeMs(PIPE_WAIT_MS, time.leftMs(), 0), signal);
      return false;
    },
    async stop() {
      signal.removeEventListener('abort', onAbort);
      if (!exited) child.kill('SIGKILL');
      await exitedPromise;
    },
  };
}

/** When a probe started now has to be done, with `laterMs` for what the check does after it. */
function probeEndsAt(inputs: InputProbePlan | null, startupTimeoutMs: number, laterMs: number, time: CheckTime): number {
  return Date.now() + stepTimeMs(probeTimeMs({ startupTimeoutMs, requestTimeoutMs: REQUEST_TIMEOUT_MS, inputs }), time.leftMs(), laterMs);
}

/** On this machine, outside any container, the lab starts no app that brings packages along. */
const prepareFixtureApp = (dir: string, signal: AbortSignal) => prepareApp({ sourceDir: dir, runDir: dir, fetchPackage: null, signal });

async function runFixtureApp(dir: string, startupTimeoutMs: number, time: CheckTime): Promise<CheckResultV1> {
  const { signal } = time;
  const started = performance.now();
  const app = await startFixtureApp(dir, signal);
  try {
    const probe = await runSignInProbe({
      baseUrl: app.baseUrl,
      username: app.username,
      password: app.password,
      startupTimeoutMs,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      endsAt: probeEndsAt(null, startupTimeoutMs, 0, time),
      signal: app.stopWaiting,
    });
    if (signal.aborted) throw abortError(signal);
    const logTail = probe.reachable ? null : app.stderrTail().trim() || null;
    return sessionCookieResult({
      probe,
      startupTimeoutMs,
      exitCode: app.exitCode(),
      logTail,
      durationMs: elapsedMs(started),
    });
  } finally {
    await app.stop();
  }
}

/** Exported for tests, which run it on apps that are not in the manifest. */
export async function runFixtureInputs(
  dir: string,
  writers: readonly TrafficWriter[],
  startupTimeoutMs: number,
  time: CheckTime,
  /** The most the models may take to write the input, all together. See trafficDeadlineMs. */
  writingMs?: number,
): Promise<CheckResultV1> {
  const { signal } = time;
  const started = performance.now();
  const planned = await planInputLogging(dir, () => prepareFixtureApp(dir, signal), writers, signal, started, writingMs);
  if ('result' in planned) return planned.result;
  const { plan } = planned;

  const app = await startFixtureApp(dir, signal);
  try {
    let startupOutput: string | null = null;
    const inputs = { signIn: plan.manifest.signIn, submissions: plan.submissions };
    const asked = await runInputProbe({
      baseUrl: app.baseUrl,
      username: app.username,
      password: app.password,
      ...inputs,
      startupTimeoutMs,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      endsAt: probeEndsAt(inputs, startupTimeoutMs, OUTPUT_WAIT_MAX_MS + DRAIN_WAIT_MS + PIPE_WAIT_MS, time),
      signal: app.stopWaiting,
      onSignIn: () => {
        startupOutput = app.output().text;
      },
    });
    // Stopped by the end of this check's time, it could not say so itself.
    const probe = time.isUp() ? { ...asked, outOfTime: true as const } : asked;
    const exitCode = app.exitCode();
    let drained = false;
    try {
      if (signal.aborted) throw abortError(signal);
      // Output written while handling the last requests can arrive after their responses: the app
      // gets until its output stops growing, then is asked to finish, and is read again.
      if (probe.reachable) {
        const quiet = await readWhenQuiet(async () => app.output(), (read) => read.text.length, signal, {
          maxMs: stepTimeMs(OUTPUT_WAIT_MAX_MS, time.leftMs(), DRAIN_WAIT_MS + PIPE_WAIT_MS),
          stop: (read) => !read.complete,
        });
        if (quiet.complete) drained = await app.drain(time);
      }
    } catch (err) {
      // Out of time: what the app printed so far still counts, but not as all of it.
      if (!time.isUp()) throw err;
    }
    const output = app.output();
    return inputLoggingResult({
      ...plan,
      probe,
      output: output.text,
      outputComplete: drained && output.complete,
      // Without a sign-in, all of it was printed before one.
      startupOutput: startupOutput ?? output.text,
      password: app.password,
      startupTimeoutMs,
      exitCode,
      durationMs: elapsedMs(started),
    });
  } finally {
    await app.stop();
  }
}

/** Runs the bundled demo apps in fixtures/repos/. It never runs anything else. */
export function createFixtureExecutor(options: FixtureExecutorOptions = {}): JobExecutor {
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  const trafficWriters = options.trafficWriters ?? [];

  return {
    runner: 'fixture',
    modes: ['fixture'],
    supportedChecks: (): CheckRef[] => ALL_LAB_CHECKS.map((check) => ({ ...check })),
    modelStates: () => modelStates(trafficWriters, null),
    installsPackages: false,

    async execute(job: JobRequestV1, ctx: ExecutionContext): Promise<CheckResultV1[]> {
      if (ctx.signal.aborted) throw abortError(ctx.signal);
      const resolved = resolveFixtureSnapshot(job.source.snapshot_id);
      if (!resolved) throw new JobFailure('snapshot_missing', 'No fixture snapshot has this id.');
      if (resolved.commit.sha !== job.source.commit_sha) {
        throw new JobFailure('snapshot_invalid', 'The snapshot does not belong to the requested commit.');
      }
      ctx.onProgress({ phase: 'preparing', checks_done: 0, checks_total: job.checks.length });
      const writers = meteredWriters(trafficWriters, createModelMeter((usage) => ctx.onModelUsage?.(usage)));
      const jobMs = ctx.timeLeftMs?.() ?? Number.POSITIVE_INFINITY;

      const dir = resolved.dir;
      let sources: Promise<SourceReadResult> | null = null;
      const readSources = () => (sources ??= readSourceFiles(dir));

      const handlers = new Map<string, CheckHandler>([
        [
          checkRefKey(CHECK_SESSION_COOKIE_HTTPONLY),
          async (check, time) => {
            const started = performance.now();
            const app = await prepareFixtureApp(dir, time.signal);
            if (!app.ready) return noVerdictResult(check, 'assertion', app.outcome, app.summary, app.reason, elapsedMs(started));
            return runFixtureApp(dir, startupTimeoutMs, time);
          },
        ],
        [checkRefKey(CHECK_INPUT_NOT_LOGGED), async (_check, time) => runFixtureInputs(dir, writers, startupTimeoutMs, time, trafficDeadlineMs(jobMs, time.leftMs()))],
        [
          checkRefKey(CHECK_COOKIE_FLAGS_SOURCE),
          async (_check, time) => {
            const read = await untilAborted(readSources(), time.signal);
            return cookieFlagsSourceResult(read.files, { signal: ctx.signal, leftMs: time.leftMs, omitted: read.omitted });
          },
        ],
        [
          checkRefKey(CHECK_COMMITTED_SECRETS),
          async (_check, time) => {
            const read = await untilAborted(readSources(), time.signal);
            return committedSecretsResult(read.files, { signal: ctx.signal, leftMs: time.leftMs, omitted: read.omitted });
          },
        ],
        [
          checkRefKey(CHECK_MODEL_SOURCE_REVIEW),
          async (check) =>
            noVerdictResult(check, 'source_review', 'skipped', 'The model source review did not run.', 'Fixture mode has no model, so this check did not run.', 0),
        ],
      ]);

      return runChecksInOrder(job, ctx, handlers);
    },
  };
}
