import { setTimeout as sleepFor } from 'node:timers/promises';
import {
  CHECK_COMMITTED_SECRETS,
  CHECK_COOKIE_FLAGS_SOURCE,
  CHECK_INPUT_NOT_LOGGED,
  CHECK_MODEL_SOURCE_REVIEW,
  CHECK_SESSION_COOKIE_HTTPONLY,
} from '../../checks/catalog.ts';
import { checkRefKey } from '../contract.ts';
import type { CheckRef, CheckResultV1, JobRequestV1, LabModelsV1, ModelState } from '../contract.ts';
import type { ExecutionContext, SourceReviewer } from '../ports.ts';
import type { TrafficWriter } from '../traffic.ts';
import { startCheckTime } from '../check-time.ts';
import type { CheckTime } from '../check-time.ts';
import { elapsedMs, kindOf, noVerdictResult, outOfTimeResult } from '../checks/common.ts';

export const ALL_LAB_CHECKS: readonly CheckRef[] = [
  CHECK_SESSION_COOKIE_HTTPONLY,
  CHECK_INPUT_NOT_LOGGED,
  CHECK_COOKIE_FLAGS_SOURCE,
  CHECK_COMMITTED_SECRETS,
  CHECK_MODEL_SOURCE_REVIEW,
];

/** The state of what the model checks need. The input-logging check needs an answer of every one of its writers. */
export async function modelStates(writers: readonly TrafficWriter[], reviewer: SourceReviewer | null): Promise<LabModelsV1['checks']> {
  const stateOf = async (models: ReadonlyArray<{ available?(): Promise<boolean> }>): Promise<ModelState | null> => {
    if (models.length === 0) return 'not_configured';
    // Not said by a stand-in of a test.
    if (models.some((model) => !model.available)) return null;
    const answers = await Promise.all(models.map((model) => model.available!()));
    return answers.every(Boolean) ? 'available' : 'unavailable';
  };
  const [writing, review] = await Promise.all([stateOf(writers), stateOf(reviewer ? [reviewer] : [])]);
  return [
    ...(writing ? [{ check: { ...CHECK_INPUT_NOT_LOGGED }, state: writing }] : []),
    ...(review ? [{ check: { ...CHECK_MODEL_SOURCE_REVIEW }, state: review }] : []),
  ];
}

/** Runs one check within `time`. It may reject when `time` is up; see runChecksInOrder. */
export type CheckHandler = (check: CheckRef, time: CheckTime) => Promise<CheckResultV1>;

export function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The job was aborted.', 'AbortError');
}

/** Settles with `promise`, or rejects as soon as the signal aborts, whichever comes first. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // Nobody waits for it any more, so its failure is nobody's either.
    promise.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Waits until `promise` settles, but no longer than `ms`. Never rejects. */
