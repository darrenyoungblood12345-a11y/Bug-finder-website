import { stepTimeMs } from '../../lab-probe/probe.mjs';
import type { ExecutionContext } from './ports.ts';

export { stepTimeMs };

/**
 * The time one check may use. A job has one time limit for all of its checks, and a check that is
 * not done when it passes has no verdict. So each check gets a part of what is left, and one that
 * uses it up ends without a verdict of its own, with time left to clean up after it and to run
 * the checks that follow. What a check waits for takes its limit from `leftMs` (see stepTimeMs).
 */
export interface CheckTime {
  /** Aborted when this time is up, and when the job is stopped. */
  readonly signal: AbortSignal;
  /** Milliseconds until it is up. Infinity when the job has no known limit. */
  leftMs(): number;
  /**
   * Milliseconds left to stop the app and remove what the check created, which starts when the
   * check is done or its time is up. A check does not wait longer than this for its cleanup.
   */
  cleanupMs(): number;
  /** Whether it is this time that is up. False when the job was stopped. */
  isUp(): boolean;
}

/** Kept for each check that follows. In a short job it is less: half of what this check gets. */
export const LATER_CHECK_MS = 60_000;
/** Kept for stopping the app and removing what the check created. At most a quarter of its time. */
export const CLEANUP_MS = 15_000;

/** Starts the time of one check, with `laterChecks` still to run after it. Call `end` when it is done. */
export function startCheckTime(job: Pick<ExecutionContext, 'signal' | 'timeLeftMs'>, laterChecks: number): CheckTime & { end(): void } {
  const jobLeftMs = () => job.timeLeftMs?.() ?? Number.POSITIVE_INFINITY;
  const now = jobLeftMs();
  const forLater = laterChecks * Math.min(LATER_CHECK_MS, now / (laterChecks + 2));
  const kept = forLater + Math.min(CLEANUP_MS, (now - forLater) / 4);
  const leftMs = () => Math.max(0, jobLeftMs() - kept);

  const up = new AbortController();
  const left = leftMs();
  const timer = Number.isFinite(left) ? setTimeout(() => up.abort(new Error('the time for this check ran out')), left) : undefined;
  return {
    signal: AbortSignal.any([job.signal, up.signal]),
    leftMs,
    cleanupMs: () => Math.max(0, jobLeftMs() - forLater),
    isUp: () => up.signal.aborted && !job.signal.aborted,
    end: () => clearTimeout(timer),
  };
}
