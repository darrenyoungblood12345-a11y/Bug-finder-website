import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CHECK_COMMITTED_SECRETS, CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../checks/catalog.ts';
import type { WorkerConfig } from '../../config.ts';
import { checkRefKey, checkResultSchema } from '../contract.ts';
import type { CheckKind, CheckRef, CheckResultV1, JobRequestV1 } from '../contract.ts';
import { JobFailure } from '../ports.ts';
import type { ExecutionContext, JobExecutor, SourceReviewer } from '../ports.ts';
import { elapsedMs, noVerdictResult } from '../checks/common.ts';
import { committedSecretsResult } from '../checks/committed-secrets.ts';
import { cookieFlagsSourceResult } from '../checks/cookie-flags-source.ts';
import { probeTimeMs } from '../../../lab-probe/probe.mjs';
import type { InputProbePlan } from '../../../lab-probe/probe.mjs';
import { stepTimeMs } from '../check-time.ts';
import type { CheckTime } from '../check-time.ts';
import { inputLoggingResult, parseInputProbeOutput, planInputLogging } from '../checks/input-logging.ts';
import { parseProbeOutput, sessionCookieResult } from '../checks/session-cookie.ts';
import { prepareApp } from '../dependencies.ts';
import type { FetchPackage, PreparedApp } from '../dependencies.ts';
import { extractSnapshot, readSourceFiles } from '../snapshots.ts';
import type { SourceReadLimits } from '../snapshots.ts';
import { createModelMeter } from '../model-meter.ts';
import type { ModelMeter } from '../model-meter.ts';
import { meteredWriters, trafficDeadlineMs } from '../traffic.ts';
import type { TrafficWriter } from '../traffic.ts';
import { ALL_LAB_CHECKS, CONTAINER_DRAIN_NODE_ARGS, DRAINED_EXIT_CODE, DRAIN_SIGNAL, DRAIN_WAIT_MS, OUTPUT_WAIT_MAX_MS, abortError, modelStates, readWhenQuiet, runChecksInOrder, untilAborted, waitAtMost } from './common.ts';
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
  /** Where the packages of an app come from. None, and apps with dependencies are not started. */
  fetchPackage?: FetchPackage | null;
  run?: DockerRun;
  /**
   * Owner label value for everything this executor creates, and the prefix of its scratch
   * directories. The worker passes its lock's owner key. Defaults to one derived from workDir.
   */
  owner?: string;
  /**
   * Whether this process still is that owner: the worker's lock on its jobs directory. Asked
   * again before every command of a sweep of all that carries the owner's name, which stops when
   * it is not: another worker with the same name may have work in progress. Default: always.
   */
  held?: () => boolean;
  /** How long to wait before trying an unconfirmed cleanup again. Default 30 s. */
  cleanupRetryMs?: number;
  /**
   * How long after a command that creates something ended without an answer from Docker to sweep
   * the check's label once more: the daemon can finish creating it after the first cleanup.
   * Default 5 s.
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
  /**
   * Looks for what appeared after its cleanup, and for unlabelled leftovers that are old enough
   * by now. For tests; after recoverLeftovers the executor does it every few minutes.
   */
  lookForStrays(): Promise<void>;
  /** Stops background retries. */
  close(): void;
}

const OUTPUT_CAP = 256 * 1024;
const CLI_TIMEOUT_MS = 30_000;
const CLEANUP_RETRY_MS = 30_000;
const ABORT_RECHECK_MS = 5_000;
const LOOK_FOR_STRAYS_MS = 5 * 60_000;
/** Older than any job can be: the longest LAB_JOB_TIMEOUT_MS is one hour. */
const OLDER_THAN_ANY_JOB_MS = 2 * 60 * 60_000;
/** The most an app check waits for the cleanup of an earlier check of its job, and how often it looks. */
const EARLIER_CLEANUP_MS = 15_000;
const EARLIER_LOOK_MS = 2_000;
/** What an app check needs for itself after that wait. With less, it waits for at most half of its time. */
const APP_CHECK_MS = 60_000;
/** What defaultDockerRun appends when it killed the CLI. */
const CLI_STOPPED = '[stopped:';
const PROBE_REQUEST_TIMEOUT_MS = 5_000;
/** Between the end of the probe and that of its container. At most a fifth of the container's time. */
const PROBE_EXIT_MS = 2_000;
/** For stopping the app and reading its output once more. */
const LAST_READS_MS = 5_000;
/** The most a job waits for an install to stop. Files it still leaves behind are removed by a retry. */
const PREPARE_STOP_MS = 2_000;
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
        // SIGKILL: `docker run` passes other signals on to the container and goes on waiting for it.
        { timeout: opts.timeoutMs, signal: opts.signal, killSignal: 'SIGKILL', maxBuffer: OUTPUT_CAP, encoding: 'utf8', windowsHide: true, shell: false },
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

