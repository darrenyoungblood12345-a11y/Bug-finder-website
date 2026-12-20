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
