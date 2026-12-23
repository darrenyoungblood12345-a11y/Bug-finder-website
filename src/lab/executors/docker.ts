import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../checks/catalog.ts';
import type { WorkerConfig } from '../../config.ts';
import { checkRefKey, checkResultSchema } from '../contract.ts';
import type { CheckKind, CheckRef, CheckResultV1, JobRequestV1 } from '../contract.ts';
import { JobFailure } from '../ports.ts';
import type { ExecutionContext, JobExecutor, SourceReviewer } from '../ports.ts';
import { elapsedMs, noVerdictResult } from '../checks/common.ts';
import { cookieFlagsSourceResult } from '../checks/cookie-flags-source.ts';
import { probeTimeMs } from '../../../lab-probe/probe.mjs';
import type { InputProbePlan } from '../../../lab-probe/probe.mjs';
import { stepTimeMs } from '../check-time.ts';
import type { CheckTime } from '../check-time.ts';
import { inputLoggingResult, parseInputProbeOutput, planInputLogging } from '../checks/input-logging.ts';
import { parseProbeOutput, sessionCookieResult } from '../checks/session-cookie.ts';
import { detectStack } from '../checks/stack.ts';
import { extractSnapshot, readSourceFiles } from '../snapshots.ts';
import type { SourceReadLimits } from '../snapshots.ts';
import { createModelMeter } from '../model-meter.ts';
import type { ModelMeter } from '../model-meter.ts';
import { meteredWriters, trafficDeadlineMs } from '../traffic.ts';
import type { TrafficWriter } from '../traffic.ts';
import { ALL_LAB_CHECKS, DRAINED_EXIT_CODE, DRAIN_NODE_ARGS, DRAIN_SIGNAL, DRAIN_WAIT_MS, OUTPUT_WAIT_MAX_MS, abortError, readWhenQuiet, runChecksInOrder, untilAborted } from './common.ts';
import type { CheckHandler } from './common.ts';

export interface DockerRunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Set by defaultDockerRun when it stopped the CLI (time limit) or its output passed the cap. */
  cutOff?: boolean;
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
  /**
   * Owner label value for everything this executor creates, and the prefix of its scratch
   * directories. The worker passes its lock's owner key. Defaults to one derived from workDir.
   */
  owner?: string;
  /** How long to wait before trying an unconfirmed cleanup again. Default 30 s. */
  cleanupRetryMs?: number;
  /**
   * How long after a check whose container creation was cut short (abort or time limit) to
   * sweep its label once more: the daemon can finish creating the container after the first
   * cleanup. Default 5 s.
   */
  abortRecheckMs?: number;
  logger?: { info(msg: string): void; warn(msg: string): void };
}

/** A Docker executor, plus what the worker needs to recover after a crash. */
export interface DockerExecutor extends JobExecutor {
  readiness(): { ok: boolean; detail: string | null };
  /**
   * Startup recovery, before any job runs: removes this worker's leftover containers and
   * networks and, once none is confirmed left, its stale scratch directories. Whatever
   * cannot be confirmed is retried in the background, and the executor reports itself not
   * ready until then. Never throws.
   */
  recoverLeftovers(): Promise<{ docker: CleanupOutcome; scratchRemoved: number }>;
  /** Runs the pending cleanup retries now. For tests; the executor schedules them itself. */
  retryCleanup(): Promise<void>;
  /** Stops background retries. */
  close(): void;
}

const OUTPUT_CAP = 256 * 1024;
const CLI_TIMEOUT_MS = 30_000;
const CLEANUP_RETRY_MS = 30_000;
const ABORT_RECHECK_MS = 5_000;
/** What defaultDockerRun appends when it killed the CLI. */
const CLI_STOPPED = '[stopped:';
const PROBE_REQUEST_TIMEOUT_MS = 5_000;
/** Between the end of the probe and that of its container. At most a fifth of the container's time. */
const PROBE_EXIT_MS = 2_000;
/** For stopping the app and reading its output once more. */
const LAST_READS_MS = 5_000;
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
          // On overflow Node sets this code and not `killed`; with multibyte text the kept part
          // is also shorter than the cap in characters, so neither shows it otherwise.
          const cutOff = err.killed === true || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          const note = cutOff ? '\n[stopped: time limit or output limit reached]' : '';
          resolve({ code, stdout: capOutput(stdout), stderr: capOutput(stderr) + note, ...(cutOff ? { cutOff } : {}) });
        },
      );
    });
}

/** Every container and network the lab creates carries this label, so leftovers can be found. */
export const LAB_LABEL = 'bug-finder-lab=1';
const JOB_LABEL_KEY = 'bug-finder-job';
/**
 * Names the worker that created a container or network (its jobs directory, see
 * src/lab/worker-lock.ts). A worker's sweeps only ever remove its own, so a second worker
 * on the same Docker host cannot kill the first one's running review.
 */
