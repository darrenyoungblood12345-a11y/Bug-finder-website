import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../checks/catalog.ts';
import type { WorkerConfig } from '../../config.ts';
import { checkRefKey, checkResultSchema } from '../contract.ts';
import type { CheckKind, CheckRef, CheckResultV1, JobRequestV1 } from '../contract.ts';
import { JobFailure } from '../ports.ts';
import type { ExecutionContext, JobExecutor, SourceReviewer } from '../ports.ts';
import { clipTail, elapsedMs, noVerdictResult } from '../checks/common.ts';
import { cookieFlagsSourceResult } from '../checks/cookie-flags-source.ts';
import { inputLoggingResult, parseInputProbeOutput, planInputLogging } from '../checks/input-logging.ts';
import { parseProbeOutput, sessionCookieResult } from '../checks/session-cookie.ts';
import { detectStack } from '../checks/stack.ts';
import { extractSnapshot, readSourceFiles } from '../snapshots.ts';
import type { TrafficWriter } from '../traffic.ts';
import { ALL_LAB_CHECKS, abortError, runChecksInOrder, untilAborted } from './common.ts';
import type { CheckHandler } from './common.ts';

export interface DockerRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the container CLI with an argument list. Never through a shell. */
export type DockerRun = (args: string[], opts: { timeoutMs: number; signal?: AbortSignal }) => Promise<DockerRunResult>;

export interface DockerExecutorOptions {
  docker: WorkerConfig['docker'];
  /** Directory holding `<sha256>.tar.gz` snapshots, prepared by the trusted side. */
  snapshotDir: string;
  /** Scratch space for per-job extraction. */
  workDir: string;
  /** Directory with probe.mjs. Each job gets its own copy, mounted read-only into the probe container. */
  probeDir?: string;
  sourceReviewer: SourceReviewer | null;
  /** Local models for the input-logging check. None, and that check is skipped. */
  trafficWriters?: readonly TrafficWriter[];
  run?: DockerRun;
}

const OUTPUT_CAP = 256 * 1024;
const CLI_TIMEOUT_MS = 30_000;
const PROBE_REQUEST_TIMEOUT_MS = 5_000;
const LOG_SETTLE_MS = 500;
const INPUT_PLAN_FILE = 'inputs.json';
const APP_PORT = 8080;
const CONTAINER_USER = '10001:10001';
const REVIEWER_OUTCOMES: ReadonlySet<string> = new Set(['flagged', 'nothing_flagged', 'error']);
const PROBE_FILE = 'probe.mjs';
const DEFAULT_PROBE_DIR = fileURLToPath(new URL('../../../lab-probe/', import.meta.url));

function capOutput(value: unknown): string {
  const text = typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : '';
  return text.length > OUTPUT_CAP ? text.slice(0, OUTPUT_CAP) : text;
}

export function defaultDockerRun(bin: string): DockerRun {
  return (args, opts) =>
    new Promise((resolve, reject) => {
      execFile(
        bin,
        args,
        { timeout: opts.timeoutMs, signal: opts.signal, maxBuffer: OUTPUT_CAP, encoding: 'utf8', windowsHide: true, shell: false },
        (error, stdout, stderr) => {
          if (!error) return resolve({ code: 0, stdout: capOutput(stdout), stderr: capOutput(stderr) });
          if (opts.signal?.aborted) return reject(abortError(opts.signal));
          const err = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean };
          if (err.code === 'ENOENT') return resolve({ code: 127, stdout: '', stderr: 'container CLI not found' });
          const code: number = typeof err.code === 'number' && err.code !== 0 ? err.code : 1;
          const note = err.killed ? '\n[stopped: time limit or output limit reached]' : '';
          resolve({ code, stdout: capOutput(stdout), stderr: capOutput(stderr) + note });
        },
      );
    });
}

/** Every container and network the lab creates carries this label, so leftovers can be found. */
export const LAB_LABEL = 'bug-finder-lab=1';
const JOB_LABEL_KEY = 'bug-finder-job';
const DOCKER_ID = /^[0-9a-f]{12,64}$/;

function labelFlags(suffix: string): string[] {
  return ['--label', LAB_LABEL, '--label', `${JOB_LABEL_KEY}=${suffix}`];
}

/** Ids printed one per line by `docker ps -q` / `docker network ls -q`. Anything else is ignored. */
function parseIds(result: DockerRunResult): string[] {
  if (result.code !== 0) return [];
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => DOCKER_ID.test(line));
}

