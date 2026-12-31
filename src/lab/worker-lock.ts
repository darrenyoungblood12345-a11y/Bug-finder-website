/**
 * Exclusive ownership of a lab worker's jobs directory (src/core/process-lock.ts), held for
 * the life of the process. A second worker started on the same jobs directory must not sweep
 * the first one's containers or recover its running jobs, so the worker takes this lock before
 * it does either (src/lab/worker-startup.ts).
 */
import { acquireProcessLock, systemProbe } from '../core/process-lock.ts';
import type { LockProbe, LockSubject, ProcessLock } from '../core/process-lock.ts';

export { ProcessLockError as WorkerLockError } from '../core/process-lock.ts';
export type { LockProbe, ProcessLock as WorkerLock } from '../core/process-lock.ts';

export const WORKER_LOCK_FILE = 'worker.lock';
const SUBJECT: LockSubject = { file: WORKER_LOCK_FILE, holder: 'lab worker', guards: 'jobs directory' };

export function acquireWorkerLock(dir: string, probe: LockProbe = systemProbe, options: { requireGuard?: boolean } = {}): ProcessLock {
  return acquireProcessLock(dir, SUBJECT, probe, options);
}
