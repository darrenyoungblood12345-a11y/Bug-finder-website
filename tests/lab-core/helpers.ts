import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { CheckRef, CheckResultV1, JobRequestV1, Mode, RunnerKind } from '../../src/lab/contract.ts';
import type { ExecutionContext, JobExecutor } from '../../src/lab/ports.ts';

export const CHECK_A: CheckRef = { id: 'alpha-check', version: '1' };
export const CHECK_B: CheckRef = { id: 'beta-check', version: '2' };
export const CHECK_C: CheckRef = { id: 'gamma-check', version: '1' };
export const SECRET = 'test-shared-secret-0123456789abcdef-not-real';

export function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lab-core-'));
}

export function makeRequest(overrides: Partial<JobRequestV1> = {}): JobRequestV1 {
  return {
    contract_version: '1',
    idempotency_key: `key_${randomBytes(10).toString('hex')}`,
    mode: 'fixture',
    subject: { user_ref: 'usr_abcdefgh12', project_ref: 'prj_abcdefgh12' },
    source: {
      repository: 'example/demo-app',
      commit_sha: 'a'.repeat(40),
      snapshot_id: 'b'.repeat(64),
    },
    checks: [CHECK_A, CHECK_B],
    submitted_at: '2026-12-19T12:00:00.000Z',
    ...overrides,
  };
}

export function passResult(check: CheckRef): CheckResultV1 {
  return {
    check: { ...check },
    kind: 'assertion',
    outcome: 'pass',
    summary: 'All good.',
    reason: null,
    observations: [
      {
        key: 'cookie/httponly',
        title: 'Session cookie is HttpOnly',
        status: 'satisfied',
        severity: 'medium',
        expected: 'HttpOnly is set',
        observed: 'HttpOnly is set',
        location: { type: 'scenario', scenario: 'synthetic-sign-in@1', step: null },
        remediation: null,
        evidence: [],
      },
    ],
    duration_ms: 3,
  };
}

type ExecuteFn = (job: JobRequestV1, ctx: ExecutionContext) => Promise<CheckResultV1[]>;

export interface FakeExecutor extends JobExecutor {
  calls: JobRequestV1[];
}

export function fakeExecutor(execute?: ExecuteFn, opts: { modes?: Mode[]; runner?: RunnerKind } = {}): FakeExecutor {
  const calls: JobRequestV1[] = [];
  return {
    runner: opts.runner ?? 'fixture',
    modes: opts.modes ?? ['fixture'],
    calls,
    supportedChecks: () => [CHECK_A, CHECK_B, CHECK_C],
    execute(job, ctx) {
      calls.push(job);
      if (execute) return execute(job, ctx);
      return Promise.resolve(job.checks.map(passResult));
    },
  };
}

/** Never resolves on its own; rejects when the signal aborts. */
export function untilAborted(_job: JobRequestV1, ctx: ExecutionContext): Promise<CheckResultV1[]> {
  return new Promise((_resolve, reject) => {
    if (ctx.signal.aborted) return reject(new Error('aborted'));
    ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
}

export function deferred<T = void>(): { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const quietLogger = { info() {}, warn() {}, error() {} };