/** Runs a cleanup command; never throws. Returns whether it succeeded. */
async function tryRun(run: DockerRun, args: string[]): Promise<boolean> {
  try {
    return (await run(args, { timeoutMs: CLI_TIMEOUT_MS })).code === 0;
  } catch {
    return false;
  }
}

async function listIds(run: DockerRun, args: string[]): Promise<string[]> {
  try {
    return parseIds(await run(args, { timeoutMs: CLI_TIMEOUT_MS }));
  } catch {
    return [];
  }
}

/** Removes containers, then networks, that carry `label`. Network removal is retried once. */
async function removeLabelled(run: DockerRun, label: string): Promise<{ containers: number; networks: number }> {
  const containers = await listIds(run, ['ps', '-aq', '--filter', `label=${label}`]);
  if (containers.length > 0) await tryRun(run, ['rm', '-f', ...containers]);
  let networks = await listIds(run, ['network', 'ls', '-q', '--filter', `label=${label}`]);
  const found = networks.length;
  for (let attempt = 0; attempt < 2 && networks.length > 0; attempt++) {
    if (await tryRun(run, ['network', 'rm', ...networks])) break;
    if (attempt === 0) networks = await listIds(run, ['network', 'ls', '-q', '--filter', `label=${label}`]);
  }
  return { containers: containers.length, networks: found };
}

/**
 * Removes every container and network the lab ever created (label bug-finder-lab=1).
 * Meant for worker startup, before any job runs. Never throws.
 */
export async function sweepLabLeftovers(run: DockerRun): Promise<{ containers: number; networks: number }> {
  return removeLabelled(run, LAB_LABEL);
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await sleepFor(ms, undefined, { signal });
  } catch {
    throw abortError(signal);
  }
}

function hardeningFlags(docker: WorkerConfig['docker']): string[] {
  return [
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,size=64m',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--memory',
    docker.memory,
    '--memory-swap',
    docker.memory,
    '--cpus',
    docker.cpus,
    '--pids-limit',
    String(docker.pidsLimit),
    '--user',
    CONTAINER_USER,
  ];
}