export const OWNER_LABEL_KEY = 'bug-finder-worker';
const DOCKER_ID = /^[0-9a-f]{12,64}$/;
const OWNER_KEY = /^[0-9a-z-]{1,64}$/;

/**
 * The job network: no route out (`--internal`), and, with gateway mode `isolated`, no
 * address of the Docker host on the bridge, so the app cannot reach services listening on
 * the host either (an ordinary internal bridge has one). Mode `isolated` exists since Docker
 * Engine 28.0 (moby/moby#49262) and is refused on a network that is not internal.
 */
export const NETWORK_ISOLATION_FLAGS: readonly string[] = [
  '--driver', 'bridge',
  '--internal',
  '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated',
  '--opt', 'com.docker.network.bridge.gateway_mode_ipv6=isolated',
];
/** Oldest Docker Engine whose bridge driver knows gateway mode `isolated`. */
export const MIN_DOCKER_VERSION: readonly [number, number] = [28, 0];

/**
 * Host-side container logs are bounded explicitly instead of inheriting the daemon's
 * default (json-file without rotation, which can fill the Docker host's disk).
 * The input-logging check needs to know when output was lost. It reads at most OUTPUT_CAP
 * per stream and treats more as cut off. One rotated file of max-size holds at least
 * max-size / ~40 bytes of output even with empty lines (the `local` driver's per-line
 * overhead is a few dozen bytes), well over 2 x OUTPUT_CAP, so whenever rotation has
 * dropped anything, at least one stream reaches the cap and the check says so. Two files,
 * so a rotation always leaves the previous full file. At most 64 MB per container, removed
 * with it.
 */
export const LOG_FLAGS: readonly string[] = ['--log-driver', 'local', '--log-opt', 'max-size=32m', '--log-opt', 'max-file=2'];

function labelFlags(owner: string, suffix: string): string[] {
  return ['--label', LAB_LABEL, '--label', `${OWNER_LABEL_KEY}=${owner}`, '--label', `${JOB_LABEL_KEY}=${suffix}`];
}

/** Ids printed one per line, or null when Docker did not answer. Anything else on a line is ignored. */
function parseIds(result: DockerRunResult): string[] | null {
  if (result.code !== 0) return null;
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

/**
 * What to clean up: everything matching a label filter, optionally only where the owner
 * label passes `owner` (an empty string when the resource has no owner label).
 */
export interface CleanupScope {
  label: string;
  owner?: (value: string) => boolean;
}

type ResourceKind = 'containers' | 'networks';

async function listIds(run: DockerRun, kind: ResourceKind, scope: CleanupScope): Promise<string[] | null> {
  const filter = ['--filter', `label=${scope.label}`];
  try {
    if (!scope.owner) {
      const args = kind === 'containers' ? ['ps', '-aq', ...filter] : ['network', 'ls', '-q', ...filter];
      return parseIds(await run(args, { timeoutMs: CLI_TIMEOUT_MS }));
    }
    const format = ['--format', `{{.ID}} {{.Label "${OWNER_LABEL_KEY}"}}`];
    const args = kind === 'containers' ? ['ps', '-a', '--no-trunc', ...filter, ...format] : ['network', 'ls', '--no-trunc', ...filter, ...format];
    const result = await run(args, { timeoutMs: CLI_TIMEOUT_MS });
    if (result.code !== 0) return null;
    const ids: string[] = [];
    for (const line of result.stdout.split('\n')) {
      const [id = '', value = ''] = line.trim().split(/\s+/, 2);
      if (DOCKER_ID.test(id) && scope.owner(value)) ids.push(id);
    }
    return ids;
  } catch {
    return null;
  }
}

export interface CleanupCounts {
  containers: number;
  networks: number;
}

export interface CleanupOutcome {
  found: CleanupCounts;
  /** Only what a later listing confirmed gone. */
  removed: CleanupCounts;
  /** True only when Docker answered and nothing in scope is left. */
  confirmed: boolean;
  /** False when a listing got no answer from Docker, so nothing can be said about what is left. */
  answered: boolean;
}

/**
 * Removes containers, then networks, in `scope`, then lists again to confirm they are gone.
 * Network removal is retried once (a container that was just removed can still hold it).
 * Never throws.
 */
export async function removeInScope(run: DockerRun, scope: CleanupScope): Promise<CleanupOutcome> {
  const containers = await listIds(run, 'containers', scope);
  if (containers && containers.length > 0) await tryRun(run, ['rm', '-f', ...containers]);
  let networks = await listIds(run, 'networks', scope);
  const foundNetworks = networks ?? [];
  for (let attempt = 0; attempt < 2 && networks && networks.length > 0; attempt++) {
    if (await tryRun(run, ['network', 'rm', ...networks])) break;
    if (attempt === 0) networks = await listIds(run, 'networks', scope);
  }
  const containersLeft = await listIds(run, 'containers', scope);
  const networksLeft = await listIds(run, 'networks', scope);
  const gone = (found: string[], left: string[] | null) => (left === null ? 0 : found.filter((id) => !left.includes(id)).length);
  const answered = containers !== null && containersLeft !== null && networksLeft !== null;
  return {
    found: { containers: containers?.length ?? 0, networks: foundNetworks.length },
    removed: { containers: gone(containers ?? [], containersLeft), networks: gone(foundNetworks, networksLeft) },
    confirmed: answered && containersLeft.length === 0 && networksLeft.length === 0,
    answered,
  };
}

/**
 * The scope of a worker-wide sweep: everything this worker (`owner`) created, plus lab
 * resources with no owner label at all, which only a version from before owner labels
 * created.
 */
export function workerScope(owner: string): CleanupScope {
  return { label: LAB_LABEL, owner: (value) => value === owner || value === '' };
}

/**
 * Removes every container and network this worker ever created, and unowned ones from
 * earlier versions. Meant for worker startup, before any job runs. Never throws.
 */
export async function sweepLabLeftovers(run: DockerRun, owner: string): Promise<CleanupOutcome> {
  return removeInScope(run, workerScope(owner));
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
    ...LOG_FLAGS,
  ];
}

