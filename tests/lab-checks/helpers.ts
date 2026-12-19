import { readdirSync, readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { CONTRACT_VERSION, checkResultSchema } from '../../src/lab/contract.ts';
import type { CheckRef, CheckResultV1, JobProgress, JobRequestV1 } from '../../src/lab/contract.ts';
import type { ExecutionContext } from '../../src/lab/ports.ts';

export function makeJob(input: { repository: string; commitSha: string; snapshotId: string; checks: CheckRef[] }): JobRequestV1 {
  return {
    contract_version: CONTRACT_VERSION,
    idempotency_key: 'test-key-0123456789abcdef',
    mode: 'fixture',
    subject: { user_ref: 'usr_testuser01', project_ref: 'prj_testproject01' },
    source: { repository: input.repository, commit_sha: input.commitSha, snapshot_id: input.snapshotId },
    checks: input.checks.map((check) => ({ ...check })),
    submitted_at: '2026-12-19T10:00:00.000Z',
  };
}

export function makeContext(signal: AbortSignal = new AbortController().signal, onProgress?: (p: JobProgress) => void) {
  const progress: JobProgress[] = [];
  const ctx: ExecutionContext = {
    signal,
    onProgress(p) {
      progress.push(p);
      onProgress?.(p);
    },
  };
  return { ctx, progress };
}

export function expectValidResult(result: CheckResultV1): void {
  const parsed = checkResultSchema.safeParse(result);
  if (!parsed.success) throw new Error(`invalid check result: ${JSON.stringify(parsed.error.issues)} in ${JSON.stringify(result)}`);
  expect(parsed.success).toBe(true);
}

/** Live (non-zombie) child processes of this process, from /proc. Linux only; null elsewhere. */
export function liveChildPids(): number[] | null {
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return null;
  }
  const pids: number[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const state = after[0];
      const ppid = Number(after[1]);
      if (ppid === process.pid && state !== 'Z') pids.push(Number(name));
    } catch {
      // The process went away while reading.
    }
  }
  return pids;
}