export function createDockerExecutor(options: DockerExecutorOptions): JobExecutor {
  const { docker, snapshotDir, workDir, sourceReviewer } = options;
  const trafficWriters = options.trafficWriters ?? [];
  const probeDir = path.resolve(options.probeDir ?? DEFAULT_PROBE_DIR);
  const run = options.run ?? defaultDockerRun(docker.bin);

  async function cli(args: string[], signal?: AbortSignal, timeoutMs = CLI_TIMEOUT_MS): Promise<DockerRunResult> {
    return run(args, signal ? { timeoutMs, signal } : { timeoutMs });
  }

  async function ensureRuntime(needImage: boolean, signal: AbortSignal): Promise<void> {
    let version: DockerRunResult;
    try {
      version = await cli(['version', '--format', '{{.Server.Version}}'], signal);
    } catch (err) {
      if (signal.aborted) throw abortError(signal);
      throw new JobFailure('runtime_unavailable', 'The container runtime could not be reached.', { cause: err });
    }
    if (version.code !== 0) throw new JobFailure('runtime_unavailable', 'The container runtime is not available on the lab worker.');
    if (!needImage) return;
    let image: DockerRunResult;
    try {
      image = await cli(['image', 'inspect', '--format', '{{.Id}}', docker.runtimeImage], signal);
    } catch (err) {
      if (signal.aborted) throw abortError(signal);
      throw new JobFailure('runtime_unavailable', 'The container runtime could not be reached.', { cause: err });
    }
    if (image.code !== 0) {
      throw new JobFailure('runtime_unavailable', 'The lab runtime image is not present. The operator must load it; the lab never pulls images.');
    }
  }

  async function sessionCookieCheck(check: CheckRef, appDir: string, probeMount: string, signal: AbortSignal): Promise<CheckResultV1> {
    const started = performance.now();
    const stack = await detectStack(appDir);
    if (!stack.supported) {
      return noVerdictResult(check, 'assertion', 'unsupported', 'The app was not started because its stack is not supported.', stack.reason, elapsedMs(started));
    }

    const suffix = randomBytes(6).toString('hex');
    const network = `bf-${suffix}-net`;
    const app = `bf-${suffix}-app`;
    const probe = `bf-${suffix}-probe`;
    const username = `synthetic-${randomBytes(4).toString('hex')}`;
    const password = randomBytes(18).toString('base64url');
    const hardening = hardeningFlags(docker);
    const labels = labelFlags(suffix);
    const fail = (summary: string, reason: string) => noVerdictResult(check, 'assertion', 'error', summary, reason, elapsedMs(started));

    try {
      const net = await cli(['network', 'create', '--internal', ...labels, network], signal);
      if (net.code !== 0) return fail('The lab could not prepare an isolated network, so the check did not run.', 'Creating the isolated lab network failed.');

      const appRun = await cli(
        [
          'run', '-d', '--pull', 'never',
          '--name', app,
          '--network', network,
          '--network-alias', 'app',
          ...labels,
          ...hardening,
          '-v', `${appDir}:/app:ro`,
          '-w', '/app',
          '-e', `PORT=${APP_PORT}`,
          '-e', `LAB_SYNTHETIC_USER=${username}`,
          '-e', `LAB_SYNTHETIC_PASSWORD=${password}`,
          '-e', 'NODE_ENV=production',
          docker.runtimeImage,
          'node', 'server.js',
        ],
        signal,
      );
      if (appRun.code !== 0) return fail('The app container could not be created, so the check did not run.', 'The container runtime refused to start the app container.');

      const probeRun = await cli(
        [
          'run', '--rm', '--pull', 'never',
          '--name', probe,
          '--network', network,
          ...labels,
          ...hardening,
          '-v', `${probeMount}:/probe:ro`,
          '-e', `LAB_SYNTHETIC_USER=${username}`,
          '-e', `LAB_SYNTHETIC_PASSWORD=${password}`,
          '-e', `LAB_PROBE_STARTUP_TIMEOUT_MS=${docker.startupTimeoutMs}`,
          docker.runtimeImage,
          'node', `/probe/${PROBE_FILE}`, `http://app:${APP_PORT}`,
        ],
        signal,
        docker.startupTimeoutMs + CLI_TIMEOUT_MS,
      );
      const result = probeRun.code === 0 ? parseProbeOutput(probeRun.stdout) : null;
      if (!result) {
        return fail('The sign-in probe did not return a readable result, so the check did not run.', 'The probe container did not print a valid result, so the cookie attribute could not be checked.');
      }

      let exitCode: number | null = null;
      let logTail: string | null = null;
      if (!result.reachable) {
        const state = await cli(['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', app], signal);
        const match = /^(\w+) (-?\d+)\s*$/.exec(state.stdout.trim());
        if (match && match[1] === 'exited') exitCode = Number(match[2]);
        const logs = await cli(['logs', '--tail', '20', app], signal);
        const text = `${logs.stdout}\n${logs.stderr}`.trim();
        logTail = text ? clipTail(text, 500) : null;
      }
      return sessionCookieResult({ probe: result, startupTimeoutMs: docker.startupTimeoutMs, exitCode, logTail, durationMs: elapsedMs(started) });
    } finally {
      // Cleanup runs without the job signal, so an abort cannot skip it.
      for (const args of [['rm', '-f', app], ['rm', '-f', probe], ['network', 'rm', network]]) await tryRun(run, args);
      // A container still being created when `run -d` was stopped can appear after the removal
      // above: remove anything that still carries this job's label. sweepLabLeftovers at worker
      // startup catches whatever is created later still.
      await removeLabelled(run, `${JOB_LABEL_KEY}=${suffix}`);
    }
  }

  async function inputLoggingCheck(check: CheckRef, appDir: string, probeMount: string, signal: AbortSignal): Promise<CheckResultV1> {
    const started = performance.now();
    const planned = await planInputLogging(appDir, trafficWriters, signal, started);
    if ('result' in planned) return planned.result;
    const { plan } = planned;

    const suffix = randomBytes(6).toString('hex');
    const network = `bf-${suffix}-net`;
    const app = `bf-${suffix}-app`;
    const probe = `bf-${suffix}-probe`;
    const username = `synthetic-${randomBytes(4).toString('hex')}`;
    const password = randomBytes(18).toString('base64url');
    const hardening = hardeningFlags(docker);
    const labels = labelFlags(suffix);
    const fail = (summary: string, reason: string) => noVerdictResult(check, 'assertion', 'error', summary, reason, elapsedMs(started));

    try {
      await writeFile(path.join(probeMount, INPUT_PLAN_FILE), JSON.stringify({ signIn: plan.manifest.signIn, submissions: plan.submissions }), { mode: 0o644 });
      await chmod(path.join(probeMount, INPUT_PLAN_FILE), 0o644);

      const net = await cli(['network', 'create', '--internal', ...labels, network], signal);
      if (net.code !== 0) return fail('The lab could not prepare an isolated network, so the check did not run.', 'Creating the isolated lab network failed.');

      const appRun = await cli(
        [
          'run', '-d', '--pull', 'never',
          '--name', app,
          '--network', network,
          '--network-alias', 'app',
          ...labels,
          ...hardening,
          '-v', `${appDir}:/app:ro`,
          '-w', '/app',
          '-e', `PORT=${APP_PORT}`,
          '-e', `LAB_SYNTHETIC_USER=${username}`,
          '-e', `LAB_SYNTHETIC_PASSWORD=${password}`,
          '-e', 'NODE_ENV=production',
          docker.runtimeImage,
          'node', 'server.js',
        ],
        signal,
      );
      if (appRun.code !== 0) return fail('The app container could not be created, so the check did not run.', 'The container runtime refused to start the app container.');

      const probeRun = await cli(
        [
          'run', '--rm', '--pull', 'never',
          '--name', probe,
          '--network', network,
          ...labels,
          ...hardening,
          '-v', `${probeMount}:/probe:ro`,
          '-e', `LAB_SYNTHETIC_USER=${username}`,
          '-e', `LAB_SYNTHETIC_PASSWORD=${password}`,
          '-e', `LAB_PROBE_STARTUP_TIMEOUT_MS=${docker.startupTimeoutMs}`,
          '-e', `LAB_PROBE_REQUEST_TIMEOUT_MS=${PROBE_REQUEST_TIMEOUT_MS}`,
          docker.runtimeImage,
          'node', `/probe/${PROBE_FILE}`, `http://app:${APP_PORT}`, '--inputs', `/probe/${INPUT_PLAN_FILE}`,
        ],
        signal,
        docker.startupTimeoutMs + CLI_TIMEOUT_MS + (plan.submissions.length + 1) * PROBE_REQUEST_TIMEOUT_MS,
      );
      const result = probeRun.code === 0 ? parseInputProbeOutput(probeRun.stdout) : null;
      if (!result) {
        return fail('The input probe did not return a readable result, so the check did not run.', 'The probe container did not print a valid result, so the app logs were not checked.');
      }

      let exitCode: number | null = null;
      if (!result.reachable) {
        const state = await cli(['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', app], signal);
        const match = /^(\w+) (-?\d+)\s*$/.exec(state.stdout.trim());
        if (match && match[1] === 'exited') exitCode = Number(match[2]);
      } else {
        // Output written while handling the last request can arrive just after its response.
        await sleep(LOG_SETTLE_MS, signal);
      }
      const logs = await cli(['logs', app], signal);
      const cutOff = logs.stdout.length >= OUTPUT_CAP || logs.stderr.length >= OUTPUT_CAP || logs.stderr.includes('[stopped:');
      if (logs.code !== 0 && !cutOff) return fail('The app logs could not be read, so the check has no verdict.', 'Reading the app container output failed.');
      const outputComplete = logs.code === 0 && !cutOff;
      return inputLoggingResult({
        ...plan,
        probe: result,
        output: `${logs.stdout}\n${logs.stderr}`,
        outputComplete,
        password,
        startupTimeoutMs: docker.startupTimeoutMs,
        exitCode,
        durationMs: elapsedMs(started),
      });
    } finally {
      for (const args of [['rm', '-f', app], ['rm', '-f', probe], ['network', 'rm', network]]) await tryRun(run, args);
      await removeLabelled(run, `${JOB_LABEL_KEY}=${suffix}`);
    }
  }

  async function modelReview(check: CheckRef, sources: Awaited<ReturnType<typeof readSourceFiles>>, signal: AbortSignal): Promise<CheckResultV1> {
    const started = performance.now();
    if (!sourceReviewer) {
      return noVerdictResult(check, 'source_review', 'error', 'The model source review did not run.', 'No local model is configured for the lab, so this check did not run.', 0);
    }
    try {
      // A reviewer that never settles must not keep the job (and its directory) alive after an abort.
      const result = await untilAborted(Promise.resolve(sourceReviewer({ check: { ...check }, files: sources.files, omitted: sources.omitted, signal })), signal);
      const parsed = checkResultSchema.safeParse(result);
      if (
        parsed.success &&
        checkRefKey(parsed.data.check) === checkRefKey(check) &&
        parsed.data.kind === 'source_review' &&
        REVIEWER_OUTCOMES.has(parsed.data.outcome)
      ) {
        return parsed.data;
      }
      return noVerdictResult(check, 'source_review', 'error', 'The model source review did not finish.', 'The model source review returned a result the lab could not accept.', elapsedMs(started));
    } catch {
      if (signal.aborted) throw abortError(signal);
      return noVerdictResult(check, 'source_review', 'error', 'The model source review did not finish.', 'The model source review failed before it produced a result.', elapsedMs(started));
    }
  }

  return {
    runner: 'docker',
    modes: ['live'],
    supportedChecks: (): CheckRef[] => ALL_LAB_CHECKS.map((check) => ({ ...check })),

    async execute(job: JobRequestV1, ctx: ExecutionContext): Promise<CheckResultV1[]> {
      const { signal } = ctx;
      if (signal.aborted) throw abortError(signal);
      ctx.onProgress({ phase: 'preparing', checks_done: 0, checks_total: job.checks.length });

      const appChecks = new Set([checkRefKey(CHECK_SESSION_COOKIE_HTTPONLY), checkRefKey(CHECK_INPUT_NOT_LOGGED)]);
      const wantsApp = job.checks.some((check) => appChecks.has(checkRefKey(check)));
      await ensureRuntime(wantsApp, signal);

      await mkdir(workDir, { recursive: true, mode: 0o700 });
      const jobDir = await mkdtemp(path.join(workDir, 'job-'));
      try {
        const appDir = path.join(jobDir, 'src');
        await mkdir(appDir, { mode: 0o755 });
        await chmod(appDir, 0o755);
        await extractSnapshot({ snapshotDir, snapshotId: job.source.snapshot_id, destDir: appDir, signal });
        if (signal.aborted) throw abortError(signal);
        // The probe container runs as an unprivileged user that is not the worker's. It gets
        // its own world-readable copy, so the modes of the worker's checkout do not matter.
        const probeMount = path.join(jobDir, 'probe');
        if (wantsApp) {
          try {
            await mkdir(probeMount, { mode: 0o755 });
            await chmod(probeMount, 0o755);
            await copyFile(path.join(probeDir, PROBE_FILE), path.join(probeMount, PROBE_FILE));
            await chmod(path.join(probeMount, PROBE_FILE), 0o644);
          } catch (err) {
            throw new JobFailure('runtime_unavailable', 'The lab worker could not prepare its sign-in probe.', { cause: err });
          }
        }
        let sources: ReturnType<typeof readSourceFiles> | null = null;
        const readSources = () => (sources ??= readSourceFiles(appDir));

        /** An ordinary error inside one check becomes that check's error result; an abort still rejects. */
        const guarded =
          (kind: CheckKind, handler: CheckHandler): CheckHandler =>
          async (check) => {
            const started = performance.now();
            try {
              return await handler(check);
            } catch {
              if (signal.aborted) throw abortError(signal);
              return noVerdictResult(check, kind, 'error', 'The check did not finish.', 'The check failed inside the lab before it produced a result.', elapsedMs(started));
            }
          };

        const handlers = new Map<string, CheckHandler>([
          [checkRefKey(CHECK_SESSION_COOKIE_HTTPONLY), guarded('assertion', (check) => sessionCookieCheck(check, appDir, probeMount, signal))],
          [checkRefKey(CHECK_INPUT_NOT_LOGGED), guarded('assertion', (check) => inputLoggingCheck(check, appDir, probeMount, signal))],
          [checkRefKey(CHECK_COOKIE_FLAGS_SOURCE), guarded('source_review', async () => {
            const read = await readSources();
            return cookieFlagsSourceResult(read.files, { signal, omitted: read.omitted });
          })],
          [checkRefKey(CHECK_MODEL_SOURCE_REVIEW), guarded('source_review', async (check) => modelReview(check, await readSources(), signal))],
        ]);
        return await runChecksInOrder(job, ctx, handlers);
      } finally {
        await rm(jobDir, { recursive: true, force: true });
      }
    },
  };
}