/** Whether `version` (e.g. "29.0.1", "28.0.0-rc.1") is at least MIN_DOCKER_VERSION. */
export function dockerVersionSupported(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > MIN_DOCKER_VERSION[0] || (major === MIN_DOCKER_VERSION[0] && minor >= MIN_DOCKER_VERSION[1]);
}

/**
 * readSourceFiles, given the job's signal so an abort stops the read. The signal parameter
 * is optional in readSourceFiles (src/lab/snapshots.ts); a version without it still fits
 * this type and ignores the extra argument.
 */
const readSourcesUntilAborted: (dir: string, limits: SourceReadLimits | undefined, signal?: AbortSignal) => ReturnType<typeof readSourceFiles> = readSourceFiles;

/** Scratch directories of the layout before owner prefixes: `job-` and mkdtemp's six characters. */
const LEGACY_SCRATCH = /^job-[0-9A-Za-z]{6}$/;

export function createDockerExecutor(options: DockerExecutorOptions): DockerExecutor {
  const { docker, snapshotDir, workDir, sourceReviewer } = options;
  const trafficWriters = options.trafficWriters ?? [];
  const probeDir = path.resolve(options.probeDir ?? DEFAULT_PROBE_DIR);
  const run = options.run ?? defaultDockerRun(docker.bin);
  const owner = options.owner ?? createHash('sha256').update(path.resolve(workDir)).digest('hex').slice(0, 16);
  if (!OWNER_KEY.test(owner)) throw new Error('docker executor option owner must be 1 to 64 lowercase letters, digits or dashes');
  const scratchPrefix = `job-${owner}-`;
  const retryMs = options.cleanupRetryMs ?? CLEANUP_RETRY_MS;
  const recheckMs = options.abortRecheckMs ?? ABORT_RECHECK_MS;
  const logger = options.logger;

  /**
   * Cleanups that could not be confirmed, by label. While any is pending the executor is
   * not ready, so the engine starts no new job, and they are retried in the background.
   * A `recheck` entry was confirmed once, but creating its container or network was cut short,
   * so it is swept again no earlier than `notBefore`.
   */
  const pending = new Map<string, { scope: CleanupScope; workerWide: boolean; answered: boolean; recheck?: { notBefore: number }; scratchOnly?: boolean }>();
  /** Directories of finished jobs that could not be removed. Retried, and not ready until gone, like `pending`. */
  const scratchLeft = new Set<string>();
  let activeJobs = 0;
  /**
   * The worker-wide recovery under way, if any. It removes everything that carries this
   * worker's name, so it never overlaps a job: it does not start while one runs, and a job
   * that arrives meanwhile waits for it before creating anything.
   */
  let recovery: Promise<{ docker: CleanupOutcome; scratchRemoved: number }> | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let retryDueAt = 0;
  let retrying: Promise<void> | null = null;
  let closed = false;

  function scheduleRetry(): void {
    if (closed || (pending.size === 0 && scratchLeft.size === 0)) return;
    const now = Date.now();
    const delays = [...pending.values()].map((entry) => (entry.recheck ? Math.max(0, entry.recheck.notBefore - now) : retryMs));
    const delay = Math.min(...delays, ...(scratchLeft.size > 0 ? [retryMs] : []));
    if (retryTimer && retryDueAt <= now + delay) return;
    if (retryTimer) clearTimeout(retryTimer);
    retryDueAt = now + delay;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void retryCleanup();
    }, delay);
    // Never keeps the process alive.
    retryTimer.unref();
  }

  function retryCleanup(): Promise<void> {
    if (retrying) return retrying;
    const pass = async () => {
      // Lets the caller store `retrying` first, even when no step below has to wait.
      await Promise.resolve();
      try {
        for (const [key, entry] of [...pending]) {
          if (entry.workerWide) {
            // It would remove a running job's containers and files.
            if (activeJobs > 0) continue;
            const { docker: outcome, scratchRemoved } = await recoverWorker();
            if (!pending.has(key)) {
              logger?.info(`cleanup confirmed on retry: removed ${outcome.removed.containers} container(s), ${outcome.removed.networks} network(s) and ${scratchRemoved} scratch director${scratchRemoved === 1 ? 'y' : 'ies'}`);
            }
            continue;
          }
          // Too early: what was being created may not exist yet.
          if (entry.recheck && Date.now() < entry.recheck.notBefore) continue;
          const outcome = await removeInScope(run, entry.scope);
          if (!outcome.confirmed) {
            // From now on an ordinary unconfirmed cleanup, retried at the usual pace.
            delete entry.recheck;
            entry.answered = outcome.answered;
            continue;
          }
          pending.delete(key);
          logger?.info(`cleanup confirmed on retry: removed ${outcome.removed.containers} container(s) and ${outcome.removed.networks} network(s)`);
        }
        for (const dir of [...scratchLeft]) {
          if (await removeScratch(dir)) scratchLeft.delete(dir);
        }
      } finally {
        retrying = null;
        scheduleRetry();
      }
    };
    retrying = pass();
    return retrying;
  }

  function track(scope: CleanupScope, workerWide: boolean, outcome: CleanupOutcome): void {
    if (outcome.confirmed) return;
    pending.set(scope.label, { scope, workerWide, answered: outcome.answered });
    logger?.warn(
      outcome.answered
        ? 'lab cleanup could not remove every container or network; the worker takes no new job until a retry confirms they are gone'
        : 'the container runtime did not answer during lab cleanup; the worker takes no new job until a retry confirms nothing is left',
    );
    scheduleRetry();
  }

  /** Never throws. Returns whether the directory is gone. */
  async function removeScratch(dir: string): Promise<boolean> {
    try {
      await rm(dir, { recursive: true, force: true });
      return true;
    } catch {
      logger?.warn('could not remove a scratch directory; the worker takes no new job until a retry removes it');
      return false;
    }
  }

  /**
   * Removes this worker's scratch directories (and pre-owner-prefix ones). Only as part of
   * recoverWorker, which keeps jobs out. `done` is false when any may be left. Never throws.
   */
  async function removeStaleScratch(): Promise<{ removed: number; done: boolean }> {
    let names: string[];
    try {
      names = await readdir(workDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { removed: 0, done: true };
      logger?.warn('could not list the scratch directories; the worker takes no new job until a retry can');
      return { removed: 0, done: false };
    }
    let removed = 0;
    let done = true;
    for (const name of names) {
      if (!name.startsWith(scratchPrefix) && !LEGACY_SCRATCH.test(name)) continue;
      if (await removeScratch(path.join(workDir, name))) removed++;
      else done = false;
    }
    return { removed, done };
  }

  /**
   * Removes everything an earlier run of this worker left: containers and networks, then,
   * once none is confirmed left (one could still have a directory mounted), scratch
   * directories. Pending, so not ready, from the start until both are done. Call only while
   * no job runs. Never throws.
   */
  function recoverWorker(): Promise<{ docker: CleanupOutcome; scratchRemoved: number }> {
    if (recovery) return recovery;
    const scope = workerScope(owner);
    if (!pending.has(scope.label)) pending.set(scope.label, { scope, workerWide: true, answered: true });
    const sweep = async () => {
      try {
        const outcome = await removeInScope(run, scope);
        if (!outcome.confirmed) {
          track(scope, true, outcome);
          return { docker: outcome, scratchRemoved: 0 };
        }
        const scratch = await removeStaleScratch();
        if (scratch.done) {
          pending.delete(scope.label);
        } else {
          pending.set(scope.label, { scope, workerWide: true, answered: true, scratchOnly: true });
          scheduleRetry();
        }
        return { docker: outcome, scratchRemoved: scratch.removed };
      } finally {
        recovery = null;
      }
    };
    recovery = sweep();
    return recovery;
  }

  /**
   * Per-job cleanup: the named resources, then anything else carrying the job label. Never
   * throws. `cutShort`: creating a container or the network was stopped by an abort or a time limit.
   */
  async function cleanupJob(suffix: string, app: string, probe: string, network: string, cutShort: boolean): Promise<void> {
    // Runs without the job signal, so an abort cannot skip it.
    for (const args of [['rm', '-f', app], ['rm', '-f', probe], ['network', 'rm', network]]) await tryRun(run, args);
    // What was still being created when its command was stopped can appear after the removal
    // above: remove anything that still carries this job's label, and confirm nothing does.
    const scope = { label: `${JOB_LABEL_KEY}=${suffix}` };
    const outcome = await removeInScope(run, scope);
    if (!outcome.confirmed || !cutShort) return track(scope, false, outcome);
    // The daemon can still be creating it, and it can appear after that listing too: sweep
    // the label once more a little later, and count the cleanup unconfirmed until then. The
    // label belongs to this finished check alone, so no running job is touched.
    pending.set(scope.label, { scope, workerWide: false, answered: true, recheck: { notBefore: Date.now() + recheckMs } });
    scheduleRetry();
  }

  async function cli(args: string[], signal?: AbortSignal, timeoutMs = CLI_TIMEOUT_MS): Promise<DockerRunResult> {
    // At least 1: no limit at all is what 0 would mean.
    const limit = Math.max(1, Math.floor(timeoutMs));
    return run(args, signal ? { timeoutMs: limit, signal } : { timeoutMs: limit });
  }

  /**
   * How long the probe container may run, and the settings that make the probe in it finish
   * before that. Normally that is time to start the container and then every request the probe
   * can make, controls included. When the check has less, with `laterMs` for what it does after
   * the probe, the probe makes do with that and says what it could not ask.
   */
  function probeLimits(inputs: InputProbePlan | null, laterMs: number, time: CheckTime): { timeoutMs: number; env: string[] } {
    const limits = { startupTimeoutMs: docker.startupTimeoutMs, requestTimeoutMs: PROBE_REQUEST_TIMEOUT_MS };
    const timeoutMs = stepTimeMs(CLI_TIMEOUT_MS + probeTimeMs({ ...limits, inputs }), time.leftMs(), laterMs);
    // A point in time, so that starting the container counts too: it reads the same host clock.
    const endsAt = Math.floor(Date.now() + timeoutMs - Math.min(PROBE_EXIT_MS, timeoutMs / 5));
    return {
      timeoutMs,
      env: [
        '-e', `LAB_PROBE_STARTUP_TIMEOUT_MS=${limits.startupTimeoutMs}`,
        '-e', `LAB_PROBE_REQUEST_TIMEOUT_MS=${limits.requestTimeoutMs}`,
        '-e', `LAB_PROBE_ENDS_AT=${endsAt}`,
      ],
    };
  }

  /**
   * Checks that the container runtime answers and, when the job has app checks, that it can
   * run them. Resolves to null when app checks can run, or to the reason they cannot: an
   * engine too old to isolate the job network costs only the checks that need a container,
   * not the job's source reviews. A runtime that does not answer at all fails the job.
   */
  async function ensureRuntime(needImage: boolean, signal: AbortSignal): Promise<string | null> {
    let version: DockerRunResult;
    try {
      version = await cli(['version', '--format', '{{.Server.Version}}'], signal);
    } catch (err) {
      if (signal.aborted) throw abortError(signal);
      throw new JobFailure('runtime_unavailable', 'The container runtime could not be reached.', { cause: err });
    }
    if (version.code !== 0) throw new JobFailure('runtime_unavailable', 'The container runtime is not available on the lab worker.');
    if (!needImage) return null;
    if (!dockerVersionSupported(version.stdout)) {
      logger?.warn(`the lab's Docker Engine is older than ${MIN_DOCKER_VERSION.join('.')}: checks that start the app get no verdict until it is upgraded`);
      return `The lab's Docker Engine is too old to keep the app under test away from the Docker host (it needs Docker Engine ${MIN_DOCKER_VERSION.join('.')} or later), so the app was not started. The operator must upgrade Docker.`;
    }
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
    return null;
  }

  async function sessionCookieCheck(check: CheckRef, appDir: string, probeMount: string, time: CheckTime): Promise<CheckResultV1> {
    const { signal } = time;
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
    const labels = labelFlags(owner, suffix);
    const fail = (summary: string, reason: string) => noVerdictResult(check, 'assertion', 'error', summary, reason, elapsedMs(started));
    // Whether creating something was cut short, so it may appear after cleanup.
    let cutShort = false;
    const create = async (args: string[], timeoutMs?: number): Promise<DockerRunResult> => {
      cutShort = true;
      const result = await cli(args, signal, timeoutMs);
      cutShort = result.stderr.includes(CLI_STOPPED);
      return result;
    };

    try {
      const net = await create(['network', 'create', ...NETWORK_ISOLATION_FLAGS, ...labels, network]);
      if (net.code !== 0) return fail('The lab could not prepare an isolated network, so the check did not run.', 'Creating the isolated lab network failed.');

      const appRun = await create(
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
      );
      if (appRun.code !== 0) return fail('The app container could not be created, so the check did not run.', 'The container runtime refused to start the app container.');

      const limits = probeLimits(null, LAST_READS_MS, time);
      const probeRun = await create(
        [
          'run', '--rm', '--pull', 'never',
          '--name', probe,
          '--network', network,
          ...labels,
          ...hardening,
          '-v', `${probeMount}:/probe:ro`,
          '-e', `LAB_SYNTHETIC_USER=${username}`,
          '-e', `LAB_SYNTHETIC_PASSWORD=${password}`,
          ...limits.env,
          docker.runtimeImage,
          'node', `/probe/${PROBE_FILE}`, `http://app:${APP_PORT}`,
        ],
        limits.timeoutMs,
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
        // Far more than is shown: the check redacts first and clips after, and a secret such as a
        // private key is recognized by its first line. A read that was cut off lacks the last lines.
        const logs = await cli(['logs', '--tail', '500', app], signal);
        logTail = logs.cutOff ? null : `${logs.stdout}\n${logs.stderr}`.trim() || null;
      }
      return sessionCookieResult({ probe: result, startupTimeoutMs: docker.startupTimeoutMs, exitCode, logTail, durationMs: elapsedMs(started) });
    } finally {
      await cleanupJob(suffix, app, probe, network, cutShort || signal.aborted);
    }
  }

  /**
   * Asks the app to finish and waits for it. True only when it ended with nothing left to run
   * (see DRAIN_SIGNAL). Otherwise it is stopped, so the read that follows sees all it printed.
   * Docker reports a container as ended only after its output has reached the log.
   */
  async function drainApp(app: string, time: CheckTime): Promise<boolean> {
    const { signal } = time;
    const asked = await cli(['kill', '--signal', DRAIN_SIGNAL, app], signal);
    if (asked.code === 0) {
      const ended = await cli(['wait', app], signal, stepTimeMs(DRAIN_WAIT_MS, time.leftMs(), LAST_READS_MS));
      if (ended.code === 0) return ended.stdout.trim() === String(DRAINED_EXIT_CODE);
    }
    await cli(['kill', app], signal);
    return false;
  }

  async function inputLoggingCheck(check: CheckRef, writers: readonly TrafficWriter[], appDir: string, probeMount: string, time: CheckTime, writingMs: number): Promise<CheckResultV1> {
    const { signal } = time;
    const started = performance.now();
    const planned = await planInputLogging(appDir, writers, signal, started, writingMs);
    if ('result' in planned) return planned.result;
    const { plan } = planned;

    const suffix = randomBytes(6).toString('hex');
    const network = `bf-${suffix}-net`;
    const app = `bf-${suffix}-app`;
    const probe = `bf-${suffix}-probe`;
    const username = `synthetic-${randomBytes(4).toString('hex')}`;
    const password = randomBytes(18).toString('base64url');
    const hardening = hardeningFlags(docker);
    const labels = labelFlags(owner, suffix);
    const fail = (summary: string, reason: string) => noVerdictResult(check, 'assertion', 'error', summary, reason, elapsedMs(started));
    // Whether creating something was cut short, so it may appear after cleanup.
    let cutShort = false;
    const create = async (args: string[], timeoutMs?: number): Promise<DockerRunResult> => {
      cutShort = true;
      const result = await cli(args, signal, timeoutMs);
      cutShort = result.stderr.includes(CLI_STOPPED);
      return result;
    };

    try {
      const inputs = { signIn: plan.manifest.signIn, submissions: plan.submissions };
      await writeFile(path.join(probeMount, INPUT_PLAN_FILE), JSON.stringify(inputs), { mode: 0o644 });
      await chmod(path.join(probeMount, INPUT_PLAN_FILE), 0o644);

      const net = await create(['network', 'create', ...NETWORK_ISOLATION_FLAGS, ...labels, network]);
      if (net.code !== 0) return fail('The lab could not prepare an isolated network, so the check did not run.', 'Creating the isolated lab network failed.');

      const appRun = await create(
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
          'node', ...DRAIN_NODE_ARGS, 'server.js',
        ],
      );
      if (appRun.code !== 0) return fail('The app container could not be created, so the check did not run.', 'The container runtime refused to start the app container.');

      const limits = probeLimits(inputs, OUTPUT_WAIT_MAX_MS + DRAIN_WAIT_MS + LAST_READS_MS, time);
      const probeRun = await create(
        [
          'run', '--rm', '--pull', 'never',
          '--name', probe,
          '--network', network,
          ...labels,
          ...hardening,
          '-v', `${probeMount}:/probe:ro`,
          '-e', `LAB_SYNTHETIC_USER=${username}`,
          '-e', `LAB_SYNTHETIC_PASSWORD=${password}`,
          ...limits.env,
          docker.runtimeImage,
          'node', `/probe/${PROBE_FILE}`, `http://app:${APP_PORT}`, '--inputs', `/probe/${INPUT_PLAN_FILE}`,
        ],
        limits.timeoutMs,
      );
      // Null: nothing is known of what the app was asked or answered. What it printed is read all the same.
      const result = probeRun.code === 0 ? parseInputProbeOutput(probeRun.stdout) : null;

      // By the flag and by bytes, never by text: the app's own output could imitate the note
      // the runner appends, and the cap counts bytes, not characters.
      const isCutOff = (read: DockerRunResult) =>
        read.cutOff === true || Buffer.byteLength(read.stdout) >= OUTPUT_CAP || Buffer.byteLength(read.stderr) >= OUTPUT_CAP;
      const readLogs = () => cli(['logs', app], signal);
      let exitCode: number | null = null;
      /** The last read that worked out, kept when time runs out during a later step. */
      const kept: { logs: DockerRunResult | null } = { logs: null };
      let drained = false;
      if (result && !result.reachable) {
        const state = await cli(['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', app], signal);
        const match = /^(\w+) (-?\d+)\s*$/.exec(state.stdout.trim());
        if (match && match[1] === 'exited') exitCode = Number(match[2]);
        kept.logs = await readLogs();
      } else {
        try {
          // Output written while handling the last requests can arrive after their responses: the
          // app gets until its output stops growing, then is asked to finish, and is read again.
          const quiet = await readWhenQuiet(
            async () => {
              const read = await readLogs();
              if (kept.logs === null || read.code === 0 || isCutOff(read)) kept.logs = read;
              return read;
            },
            (read) => Buffer.byteLength(read.stdout) + Buffer.byteLength(read.stderr),
            signal,
            { maxMs: stepTimeMs(OUTPUT_WAIT_MAX_MS, time.leftMs(), DRAIN_WAIT_MS + LAST_READS_MS), stop: (read) => read.code !== 0 || isCutOff(read) },
          );
          if (quiet.code === 0 && !isCutOff(quiet)) {
            const ended = await drainApp(app, time);
            const last = await readLogs();
            // A failed last read leaves the earlier one, which is then not known to be complete.
            if (last.code === 0 || isCutOff(last)) {
              kept.logs = last;
              drained = ended;
            }
          }
        } catch (err) {
          // Out of time: what was read counts, but not as all of it.
          if (!time.isUp() || kept.logs === null) throw err;
        }
      }
      const { logs } = kept;
      if (logs === null) throw abortError(signal);
      const cutOff = isCutOff(logs);
      if (logs.code !== 0 && !cutOff) return fail('The app logs could not be read, so the check has no verdict.', 'Reading the app container output failed.');
      const outputComplete = drained && logs.code === 0 && !cutOff;
      const output = `${logs.stdout}\n${logs.stderr}`;
      // Only when the password is in the output: what the app printed before the probe sent it.
      // The probe and the Docker daemon read the same host clock.
      // Without a sign-in that is all of it, and without a report of the probe it is not known.
      let startupOutput: string | null = result && result.signInSentAt === undefined ? output : null;
      if (result?.signInSentAt !== undefined && output.toLowerCase().includes(password.toLowerCase())) {
        try {
          const early = await cli(['logs', '--until', new Date(result.signInSentAt).toISOString(), app], signal);
          if (early.code === 0) startupOutput = `${early.stdout}\n${early.stderr}`;
        } catch (err) {
          // Out of time: the password was printed all the same, only not known when.
          if (!time.isUp()) throw err;
        }
      }
      return inputLoggingResult({
        ...plan,
        probe: result,
        output,
        outputComplete,
        startupOutput,
        password,
        startupTimeoutMs: docker.startupTimeoutMs,
        exitCode,
        durationMs: elapsedMs(started),
      });
    } finally {
      await cleanupJob(suffix, app, probe, network, cutShort || signal.aborted);
    }
  }

  async function modelReview(check: CheckRef, sources: Awaited<ReturnType<typeof readSourceFiles>>, meter: ModelMeter, signal: AbortSignal): Promise<CheckResultV1> {
    const started = performance.now();
    if (!sourceReviewer) {
      return noVerdictResult(check, 'source_review', 'error', 'The model source review did not run.', 'No local model is configured for the lab, so this check did not run.', 0);
    }
    try {
      // A reviewer that never settles must not keep the job (and its directory) alive after an abort.
      const result = await untilAborted(Promise.resolve(sourceReviewer({ check: { ...check }, files: sources.files, omitted: sources.omitted, signal, meter })), signal);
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

  const executor: DockerExecutor = {
    runner: 'docker',
    modes: ['live'],
    supportedChecks: (): CheckRef[] => ALL_LAB_CHECKS.map((check) => ({ ...check })),

    readiness() {
      if (pending.size === 0 && scratchLeft.size === 0) return { ok: true, detail: null };
      const entries = [...pending.values()];
      if (entries.every((entry) => entry.scratchOnly)) {
        return { ok: false, detail: 'Files of an earlier job could not be removed from the lab\'s scratch directory. Cleanup is being retried.' };
      }
      const silent = entries.some((entry) => !entry.answered);
      const rechecking = entries.every((entry) => entry.recheck);
      return {
        ok: false,
        detail: silent
          ? 'The container runtime did not answer during cleanup, so lab containers may still be running. Cleanup is being retried.'
          : rechecking
            ? 'The lab is making sure a stopped check left nothing running. It takes new work again in a few seconds.'
            : 'Lab containers or networks could not be confirmed removed. Cleanup is being retried.',
      };
    },

    async recoverLeftovers() {
      if (activeJobs === 0) return recoverWorker();
      // Too late to sweep around a running job: retried once it has finished.
      const none = { containers: 0, networks: 0 };
      const outcome: CleanupOutcome = { found: none, removed: none, confirmed: false, answered: true };
      track(workerScope(owner), true, outcome);
      return { docker: outcome, scratchRemoved: 0 };
    },

    retryCleanup,

    close() {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
    },

    async execute(job: JobRequestV1, ctx: ExecutionContext): Promise<CheckResultV1[]> {
      const { signal } = ctx;
      if (signal.aborted) throw abortError(signal);
      ctx.onProgress({ phase: 'preparing', checks_done: 0, checks_total: job.checks.length });
      const jobMs = ctx.timeLeftMs?.() ?? Number.POSITIVE_INFINITY;
      const meter = createModelMeter((usage) => ctx.onModelUsage?.(usage));
      const writers = meteredWriters(trafficWriters, meter);

      const appChecks = new Set([checkRefKey(CHECK_SESSION_COOKIE_HTTPONLY), checkRefKey(CHECK_INPUT_NOT_LOGGED)]);
      const needsApp = job.checks.some((check) => appChecks.has(checkRefKey(check)));
      // On an engine too old to isolate the app, the app checks get no verdict and the rest still run.
      const appBlocked = await ensureRuntime(needsApp, signal);
      const wantsApp = needsApp && appBlocked === null;

      await mkdir(workDir, { recursive: true, mode: 0o700 });
      const jobDir = await mkdtemp(path.join(workDir, scratchPrefix));
      try {
        const appDir = path.join(jobDir, 'src');
        await mkdir(appDir, { mode: 0o755 });
        await chmod(appDir, 0o755);
        const extracted = await extractSnapshot({ snapshotDir, snapshotId: job.source.snapshot_id, destDir: appDir, signal });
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
        const readSources = () =>
          (sources ??= readSourcesUntilAborted(appDir, undefined, signal).then((read) => ({ ...read, omitted: [...read.omitted, ...extracted.omitted] })));

        /** An ordinary error inside one check becomes that check's error result; an abort, or the end of its time, still rejects. */
        const guarded =
          (kind: CheckKind, handler: CheckHandler): CheckHandler =>
          async (check, time) => {
            const started = performance.now();
            try {
              return await handler(check, time);
            } catch {
              if (time.signal.aborted) throw abortError(time.signal);
              return noVerdictResult(check, kind, 'error', 'The check did not finish.', 'The check failed inside the lab before it produced a result.', elapsedMs(started));
            }
          };

        /** A check that needs a container, run only when the runtime can isolate it. */
        const appCheck =
          (handler: CheckHandler): CheckHandler =>
          async (check, time) =>
            appBlocked === null
              ? handler(check, time)
              : noVerdictResult(check, 'assertion', 'error', 'The lab could not start the app, so the check did not run.', appBlocked, 0);

        const handlers = new Map<string, CheckHandler>([
          [checkRefKey(CHECK_SESSION_COOKIE_HTTPONLY), appCheck(guarded('assertion', (check, time) => sessionCookieCheck(check, appDir, probeMount, time)))],
          [checkRefKey(CHECK_INPUT_NOT_LOGGED), appCheck(guarded('assertion', (check, time) => inputLoggingCheck(check, writers, appDir, probeMount, time, trafficDeadlineMs(jobMs, time.leftMs()))))],
          [checkRefKey(CHECK_COOKIE_FLAGS_SOURCE), guarded('source_review', async (_check, time) => {
            const read = await untilAborted(readSources(), time.signal);
            // The job's signal: at the end of this check's own time, what it found by then counts.
            return cookieFlagsSourceResult(read.files, { signal, leftMs: time.leftMs, omitted: read.omitted });
          })],
          [checkRefKey(CHECK_MODEL_SOURCE_REVIEW), guarded('source_review', async (check, time) => modelReview(check, await untilAborted(readSources(), time.signal), meter, time.signal))],
        ]);
        return await runChecksInOrder(job, ctx, handlers);
      } finally {
        // Must not cost the job its results; what is left is retried and holds back the next job.
        if (!(await removeScratch(jobDir))) {
          scratchLeft.add(jobDir);
          scheduleRetry();
        }
      }
    },
  };

  // Counts running jobs, so background cleanup never sweeps or deletes what a job is using.
  const executeJob = executor.execute;
  executor.execute = async (job, ctx) => {
    // Counted before the wait, so no further recovery starts in between.
    activeJobs++;
    try {
      if (recovery) await untilAborted(recovery, ctx.signal);
      return await executeJob(job, ctx);
    } finally {
      activeJobs--;
    }
  };
  return executor;
}
