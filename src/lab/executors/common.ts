import { setTimeout as sleepFor } from 'node:timers/promises';
import {
  CHECK_COOKIE_FLAGS_SOURCE,
  CHECK_INPUT_NOT_LOGGED,
  CHECK_MODEL_SOURCE_REVIEW,
  CHECK_SESSION_COOKIE_HTTPONLY,
  findCatalogEntry,
} from '../../checks/catalog.ts';
import { checkRefKey } from '../contract.ts';
import type { CheckRef, CheckResultV1, JobRequestV1 } from '../contract.ts';
import type { ExecutionContext } from '../ports.ts';
import { noVerdictResult } from '../checks/common.ts';

export const ALL_LAB_CHECKS: readonly CheckRef[] = [
  CHECK_SESSION_COOKIE_HTTPONLY,
  CHECK_INPUT_NOT_LOGGED,
  CHECK_COOKIE_FLAGS_SOURCE,
  CHECK_MODEL_SOURCE_REVIEW,
];

export type CheckHandler = (check: CheckRef) => Promise<CheckResultV1>;

export function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The job was aborted.', 'AbortError');
}

/** Settles with `promise`, or rejects as soon as the signal aborts, whichever comes first. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** How long an app's output must stay the same before the input-logging check takes it as complete. */
export const OUTPUT_QUIET_MS = 500;
/** The most the input-logging check waits for an app's output to stop growing. */
export const OUTPUT_WAIT_MAX_MS = 3_000;

/**
 * Reads an app's output once it stops growing: first after `quietMs`, then again every
 * `quietMs` until two reads in a row have the same size, `stop` says to, or `maxMs` has passed.
 * Returns the last read. This covers an app that writes its log in batches shortly after a
 * request; output written later than that is not seen.
 */
export async function readWhenQuiet<T>(
  read: () => Promise<T>,
  size: (value: T) => number,
  signal: AbortSignal,
  options: { quietMs?: number; maxMs?: number; stop?: (value: T) => boolean } = {},
): Promise<T> {
  const quietMs = options.quietMs ?? OUTPUT_QUIET_MS;
  const maxMs = options.maxMs ?? OUTPUT_WAIT_MAX_MS;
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

/** Runs the requested checks one after another, in request order, reporting progress. */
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
    const result = handler ? await handler(check) : notOffered(check);
    if (ctx.signal.aborted) throw abortError(ctx.signal);
    results.push(result);
  }
  ctx.onProgress({ phase: 'finished', checks_done: total, checks_total: total });
  return results;
}

function notOffered(check: CheckRef): CheckResultV1 {
  const kind = findCatalogEntry(check)?.kind ?? 'assertion';
  return noVerdictResult(check, kind, 'error', 'This lab does not run this check.', `The check ${checkRefKey(check)} is not offered by this lab, so it did not run.`, 0);
}
