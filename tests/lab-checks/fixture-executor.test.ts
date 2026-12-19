import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { FIXTURE_REPOS, fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import type { CheckRef } from '../../src/lab/contract.ts';
import { JobFailure } from '../../src/lab/ports.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import { expectValidResult, liveChildPids, makeContext, makeJob } from './helpers.ts';

const ALL: CheckRef[] = [CHECK_SESSION_COOKIE_HTTPONLY, CHECK_COOKIE_FLAGS_SOURCE, CHECK_MODEL_SOURCE_REVIEW];

function jobFor(revisionDir: string, checks: CheckRef[] = ALL) {
  for (const repo of FIXTURE_REPOS) {
    const commit = repo.commits.find((c) => c.revisionDir === revisionDir);
    if (commit) return makeJob({ repository: repo.fullName, commitSha: commit.sha, snapshotId: fixtureSnapshotId(repo.fullName, commit.sha), checks });
  }
  throw new Error(`no fixture commit for ${revisionDir}`);
}

function expectNoNewChildren(before: number[] | null): void {
  const after = liveChildPids();
  if (before === null || after === null) return;
  expect(after.filter((pid) => !before.includes(pid))).toEqual([]);
}

describe('fixture executor', () => {
  const executor = createFixtureExecutor({ startupTimeoutMs: 5000 });

  it('declares itself', () => {
    expect(executor.runner).toBe('fixture');
    expect(executor.modes).toEqual(['fixture']);
    expect(executor.supportedChecks()).toEqual(ALL);
  });

  it('rev-1: fail with a violated session-cookie observation and no cookie value in evidence', async () => {
    const before = liveChildPids();
    const { ctx, progress } = makeContext();
    const results = await executor.execute(jobFor('demo-shop/rev-1-missing-httponly'), ctx);
    results.forEach(expectValidResult);
    expect(results.map((r) => r.check.id)).toEqual(ALL.map((c) => c.id));

    const [session, source, model] = results;
    expect(session?.outcome).toBe('fail');
    const obs = session!.observations[0]!;
    expect(obs.key).toBe('session-cookie');
    expect(obs.status).toBe('violated');
    const evidence = JSON.stringify(obs.evidence);
    expect(evidence).toContain('[redacted]');
    expect(evidence).toMatch(/cookie \\"sid\\" value \(43 characters\)/);
    // A 32-byte base64url id is 43 characters; nothing that long and cookie-shaped may appear.
    expect(evidence).not.toMatch(/sid=[A-Za-z0-9_-]{10,}/);
    expect(evidence).not.toMatch(/[A-Za-z0-9_-]{43}/);

    expect(source?.outcome).toBe('flagged');
    expect(source?.observations[0]?.location).toMatchObject({ type: 'source', path: 'server.js' });
    expect(model?.outcome).toBe('skipped');
    expect(model?.reason).toBe('Fixture mode has no model, so this check did not run.');

    expect(progress[0]?.phase).toBe('preparing');
    expect(progress.map((p) => p.phase)).toContain('running session-cookie-httponly');
    expect(progress.at(-1)).toEqual({ phase: 'finished', checks_done: 3, checks_total: 3 });
    expectNoNewChildren(before);
  });

  it('rev-2: pass, and the source check flags nothing', async () => {
    const before = liveChildPids();
    const results = await executor.execute(jobFor('demo-shop/rev-2-httponly-set'), makeContext().ctx);
    results.forEach(expectValidResult);
    expect(results[0]?.outcome).toBe('pass');
    expect(results[0]?.observations[0]?.status).toBe('satisfied');
    expect(results[1]?.outcome).toBe('nothing_flagged');
    expectNoNewChildren(before);
  });

  it('rev-3: error (not pass, not fail) quickly, with the exit code', async () => {
    const before = liveChildPids();
    const started = Date.now();
    const results = await executor.execute(jobFor('demo-shop/rev-3-does-not-start', [CHECK_SESSION_COOKIE_HTTPONLY]), makeContext().ctx);
    results.forEach(expectValidResult);
    expect(results[0]?.outcome).toBe('error');
    expect(results[0]?.reason).toContain('exited with code 1');
    expect(Date.now() - started).toBeLessThan(3000);
    expectNoNewChildren(before);
  });

  it('demo-notes: session cookie and source checks are unsupported', async () => {
    const results = await executor.execute(jobFor('demo-notes/rev-1-python'), makeContext().ctx);
    results.forEach(expectValidResult);
    expect(results[0]?.outcome).toBe('unsupported');
    expect(results[0]?.reason).toContain('server.js');
    expect(results[1]?.outcome).toBe('unsupported');
    expect(results[2]?.outcome).toBe('skipped');
  });

  it('returns results in request order', async () => {
    const order = [CHECK_MODEL_SOURCE_REVIEW, CHECK_COOKIE_FLAGS_SOURCE, CHECK_SESSION_COOKIE_HTTPONLY];
    const results = await executor.execute(jobFor('demo-shop/rev-2-httponly-set', order), makeContext().ctx);
    expect(results.map((r) => r.check.id)).toEqual(order.map((c) => c.id));
  });

  it('unknown snapshot -> snapshot_missing', async () => {
    const job = makeJob({ repository: 'fixture-lab/demo-shop', commitSha: 'a'.repeat(40), snapshotId: 'f'.repeat(64), checks: ALL });
    const err = await executor.execute(job, makeContext().ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobFailure);
    expect((err as JobFailure).code).toBe('snapshot_missing');
  });

  it('commit sha mismatch -> snapshot_invalid', async () => {
    const job = { ...jobFor('demo-shop/rev-1-missing-httponly') };
    job.source = { ...job.source, commit_sha: 'b2e4d6f8a0c1e3b5d7f9a1c3e5b7d9f1a2c4e6b8' };
    const err = await executor.execute(job, makeContext().ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobFailure);
    expect((err as JobFailure).code).toBe('snapshot_invalid');
  });

  it('abort as the app check starts: rejects and leaves no child process', async () => {
    const before = liveChildPids();
    const controller = new AbortController();
    const { ctx } = makeContext(controller.signal, (p) => {
      if (p.phase === 'running session-cookie-httponly') controller.abort();
    });
    await expect(executor.execute(jobFor('demo-shop/rev-1-missing-httponly'), ctx)).rejects.toBeDefined();
    expectNoNewChildren(before);
  });

  it('abort while the app is running: rejects and leaves no child process', async () => {
    const before = liveChildPids();
    const controller = new AbortController();
    const { ctx } = makeContext(controller.signal, (p) => {
      if (p.phase === 'running session-cookie-httponly') setTimeout(() => controller.abort(), 15);
    });
    await expect(executor.execute(jobFor('demo-shop/rev-1-missing-httponly'), ctx)).rejects.toBeDefined();
    expectNoNewChildren(before);
  });

  it('the child-process check used above can see a running child', async () => {
    const before = liveChildPids();
    if (before === null) return;
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
    await new Promise((resolve) => child.once('spawn', resolve));
    expect(liveChildPids()).toContain(child.pid);
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    expectNoNewChildren(before);
  });
});
