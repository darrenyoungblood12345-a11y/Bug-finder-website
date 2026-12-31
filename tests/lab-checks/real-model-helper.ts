import { rmSync } from 'node:fs';
import { USER_TYPES, type TrafficWriter } from '../../src/lab/traffic.ts';

/** Never remove recovery artifacts when daemon state is unknown. */
export function finishDisposableRoot(root: string, owner: string, confirmed: boolean): void {
  if (!confirmed) throw new Error(`Docker cleanup unconfirmed; owner ${owner}; retained recovery root ${root}`);
  rmSync(root, { recursive: true, force: true });
}

/** Include initialization in the protected region and never expose work or cleanup errors. */
export async function withRecoveryRoot(root: string, owner: string, work: () => Promise<void>, confirm: () => Promise<boolean>): Promise<void> {
  let failed = false;
  try {
    await work();
  } catch {
    failed = true;
  } finally {
    let confirmed = false;
    try { confirmed = await confirm(); } catch { /* uncertain means retain the root */ }
    if (!confirmed) throw new Error(`Docker cleanup unconfirmed; owner ${owner}; retained recovery root ${root}${failed ? '; acceptance checks also failed' : ''}`);
    try { finishDisposableRoot(root, owner, true); } catch { throw new Error(`Could not remove disposable root ${root}; owner ${owner}`); }
  }
  if (failed) throw new Error('Acceptance checks failed; details withheld to protect test data.');
}

/** Count every attempted call; permit only this fixture's known, non-sensitive prompt metadata. */
export function boundedWriters(writers: readonly TrafficWriter[], limit = 24) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 24) throw new Error('invalid model call limit');
  const stats = { calls: 0, durationsMs: [] as number[] };
  const safe = writers.map((writer): TrafficWriter => ({
    model: writer.model,
    async write(request) {
      if (request.inputLabel !== 'New note' || !['title', 'body'].includes(request.field) ||
          !USER_TYPES.some((type) => type.id === request.userType.id && type.title === request.userType.title && type.brief === request.userType.brief)) {
        throw new Error('unexpected fixture prompt');
      }
      if (stats.calls >= limit) throw new Error('model call limit reached');
      stats.calls++;
      const started = performance.now();
      try {
        return await writer.write({ ...request, signal: AbortSignal.any([request.signal, AbortSignal.timeout(60_000)]) });
      } catch {
        // Provider errors can contain request details or credentials.
        throw new Error('model call failed');
      } finally { stats.durationsMs.push(Math.round(performance.now() - started)); }
    },
  }));
  return { writers: safe, stats };
}
