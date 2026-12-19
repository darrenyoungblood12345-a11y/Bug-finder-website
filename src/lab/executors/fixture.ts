import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../checks/catalog.ts';
import { resolveFixtureSnapshot } from '../../../fixtures/manifest.ts';
import { checkRefKey } from '../contract.ts';
import type { CheckRef, CheckResultV1, JobRequestV1 } from '../contract.ts';
import { JobFailure } from '../ports.ts';
import type { ExecutionContext, JobExecutor } from '../ports.ts';
import { runSignInProbe } from '../../../lab-probe/probe.mjs';
import { clipTail, elapsedMs, noVerdictResult } from '../checks/common.ts';
import { cookieFlagsSourceResult } from '../checks/cookie-flags-source.ts';
import { sessionCookieResult } from '../checks/session-cookie.ts';
import { detectStack } from '../checks/stack.ts';
import { readSourceFiles } from '../snapshots.ts';
import type { SourceReadResult } from '../snapshots.ts';
import { ALL_LAB_CHECKS, abortError, runChecksInOrder } from './common.ts';
import type { CheckHandler } from './common.ts';

export interface FixtureExecutorOptions {
  startupTimeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 3_000;
const STDERR_KEEP = 4 * 1024;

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

async function runFixtureApp(dir: string, startupTimeoutMs: number, signal: AbortSignal): Promise<CheckResultV1> {
  const started = performance.now();
  const port = await reservePort();
  if (signal.aborted) throw abortError(signal);
  const username = `synthetic-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');

  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: fixtureAppEnv(port, username, password),
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_KEEP);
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

  try {
    const probe = await runSignInProbe({
      baseUrl: `http://127.0.0.1:${port}`,
      username,
      password,
      startupTimeoutMs,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      signal: stopWaiting.signal,
    });
    if (signal.aborted) throw abortError(signal);
    const logTail = !probe.reachable && stderr.trim() ? clipTail(stderr.trim(), 500) : null;
    return sessionCookieResult({
      probe,
      startupTimeoutMs,
      exitCode: exited ? exitCode : null,
      logTail,
      durationMs: elapsedMs(started),
    });
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!exited) child.kill('SIGKILL');
    await exitedPromise;
  }
}

/** Runs the bundled demo apps in fixtures/repos/. It never runs anything else. */
export function createFixtureExecutor(options: FixtureExecutorOptions = {}): JobExecutor {
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;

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
