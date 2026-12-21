import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../checks/catalog.ts';
import { resolveFixtureSnapshot } from '../../../fixtures/manifest.ts';
import { checkRefKey } from '../contract.ts';
import type { CheckRef, CheckResultV1, JobRequestV1 } from '../contract.ts';
import { JobFailure } from '../ports.ts';
import type { ExecutionContext, JobExecutor } from '../ports.ts';
import { runInputProbe, runSignInProbe } from '../../../lab-probe/probe.mjs';
import { clipTail, elapsedMs, noVerdictResult } from '../checks/common.ts';
import { cookieFlagsSourceResult } from '../checks/cookie-flags-source.ts';
import { inputLoggingResult, planInputLogging } from '../checks/input-logging.ts';
import type { TrafficWriter } from '../traffic.ts';
import { sessionCookieResult } from '../checks/session-cookie.ts';
import { detectStack } from '../checks/stack.ts';
import { readSourceFiles } from '../snapshots.ts';
import type { SourceReadResult } from '../snapshots.ts';
import { ALL_LAB_CHECKS, abortError, readWhenQuiet, runChecksInOrder } from './common.ts';
import type { CheckHandler } from './common.ts';

export interface FixtureExecutorOptions {
  startupTimeoutMs?: number;
  /** Local models for the input-logging check. None, and that check is skipped. */
  trafficWriters?: readonly TrafficWriter[];
  /** The most the models may take to write that check's input, all together. See trafficDeadlineMs. */
  trafficDeadlineMs?: number;
}

const REQUEST_TIMEOUT_MS = 3_000;
const STDERR_KEEP = 4 * 1024;
const OUTPUT_KEEP = 256 * 1024;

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
  stop(): Promise<void>;
}

async function startFixtureApp(dir: string, signal: AbortSignal): Promise<FixtureApp> {
  const port = await reservePort();
  if (signal.aborted) throw abortError(signal);
  const username = `synthetic-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');

  const child = spawn(process.execPath, ['server.js'], {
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
    async stop() {
      signal.removeEventListener('abort', onAbort);
      if (!exited) child.kill('SIGKILL');
      await exitedPromise;
    },
  };
}

async function runFixtureApp(dir: string, startupTimeoutMs: number, signal: AbortSignal): Promise<CheckResultV1> {
  const started = performance.now();
  const app = await startFixtureApp(dir, signal);
  try {
    const probe = await runSignInProbe({
      baseUrl: app.baseUrl,
      username: app.username,
      password: app.password,
      startupTimeoutMs,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      signal: app.stopWaiting,
    });
    if (signal.aborted) throw abortError(signal);
    const stderr = app.stderrTail();
    const logTail = !probe.reachable && stderr.trim() ? clipTail(stderr.trim(), 500) : null;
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

async function runFixtureInputs(
  dir: string,
  writers: readonly TrafficWriter[],
  startupTimeoutMs: number,
  signal: AbortSignal,
  trafficDeadlineMs?: number,
): Promise<CheckResultV1> {
  const started = performance.now();
  const planned = await planInputLogging(dir, writers, signal, started, trafficDeadlineMs);
  if ('result' in planned) return planned.result;
  const { plan } = planned;

  const app = await startFixtureApp(dir, signal);
  try {
    let startupOutput: string | null = null;
    const probe = await runInputProbe({
      baseUrl: app.baseUrl,
      username: app.username,
      password: app.password,
      signIn: plan.manifest.signIn,
      submissions: plan.submissions,
      startupTimeoutMs,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      signal: app.stopWaiting,
      onSignIn: () => {
        startupOutput = app.output().text;
      },
    });
    if (signal.aborted) throw abortError(signal);
    // Output written while handling the last requests can arrive after their responses, from an
    // app that writes its log in batches too: read once it has stopped growing.
    const output = probe.reachable
      ? await readWhenQuiet(async () => app.output(), (read) => read.text.length, signal, { stop: (read) => !read.complete })
      : app.output();
    return inputLoggingResult({
      ...plan,
      probe,
      output: output.text,
      outputComplete: output.complete,
      startupOutput,
      password: app.password,
      startupTimeoutMs,
      exitCode: app.exitCode(),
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

    async execute(job: JobRequestV1, ctx: ExecutionContext): Promise<CheckResultV1[]> {
      if (ctx.signal.aborted) throw abortError(ctx.signal);
      const resolved = resolveFixtureSnapshot(job.source.snapshot_id);
      if (!resolved) throw new JobFailure('snapshot_missing', 'No fixture snapshot has this id.');
      if (resolved.commit.sha !== job.source.commit_sha) {
        throw new JobFailure('snapshot_invalid', 'The snapshot does not belong to the requested commit.');
      }
      ctx.onProgress({ phase: 'preparing', checks_done: 0, checks_total: job.checks.length });

      const dir = resolved.dir;
      let sources: Promise<SourceReadResult> | null = null;
      const readSources = () => (sources ??= readSourceFiles(dir));

      const handlers = new Map<string, CheckHandler>([
        [
          checkRefKey(CHECK_SESSION_COOKIE_HTTPONLY),
          async (check) => {
            const started = performance.now();
            const stack = await detectStack(dir);
            if (!stack.supported) {
              return noVerdictResult(check, 'assertion', 'unsupported', 'The app was not started because its stack is not supported.', stack.reason, elapsedMs(started));
            }
            return runFixtureApp(dir, startupTimeoutMs, ctx.signal);
          },
        ],
        [checkRefKey(CHECK_INPUT_NOT_LOGGED), async () => runFixtureInputs(dir, trafficWriters, startupTimeoutMs, ctx.signal, options.trafficDeadlineMs)],
        [
          checkRefKey(CHECK_COOKIE_FLAGS_SOURCE),
          async () => {
            const read = await readSources();
            return cookieFlagsSourceResult(read.files, { signal: ctx.signal, omitted: read.omitted });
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