/**
 * Whether a command that creates a container or a network ended with Docker's own answer. Without
 * it (the command was stopped, the connection was lost) the daemon may still be creating it.
 */
function dockerAnswered(args: readonly string[], result: DockerRunResult): boolean {
  if (result.cutOff || result.stderr.includes(CLI_STOPPED)) return false;
  // `docker run` in the foreground ends with 125 when the container did not start, else with its exit code.
  if (result.code === 0 || (args.includes('--rm') && result.code !== 125)) return true;
  return result.stderr.includes('Error response from daemon');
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
/** What the job label of a check holds. */
const CHECK_SUFFIX = /^[0-9a-f]{12}$/;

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

/** The scope of a worker-wide sweep: everything this worker (`owner`) created. */
export function workerScope(owner: string): CleanupScope {
  return { label: LAB_LABEL, owner: (value) => value === owner };
}

/** Which of `ids` Docker created longer ago than any job can run. Those of unknown age are not among them. */
async function olderThanAnyJob(run: DockerRun, kind: ResourceKind, ids: string[]): Promise<string[]> {
  const inspect = kind === 'containers' ? ['container', 'inspect'] : ['network', 'inspect'];
  try {
    // One that is gone by now makes the command fail, and it still prints the others.
    const { stdout } = await run([...inspect, '--format', '{{.Id}} {{json .Created}}', ...ids], { timeoutMs: CLI_TIMEOUT_MS });
    const old = new Set<string>();
    for (const line of stdout.split('\n')) {
      const [, id, created] = /^([0-9a-f]+) "([^"]+)"$/.exec(line.trim()) ?? [];
      const at = created ? Date.parse(created) : Number.NaN;
      if (id && at > 0 && Date.now() - at > OLDER_THAN_ANY_JOB_MS) old.add(id);
    }
    return ids.filter((id) => old.has(id));
  } catch {
    return [];
  }
}

/**
 * Removes lab containers and networks without an owner label. Only versions from before that
 * label created such, and one of them may be running a review on this Docker right now, so only
 * what is older than any job is taken. The rest is left for a later look. Never throws.
 */
export async function removeOldUnowned(run: DockerRun): Promise<Pick<CleanupOutcome, 'found' | 'removed'>> {
  const scope: CleanupScope = { label: LAB_LABEL, owner: (value) => value === '' };
  const counts = { found: { containers: 0, networks: 0 }, removed: { containers: 0, networks: 0 } };
  for (const kind of ['containers', 'networks'] as const) {
    const ids = await listIds(run, kind, scope);
    const old = ids && ids.length > 0 ? await olderThanAnyJob(run, kind, ids) : [];
    if (old.length === 0) continue;
    await tryRun(run, kind === 'containers' ? ['rm', '-f', ...old] : ['network', 'rm', ...old]);
    const left = await listIds(run, kind, scope);
    counts.found[kind] = old.length;
    counts.removed[kind] = left === null ? 0 : old.filter((id) => !left.includes(id)).length;
  }
  return counts;
}

/**
 * Removes every container and network this worker ever created, and old unowned ones from
 * earlier versions. Whether it is confirmed says nothing of those: what is not this worker's
 * must not keep it from working. Meant for worker startup, before any job runs. Never throws.
 */