export async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  const settled = promise.then(() => {}, () => {});
  if (!Number.isFinite(ms)) return settled;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([settled, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

/**
 * How the input-logging check knows it has read everything an app had to print. Quiet output
 * proves nothing: the app may hold entries in memory and print them a minute later. So the
 * app runs with a small preload, and once the requests are answered the lab asks it to drain:
 * it stops listening, drops its connections, and is then left to finish whatever it still has
 * scheduled. A Node process ends by itself when nothing is left to run; the preload marks that
 * end with DRAINED_EXIT_CODE, but only when it can account for everything that could still have
 * printed (see drainPreload). Output read to its end after such an exit is complete. An app
 * that does not get there within DRAIN_WAIT_MS, or less when the check has less time left (a
 * repeating timer, a long batch), crashes, ends itself with process.exit(), or leaves anything
 * behind may have had more to print, so its output is not complete.
 */
export const DRAIN_SIGNAL = 'SIGUSR2';
export const DRAINED_EXIT_CODE = 93;
export const DRAIN_WAIT_MS = 10_000;

/**
 * Until the signal it only watches: the app's timers, and its waits on shared memory. At the
 * signal, timers that would not have kept the process alive are made to, so a batch waiting on
 * one is printed instead of lost.
 *
 * The exit code is decided last, after every `exit` listener of the app, and DRAINED_EXIT_CODE
 * needs all of this. Anything unknown, or any error while finding out, means not drained:
 * - `beforeExit` came exactly once: nothing was scheduled after the app first ran dry;
 * - no exit code was set, which a crash does, and the app did not signal itself. An explicit
 *   process.exit() ends in process.reallyExit, which never passes the code on;
 * - no timer, immediate or shared-memory wait is left;
 * - Node's own report, which also lists what does not keep a process alive, shows no worker
 *   thread, no native library loaded since the start, and no active handle (socket, pipe, child
 *   process, file watcher, message port, signal handler) besides those every process has. Its
 *   timer handles say nothing: Node and V8 use some themselves, so timers are tracked here;
 * - no child process is alive. With `ownContainer` that is every process but the app and those
 *   that started it, so also one that a child left behind when it ended: all of them end with
 *   the container, and so with the app;
 * - nothing written to stdout or stderr is still waiting there.
 */
const drainPreload = (ownContainer: boolean) => `
import { createHook } from 'node:async_hooks';
import { readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { isMainThread } from 'node:worker_threads';

if (isMainThread) {
  const report = process.report;
  const getReport = report.getReport;
  const look = () => {
    // Without this it looks up the host name of every connection.
    const before = report.excludeNetwork;
    report.excludeNetwork = true;
    const seen = getReport.call(report);
    report.excludeNetwork = before;
    return typeof seen === 'string' ? JSON.parse(seen) : seen;
  };
  const countAsync = (seen) => seen.libuv.filter((h) => h.type === 'async' && h.is_active).length;
  const start = look();
  const asyncAtStart = countAsync(start);
  const librariesAtStart = new Set(start.sharedObjects);

  const later = queueMicrotask;
  const timer = setTimeout(() => {}, 0);
  clearTimeout(timer);
  const immediate = setImmediate(() => {});
  clearImmediate(immediate);
  const refable = [timer, immediate].map((item) => Object.getPrototypeOf(item));
  const scheduled = new Set();
  let pruneAt = 1000;
  let draining = false;
  let unsure = false;
  let ranDry = 0;
  let waits = 0;

  const keepAlive = (item) => { if (!item._destroyed) item.ref(); };
  createHook({
    init(id, type, trigger, item) {
      if (type !== 'Timeout' && type !== 'Immediate') return;
      scheduled.add(item);
      if (draining) later(() => keepAlive(item));
      if (scheduled.size < pruneAt) return;
      for (const old of scheduled) if (old._destroyed) scheduled.delete(old);
      pruneAt = Math.max(1000, scheduled.size * 2);
    },
  }).enable();

  const waitAsync = Atomics.waitAsync;
  if (waitAsync) {
    Atomics.waitAsync = function (...args) {
      const result = Reflect.apply(waitAsync, this, args);
      if (result.async) {
        waits++;
        result.value.then(() => { waits--; });
      }
      return result;
    };
  }

  const childAlive = () => {
    if (process.platform !== 'linux') return false;
    const parents = new Map();
    for (const name of readdirSync('/proc')) {
      if (!/^[0-9]+$/.test(name)) continue;
      let stat;
      try {
        stat = readFileSync('/proc/' + name + '/stat', 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ESRCH') continue;
        throw err;
      }
      const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (state !== 'Z' && state !== 'X') parents.set(Number(name), Number(parent));
    }
    if (!${ownContainer}) return [...parents.values()].includes(process.pid);
    for (let pid = process.pid; parents.has(pid);) {
      const parent = parents.get(pid);
      parents.delete(pid);
      pid = parent;
    }
    return parents.size > 0;
  };
  const passive = new Set(['loop', 'check', 'idle', 'prepare', 'timer', 'async']);
  const nothingLeft = () => {
    if (unsure || ranDry !== 1 || process.exitCode || waits > 0) return false;
    for (const item of scheduled) if (!item._destroyed) return false;
    const seen = look();
    if (seen.workers.length > 0 || countAsync(seen) > asyncAtStart) return false;
    if (seen.sharedObjects.some((name) => !librariesAtStart.has(name))) return false;
    for (const h of seen.libuv) {
      if (h.is_active && !passive.has(h.type) && !(h.type === 'signal' && h.signal === '${DRAIN_SIGNAL}')) return false;
    }
    return !childAlive() && !process.stdout.writableLength && !process.stderr.writableLength;
  };
  const decide = () => {
    let drained = false;
    try {
      drained = nothingLeft();
    } catch {}
    if (drained) process.exitCode = ${DRAINED_EXIT_CODE};
    else if (Number(process.exitCode) === ${DRAINED_EXIT_CODE}) process.exitCode = 1;
  };

  process.on('${DRAIN_SIGNAL}', () => {
    if (draining) return;
    draining = true;

    const emit = process.emit;
    process.emit = function (name, ...args) {
      if (name === 'beforeExit') ranDry++;
      const result = Reflect.apply(emit, this, [name, ...args]);
      if (name === 'exit') decide();
      return result;
    };
    const reallyExit = process.reallyExit;
    process.reallyExit = function (code) {
      return Reflect.apply(reallyExit, this, [Number(code) === ${DRAINED_EXIT_CODE} ? 1 : code]);
    };
    const kill = process._kill;
    process._kill = function (pid, signal) {
      if (signal !== 0 && (pid === process.pid || pid <= 0)) unsure = true;
      return Reflect.apply(kill, this, [pid, signal]);
    };

    for (const handle of process._getActiveHandles()) {
      if (handle instanceof net.Server) handle.close();
      else if (handle instanceof net.Socket && handle.server) handle.destroy();
    }
    for (const proto of refable) proto.unref = function () { return this; };
    for (const item of scheduled) keepAlive(item);
  });
}
`;

const drainNodeArgs = (ownContainer: boolean): readonly string[] => ['--import', `data:text/javascript,${encodeURIComponent(drainPreload(ownContainer))}`];
/** Arguments for `node`, before the app's script, that let the app be drained. */
export const DRAIN_NODE_ARGS = drainNodeArgs(false);
/** The same for an app that has a container to itself. The runtime image, or Docker, may put an init process before it. */
export const CONTAINER_DRAIN_NODE_ARGS = drainNodeArgs(true);

/** How long an app's output must stay the same before the input-logging check asks the app to finish. */
export const OUTPUT_QUIET_MS = 500;
/** The most the input-logging check waits for an app's output to stop growing. */
export const OUTPUT_WAIT_MAX_MS = 3_000;

/**
 * Reads an app's output once it stops growing: first after `quietMs`, then again every
 * `quietMs` until two reads in a row have the same size, `stop` says to, or `maxMs` has passed.
 * Returns the last read. This gives the app time to handle the last requests undisturbed; it
 * does not show that the app has nothing more to print (see DRAIN_SIGNAL).
 */
export async function readWhenQuiet<T>(
  read: () => Promise<T>,
  size: (value: T) => number,
  signal: AbortSignal,
  options: { quietMs?: number; maxMs?: number; stop?: (value: T) => boolean } = {},
): Promise<T> {
  const maxMs = options.maxMs ?? OUTPUT_WAIT_MAX_MS;
  const quietMs = Math.min(options.quietMs ?? OUTPUT_QUIET_MS, maxMs);
  const pause = async (ms: number) => {
    try {
      await sleepFor(ms, undefined, { signal });
    } catch {
      throw abortError(signal);
    }
  };
  const started = Date.now();
  await pause(quietMs);
  let last = await read();
  while (!options.stop?.(last)) {
    const left = maxMs - (Date.now() - started);
    if (left <= 0) break;
    await pause(Math.min(quietMs, left));
    const next = await read();
    const grew = size(next) !== size(last);
    last = next;
    if (!grew) break;
  }
  return last;
}

/**
 * Runs the requested checks one after another, in request order, reporting progress. A check
 * whose time is up has no verdict; the others still run and keep theirs. Each result is handed
 * over at once, so nothing that happens later in the job can lose it.
 */
export async function runChecksInOrder(
  job: JobRequestV1,
  ctx: ExecutionContext,
  handlers: ReadonlyMap<string, CheckHandler>,
): Promise<CheckResultV1[]> {
  const total = job.checks.length;
  const results: CheckResultV1[] = [];
  for (const [index, check] of job.checks.entries()) {
    if (ctx.signal.aborted) throw abortError(ctx.signal);
    ctx.onProgress({ phase: `running ${check.id}`.slice(0, 100), checks_done: index, checks_total: total });
    const handler = handlers.get(checkRefKey(check));
    const time = startCheckTime(ctx, total - index - 1);
    const started = performance.now();
    let result: CheckResultV1;
    try {
      result = handler ? await handler(check, time) : notOffered(check);
    } catch (err) {
      if (!time.isUp()) throw err;
      const why = 'The check was stopped before the time limit of the whole job, so that the job keeps the results of its other checks.';
      result = outOfTimeResult(check, why, elapsedMs(started));
    } finally {
      time.end();
    }
    ctx.onResult?.(index, result);
    if (ctx.signal.aborted) throw abortError(ctx.signal);
    results.push(result);
  }
  ctx.onProgress({ phase: 'finished', checks_done: total, checks_total: total });
  return results;
}

function notOffered(check: CheckRef): CheckResultV1 {
  return noVerdictResult(check, kindOf(check), 'error', 'This lab does not run this check.', `The check ${checkRefKey(check)} is not offered by this lab, so it did not run.`, 0);
}
