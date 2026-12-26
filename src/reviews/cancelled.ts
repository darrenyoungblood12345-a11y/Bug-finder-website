import type { Run } from '../core/types.ts';

/** Ended because the user cancelled it. To the lab that is a failed job like any other: it has no results. */
export function wasCancelled(run: Pick<Run, 'state' | 'failure'>): boolean {
  return run.state === 'failed' && run.failure?.code === 'cancelled';
}

/** Cancelled by the user, but the lab has not said yet that its job is over. */
export function isCancelling(run: Pick<Run, 'state' | 'cancelRequestedAt'>): boolean {
  return (run.state === 'queued' || run.state === 'running') && Boolean(run.cancelRequestedAt);
}