export async function sweepLabLeftovers(run: DockerRun, owner: string): Promise<CleanupOutcome> {
  const own = await removeInScope(run, workerScope(owner));
  if (!own.answered) return own;
  const unowned = await removeOldUnowned(run);
  const sum = (a: CleanupCounts, b: CleanupCounts) => ({ containers: a.containers + b.containers, networks: a.networks + b.networks });
  return { ...own, found: sum(own.found, unowned.found), removed: sum(own.removed, unowned.removed) };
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

/**
 * A read-only mount of a directory of the job. Not `-v`: when Docker creates the container only
 * after the job is over and its directory gone, `-v` makes the directory again, as root, and a worker
 * under its own account can never remove it. With `--mount` Docker refuses to create the container.
 */
function bindMount(source: string, target: string): string[] {
  // The value is a line of CSV, so a path with a comma or a quote in it needs quotes.
  return ['--mount', `type=bind,"source=${source.replaceAll('"', '""')}",target=${target},readonly`];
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

/** Gets the app of the job ready to be started. Rejects when the time of the check that asks is up. */
type PrepareForCheck = (time: CheckTime) => Promise<PreparedApp>;

/** Something in Docker that is not confirmed gone, found by a label. */
interface Leftover {
  scope: CleanupScope;
  /** Runs the commands of its cleanup. */
  run: DockerRun;
  /** Everything this worker created, so never looked at while a job runs. Otherwise what one check created. */
  workerWide: boolean;
  /** Whether Docker answered the last look. */
  answered: boolean;
  /** How many commands that create something of it are not over. */
  creating: number;
  /** A listing before this (by performance.now()) does not show that nothing is left. */
  notBefore: number;
  /** When it is looked at next (by performance.now()). */
  nextLook: number;
  /** The look under way. */
  looking?: Promise<CleanupOutcome> | undefined;
  /** The last look found nothing left, but something could still appear. */
  settling?: boolean;
  /** Only scratch directories are left. */
  scratchOnly?: boolean;
}

/** The containers and the network of one check. */
interface CheckResources {
  network: string;
  app: string;
  probe: string;
  labels: string[];
  /** Runs a command that creates one of them. Rejects when `signal` aborts, also if the command goes on. */
  create(args: string[], signal: AbortSignal, timeoutMs?: number): Promise<DockerRunResult>;
  /** Removes all of it, and waits for that at most `ms`. What is not confirmed gone by then stays in `pending`. */
  remove(ms: number): Promise<void>;
}

export function createDockerExecutor(options: DockerExecutorOptions): DockerExecutor {
  const { docker, snapshotDir, workDir, sourceReviewer } = options;
  const trafficWriters = options.trafficWriters ?? [];
  const fetchPackage = options.fetchPackage ?? null;
  const probeDir = path.resolve(options.probeDir ?? DEFAULT_PROBE_DIR);
  const run = options.run ?? defaultDockerRun(docker.bin);
  const owner = options.owner ?? createHash('sha256').update(path.resolve(workDir)).digest('hex').slice(0, 16);
  if (!OWNER_KEY.test(owner)) throw new Error('docker executor option owner must be 1 to 64 lowercase letters, digits or dashes');
  const scratchPrefix = `job-${owner}-`;
  const retryMs = options.cleanupRetryMs ?? CLEANUP_RETRY_MS;
  const recheckMs = options.abortRecheckMs ?? ABORT_RECHECK_MS;
  const logger = options.logger;
  const held = options.held ?? (() => true);
  /** For sweeps of all that carries the owner's name. Refuses every command once this worker is not the owner any more. */
  const ownerRun: DockerRun = async (args, opts) => {
    if (!held()) throw new Error('this worker lost its lock');
    return run(args, opts);
  };

  /**
   * What is not confirmed gone, by label. While there is any the executor is not ready, so the
   * engine starts no new job, and a running job starts no other app. It is looked at again in
   * the background until nothing of it can be left.
   */
  const pending = new Map<string, Leftover>();
  /** Ends the commands that create something when the executor is closed. A check that ends does not. */
  const closing = new AbortController();
  /** Directories of finished jobs that could not be removed. Retried, and not ready until gone, like `pending`. */
  const scratchLeft = new Set<string>();
  /** The job labels of the checks that run, or are being cleaned up, now. */
  const inUse = new Set<string>();
  let strayTimer: NodeJS.Timeout | null = null;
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
    const now = performance.now();
    // One that is being looked at is scheduled again when that is done.
    const due = [...pending.values()].filter((entry) => !entry.looking).map((entry) => entry.nextLook);
    if (scratchLeft.size > 0) due.push(now + retryMs);
    if (due.length === 0) return;
    const dueAt = Math.max(now, Math.min(...due));
    if (retryTimer && retryDueAt <= dueAt) return;
    if (retryTimer) clearTimeout(retryTimer);
    retryDueAt = dueAt;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void retryCleanup();
    }, dueAt - now);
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
            if (activeJobs > 0) {
              entry.nextLook = performance.now() + retryMs;
              continue;
            }
            const { docker: outcome, scratchRemoved } = await recoverWorker();
            if (!pending.has(key)) {
              logger?.info(`cleanup confirmed on retry: removed ${outcome.removed.containers} container(s), ${outcome.removed.networks} network(s) and ${scratchRemoved} scratch director${scratchRemoved === 1 ? 'y' : 'ies'}`);
            }
            continue;
          }
          // Too early: what was being created may not exist yet.
          if (performance.now() < entry.notBefore) continue;
          const outcome = await look(entry);
          if (!pending.has(key)) logger?.info(`cleanup confirmed on retry: removed ${outcome.removed.containers} container(s) and ${outcome.removed.networks} network(s)`);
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

  /** The entry of everything this worker (`owner`) created, for a sweep that keeps jobs out. */
  function workerWide(answered: boolean, scratchOnly = false): Leftover {
    return { scope: workerScope(owner), run: ownerRun, workerWide: true, answered, creating: 0, notBefore: 0, nextLook: performance.now() + retryMs, scratchOnly };
  }

  /** The entry of what one check created, or may still create. */
  function ofCheck(suffix: string, entryRun: DockerRun): Leftover {
    return { scope: { label: `${JOB_LABEL_KEY}=${suffix}` }, run: entryRun, workerWide: false, answered: true, creating: 0, notBefore: 0, nextLook: 0 };
  }

  function warnUnconfirmed(outcome: CleanupOutcome): void {
    logger?.warn(
      outcome.answered
        ? 'lab cleanup could not remove every container or network; the worker takes no new job until a retry confirms they are gone'
        : 'the container runtime did not answer during lab cleanup; the worker takes no new job until a retry confirms nothing is left',
    );
  }

  /**
   * Removes what one check left, first what `named` removes by name, then lists it again. The
   * entry ends only when that listing is empty and began after the last command that could
   * create something was over; until then it is `pending` and looked at again later. Never throws.
   */
  function look(entry: Leftover, named: string[][] = []): Promise<CleanupOutcome> {
    const pass = async () => {
      for (const args of named) await tryRun(entry.run, args);
      const nothingToCome = entry.creating === 0 && performance.now() >= entry.notBefore;
      const outcome = await removeInScope(entry.run, entry.scope);
      entry.looking = undefined;
      entry.answered = outcome.answered;
      entry.settling = outcome.confirmed;
      if (outcome.confirmed && nothingToCome) {
        pending.delete(entry.scope.label);
      } else {
        const now = performance.now();
        pending.set(entry.scope.label, entry);
        // A command that is not over yet may be waiting for what this look did not find.
        entry.nextLook = !outcome.confirmed ? now + retryMs : entry.creating > 0 ? now + recheckMs : Math.max(now, entry.notBefore);
        scheduleRetry();
      }
      return outcome;
    };
    return (entry.looking ??= pass());
  }

  /**
   * What one check creates in Docker. Its names and its label are known before any of it exists,
   * so it is found whatever becomes of the command that creates it.
   */
  function checkResources(): CheckResources {
    const suffix = randomBytes(6).toString('hex');
    const network = `bf-${suffix}-net`;
    const app = `bf-${suffix}-app`;
    const probe = `bf-${suffix}-probe`;
    const entry = ofCheck(suffix, run);
    const { label } = entry.scope;
    inUse.add(suffix);
    return {
      network,
      app,
      probe,
      labels: labelFlags(owner, suffix),
      async create(args, signal, timeoutMs) {
        if (signal.aborted) throw abortError(signal);
        entry.creating++;
        let answered = false;
        const command = cli(args, closing.signal, timeoutMs)
          .then((result) => {
            answered = dockerAnswered(args, result);
            return result;
          })
          .finally(() => {
            entry.creating--;
            // Without an answer the daemon can still be at it, and what it creates can appear
            // after any listing that is made now.
            const now = performance.now();
            if (!answered) entry.notBefore = now + recheckMs;
            entry.nextLook = Math.max(now, entry.notBefore);
            if (pending.has(label)) scheduleRetry();
          });
        // The check stops waiting when its time is up. The command is left to end by itself: its
        // answer is what tells that nothing more is being created.
        return untilAborted(command, signal);
      },
      async remove(ms) {
        let done = false;
        const removal = look(entry, [['rm', '-f', app], ['rm', '-f', probe], ['network', 'rm', network]]).then((outcome) => {
          done = true;
          // Gone, or in `pending` from here on.
          inUse.delete(suffix);
          if (!outcome.confirmed) warnUnconfirmed(outcome);
        });
        await waitAtMost(removal, ms);
        // It goes on, and until it is done nothing is confirmed.
        if (!done) pending.set(label, entry);
      },
    };
  }

  /**
   * Whether nothing of an earlier check can be left. Until then no other app is started: it would
   * run next to one that is out of the lab's hands. Gives the cleanup a little of `time` first.
   */
  async function earlierChecksGone(time: CheckTime): Promise<boolean> {
    const left = () => [...pending.values()].filter((entry) => !entry.workerWide);
    if (left().length === 0) return true;
    const endsAt = performance.now() + stepTimeMs(EARLIER_CLEANUP_MS, time.leftMs(), APP_CHECK_MS);
    for (;;) {
      await untilAborted(waitAtMost(retryCleanup(), endsAt - performance.now()), time.signal);
      const entries = left();
      if (entries.length === 0) return true;
      const leftMs = endsAt - performance.now();
      if (leftMs <= 0) return false;
      const dueMs = Math.min(EARLIER_LOOK_MS, ...entries.map((entry) => entry.nextLook - performance.now()));
      await untilAborted(sleepFor(Math.min(leftMs, Math.max(20, dueMs))), time.signal);
    }
  }

  /**
   * Finds what no cleanup is waiting for any more: Docker can finish creating something long
   * after the command that asked for it, or the worker, was gone. What carries this worker's name
   * and belongs to no check that runs now gets a cleanup of its own. Never throws.
   */
  async function lookForStrays(): Promise<void> {
    const suffixes = new Set<string>();
    const listing = ['--filter', `label=${OWNER_LABEL_KEY}=${owner}`, '--format', `{{.Label "${JOB_LABEL_KEY}"}}`];
    for (const args of [['ps', '-a', ...listing], ['network', 'ls', ...listing]]) {
      const result = await ownerRun(args, { timeoutMs: CLI_TIMEOUT_MS }).catch(() => null);
      for (const line of result?.code === 0 ? result.stdout.split('\n') : []) if (CHECK_SUFFIX.test(line.trim())) suffixes.add(line.trim());
    }
    for (const suffix of suffixes) {
      const entry = ofCheck(suffix, ownerRun);
      // A recovery under way removes them all itself.
      if (closed || recovery || inUse.has(suffix) || pending.has(entry.scope.label)) continue;
      pending.set(entry.scope.label, entry);
      const { found, removed } = await look(entry);
      if (found.containers + found.networks === 0) continue;
      logger?.warn(`found ${found.containers} container(s) and ${found.networks} network(s) that appeared after their check was over; confirmed removed ${removed.containers} and ${removed.networks}`);
    }
    await removeOldUnowned(ownerRun);
    await removeStaleScratch('unowned');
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

  /** Whether a scratch directory was last changed longer ago than any job can run. */
  async function scratchIsOld(dir: string): Promise<boolean> {
    try {
      return Date.now() - (await stat(dir)).mtimeMs > OLDER_THAN_ANY_JOB_MS;
    } catch {
      return false;
    }
  }

  /**
   * Removes scratch directories: those from before the owner prefix, which may be those of an
   * older worker that still runs, once they are older than any job; and with `all` this worker's
   * own, only as part of recoverWorker, which keeps jobs out. `done` is false when any of its own
   * may be left. Never throws.
   */
  async function removeStaleScratch(which: 'all' | 'unowned'): Promise<{ removed: number; done: boolean }> {
    let names: string[];
    try {
      names = await readdir(workDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { removed: 0, done: true };
      if (which === 'all') logger?.warn('could not list the scratch directories; the worker takes no new job until a retry can');
      return { removed: 0, done: false };
    }
    let removed = 0;
    let done = true;
    for (const name of names) {
      const dir = path.join(workDir, name);
      const own = name.startsWith(scratchPrefix);
      if (own ? which !== 'all' : !LEGACY_SCRATCH.test(name) || !(await scratchIsOld(dir))) continue;
      if (!held()) return { removed, done: false };
      if (own ? await removeScratch(dir) : await rm(dir, { recursive: true, force: true }).then(() => true, () => false)) removed++;
      else if (own) done = false;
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
    if (!pending.has(scope.label)) pending.set(scope.label, workerWide(true));
    const sweep = async () => {
      try {
        const outcome = await sweepLabLeftovers(ownerRun, owner);
        if (!outcome.confirmed) {
          pending.set(scope.label, workerWide(outcome.answered));
          warnUnconfirmed(outcome);
          scheduleRetry();
          return { docker: outcome, scratchRemoved: 0 };
        }
        const scratch = await removeStaleScratch('all');
        if (scratch.done) {
          pending.delete(scope.label);
        } else {
          pending.set(scope.label, workerWide(true, true));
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

  async function cli(args: string[], signal?: AbortSignal, timeoutMs = CLI_TIMEOUT_MS): Promise<DockerRunResult> {
    // At least 1: no limit at all is what 0 would mean.
    const limit = Math.max(1, Math.floor(timeoutMs));
    if (!signal) return run(args, { timeoutMs: limit });
    // Not left to the command: one that hangs all the same must not hold the check.
    return untilAborted(run(args, { timeoutMs: limit, signal }), signal);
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

  async function sessionCookieCheck(check: CheckRef, prepare: PrepareForCheck, probeMount: string, time: CheckTime): Promise<CheckResultV1> {
    const { signal } = time;
    const started = performance.now();
    const prepared = await prepare(time);
    if (!prepared.ready) return noVerdictResult(check, 'assertion', prepared.outcome, prepared.summary, prepared.reason, elapsedMs(started));

    const resources = checkResources();
    const { network, app, probe, labels } = resources;
    const username = `synthetic-${randomBytes(4).toString('hex')}`;
    const password = randomBytes(18).toString('base64url');
    const hardening = hardeningFlags(docker);
    const fail = (summary: string, reason: string) => noVerdictResult(check, 'assertion', 'error', summary, reason, elapsedMs(started));

    try {
      const net = await resources.create(['network', 'create', ...NETWORK_ISOLATION_FLAGS, ...labels, network], signal);
      if (net.code !== 0) return fail('The lab could not prepare an isolated network, so the check did not run.', 'Creating the isolated lab network failed.');

      const appRun = await resources.create(
        [
          'run', '-d', '--pull', 'never',
          '--name', app,
          '--network', network,
          '--network-alias', 'app',
          ...labels,
          ...hardening,
          ...bindMount(prepared.dir, '/app'),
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

      const limits = probeLimits(null, LAST_READS_MS, time);
      const probeRun = await resources.create(
        [
          'run', '--rm', '--pull', 'never',
          '--name', probe,
          '--network', network,
          ...labels,
          ...hardening,
          ...bindMount(probeMount, '/probe'),
          '-e', `LAB_SYNTHETIC_USER=${username}`,
          '-e', `LAB_SYNTHETIC_PASSWORD=${password}`,
          ...limits.env,
          docker.runtimeImage,
          'node', `/probe/${PROBE_FILE}`, `http://app:${APP_PORT}`,
        ],
        signal,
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
      return sessionCookieResult({ probe: result, startupTimeoutMs: docker.startupTimeoutMs, exitCode, logTail, scriptsNotRun: prepared.scriptsNotRun, durationMs: elapsedMs(started) });
    } finally {
      await resources.remove(time.cleanupMs());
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

  async function inputLoggingCheck(check: CheckRef, writers: readonly TrafficWriter[], appDir: string, prepare: PrepareForCheck, probeMount: string, time: CheckTime, writingMs: number): Promise<CheckResultV1> {
    const { signal } = time;
    const started = performance.now();
    const planned = await planInputLogging(appDir, () => prepare(time), writers, signal, started, writingMs);
    if ('result' in planned) return planned.result;
    const { plan, app: prepared } = planned;

    const resources = checkResources();
    const { network, app, probe, labels } = resources;
    const username = `synthetic-${randomBytes(4).toString('hex')}`;
    const password = randomBytes(18).toString('base64url');
    const hardening = hardeningFlags(docker);
    const fail = (summary: string, reason: string) => noVerdictResult(check, 'assertion', 'error', summary, reason, elapsedMs(started));

    try {
      const inputs = { signIn: plan.manifest.signIn, submissions: plan.submissions };
      await writeFile(path.join(probeMount, INPUT_PLAN_FILE), JSON.stringify(inputs), { mode: 0o644 });
      await chmod(path.join(probeMount, INPUT_PLAN_FILE), 0o644);

      const net = await resources.create(['network', 'create', ...NETWORK_ISOLATION_FLAGS, ...labels, network], signal);
      if (net.code !== 0) return fail('The lab could not prepare an isolated network, so the check did not run.', 'Creating the isolated lab network failed.');

      const appRun = await resources.create(
        [
          'run', '-d', '--pull', 'never',
          '--name', app,
          '--network', network,
          '--network-alias', 'app',
          ...labels,
          ...hardening,
          ...bindMount(prepared.dir, '/app'),
          '-w', '/app',
          '-e', `PORT=${APP_PORT}`,
          '-e', `LAB_SYNTHETIC_USER=${username}`,
          '-e', `LAB_SYNTHETIC_PASSWORD=${password}`,
          '-e', 'NODE_ENV=production',
          docker.runtimeImage,
          'node', ...CONTAINER_DRAIN_NODE_ARGS, 'server.js',
        ],
        signal,
      );
      if (appRun.code !== 0) return fail('The app container could not be created, so the check did not run.', 'The container runtime refused to start the app container.');

      const limits = probeLimits(inputs, OUTPUT_WAIT_MAX_MS + DRAIN_WAIT_MS + LAST_READS_MS, time);
      const probeRun = await resources.create(
        [
          'run', '--rm', '--pull', 'never',
          '--name', probe,
          '--network', network,
          ...labels,
          ...hardening,
          ...bindMount(probeMount, '/probe'),
          '-e', `LAB_SYNTHETIC_USER=${username}`,
          '-e', `LAB_SYNTHETIC_PASSWORD=${password}`,
          ...limits.env,
          docker.runtimeImage,
          'node', `/probe/${PROBE_FILE}`, `http://app:${APP_PORT}`, '--inputs', `/probe/${INPUT_PLAN_FILE}`,
        ],
        signal,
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
        scriptsNotRun: prepared.scriptsNotRun,
        durationMs: elapsedMs(started),
      });
    } finally {
      await resources.remove(time.cleanupMs());
    }
  }

  async function modelReview(check: CheckRef, { subject: { project_ref: project }, earlier_findings: earlier }: JobRequestV1, sources: Awaited<ReturnType<typeof readSourceFiles>>, meter: ModelMeter, signal: AbortSignal): Promise<CheckResultV1> {
    const started = performance.now();
    if (!sourceReviewer) {
      return noVerdictResult(check, 'source_review', 'error', 'The model source review did not run.', 'No local model is configured for the lab, so this check did not run.', 0);
    }
    try {
      // A reviewer that never settles must not keep the job (and its directory) alive after an abort.
      const result = await untilAborted(Promise.resolve(sourceReviewer({ check: { ...check }, files: sources.files, omitted: sources.omitted, project, ...(earlier ? { earlier } : {}), signal, meter })), signal);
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
    modelStates: () => modelStates(trafficWriters, sourceReviewer),
    installsPackages: fetchPackage !== null,

    readiness() {
      if (pending.size === 0 && scratchLeft.size === 0) return { ok: true, detail: null };
      const entries = [...pending.values()];
      if (!held()) return { ok: false, detail: 'This worker does not hold the lock of its jobs directory any more, so it takes no new work. Stop it, or start it again.' };
      if (entries.every((entry) => entry.scratchOnly)) {
        return { ok: false, detail: 'Files of an earlier job could not be removed from the lab\'s scratch directory. Cleanup is being retried.' };
      }
      const silent = entries.some((entry) => !entry.answered);
      const rechecking = entries.every((entry) => entry.settling);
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
      strayTimer ??= setInterval(() => void lookForStrays(), LOOK_FOR_STRAYS_MS).unref();
      if (activeJobs === 0) return recoverWorker();
      // Too late to sweep around a running job: retried once it has finished.
      const none = { containers: 0, networks: 0 };
      const outcome: CleanupOutcome = { found: none, removed: none, confirmed: false, answered: true };
      pending.set(workerScope(owner).label, workerWide(true));
      warnUnconfirmed(outcome);
      scheduleRetry();
      return { docker: outcome, scratchRemoved: 0 };
    },

    retryCleanup,
    lookForStrays,

    close() {
      closed = true;
      closing.abort(new Error('lab worker stopping'));
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      if (strayTimer) clearInterval(strayTimer);
      strayTimer = null;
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
      const jobOver = new AbortController();
      let preparing: Promise<PreparedApp> | null = null;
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
        // Once for the job: a check that ran out of time while packages were downloaded leaves the
        // download to the next one.
        const prepare: PrepareForCheck = (time) => {
          preparing ??= prepareApp({ sourceDir: appDir, runDir: path.join(jobDir, 'app'), fetchPackage, signal: AbortSignal.any([signal, jobOver.signal]) });
          return untilAborted(preparing, time.signal);
        };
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

        /** A check that needs a container, run only when the runtime can isolate it and no earlier app may be left. */
        const appCheck =
          (handler: CheckHandler): CheckHandler =>
          async (check, time) => {
            const started = performance.now();
            const notRun = (reason: string) => noVerdictResult(check, 'assertion', 'error', 'The lab could not start the app, so the check did not run.', reason, elapsedMs(started));
            if (appBlocked !== null) return notRun(appBlocked);
            if (!(await earlierChecksGone(time))) {
              return notRun('The lab could not confirm that the containers and the network of an earlier check of this review are gone, and it starts no other app until they are. It goes on removing them.');
            }
            return handler(check, time);
          };

        const handlers = new Map<string, CheckHandler>([
          [checkRefKey(CHECK_SESSION_COOKIE_HTTPONLY), appCheck(guarded('assertion', (check, time) => sessionCookieCheck(check, prepare, probeMount, time)))],
          [checkRefKey(CHECK_INPUT_NOT_LOGGED), appCheck(guarded('assertion', (check, time) => inputLoggingCheck(check, writers, appDir, prepare, probeMount, time, trafficDeadlineMs(jobMs, time.leftMs()))))],
          [checkRefKey(CHECK_COOKIE_FLAGS_SOURCE), guarded('source_review', async (_check, time) => {
            const read = await untilAborted(readSources(), time.signal);
            // The job's signal: at the end of this check's own time, what it found by then counts.
            return cookieFlagsSourceResult(read.files, { signal, leftMs: time.leftMs, omitted: read.omitted });
          })],
          [checkRefKey(CHECK_COMMITTED_SECRETS), guarded('source_review', async (_check, time) => {
            const read = await untilAborted(readSources(), time.signal);
            return committedSecretsResult(read.files, { signal, leftMs: time.leftMs, omitted: read.omitted });
          })],
          [checkRefKey(CHECK_MODEL_SOURCE_REVIEW), guarded('source_review', async (check, time) => modelReview(check, job, await untilAborted(readSources(), time.signal), meter, time.signal))],
        ]);
        return await runChecksInOrder(job, ctx, handlers);
      } finally {
        // It writes in the directory that is removed next.
        jobOver.abort(new Error('the job is over'));
        if (preparing) await waitAtMost(preparing, PREPARE_STOP_MS);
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
