import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURE_REPOS, FIXTURE_REPOS_DIR, fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { CHECK_COMMITTED_SECRETS, CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import type { CheckRef } from '../../src/lab/contract.ts';
import { JobFailure } from '../../src/lab/ports.ts';
import { createFixtureExecutor, fixtureAppEnv } from '../../src/lab/executors/fixture.ts';
import { expectValidResult, liveChildPids, makeContext, makeJob } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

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
    expect(executor.supportedChecks()).toEqual([CHECK_SESSION_COOKIE_HTTPONLY, CHECK_INPUT_NOT_LOGGED, CHECK_COOKIE_FLAGS_SOURCE, CHECK_COMMITTED_SECRETS, CHECK_MODEL_SOURCE_REVIEW]);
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

  it('demo-notes: a committed password is found in an app the lab cannot start', async () => {
    const run = async (rev: string) => (await executor.execute(jobFor(rev, [CHECK_COMMITTED_SECRETS]), makeContext().ctx))[0]!;
    const flagged = await run('demo-notes/rev-2-export-password');
    expectValidResult(flagged);
    expect(flagged.outcome).toBe('flagged');
    expect(flagged.observations.map((o) => o.location)).toEqual([{ type: 'source', path: 'app.py', line_start: 9, line_end: 9 }]);
    expect(JSON.stringify(flagged)).not.toContain('harbor');
    for (const rev of ['demo-notes/rev-1-python', 'demo-notes/rev-3-password-from-environment', 'demo-shop/rev-1-missing-httponly', 'team-notes/rev-1-logs-input']) {
      expect((await run(rev)).outcome, rev).toBe('nothing_flagged');
    }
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

describe('fixture executor: generated input not in captured output', () => {
  const INPUT = [CHECK_INPUT_NOT_LOGGED];

  it('team-notes rev-1: fails both note fields and the sign-in password, with nothing raw in the result', async () => {
    const before = liveChildPids();
    const { writers, calls } = fakeWriters();
    const executor = createFixtureExecutor({ startupTimeoutMs: 5000, trafficWriters: writers });
    const [result] = await executor.execute(jobFor('team-notes/rev-1-logs-input', INPUT), makeContext().ctx);
    expectValidResult(result!);
    expect(result?.outcome).toBe('fail');
    expect(result?.observations.map((o) => [o.key, o.status])).toEqual([
      ['input:/notes:title', 'violated'],
      ['input:/notes:body', 'violated'],
      ['sign-in-password', 'violated'],
    ]);
    expect(calls).toHaveLength(8);
    const text = JSON.stringify(result);
    expect(text).toContain('[marker]');
    expect(text).toContain('[password]');
    expect(text).not.toMatch(/bfm-[0-9a-f]{16}/);
    expectNoNewChildren(before);
  });

  it('team-notes rev-2: passes once the app logs lengths instead of text', async () => {
    const { writers } = fakeWriters();
    const executor = createFixtureExecutor({ startupTimeoutMs: 5000, trafficWriters: writers });
    const [result] = await executor.execute(jobFor('team-notes/rev-2-quiet-logs', INPUT), makeContext().ctx);
    expectValidResult(result!);
    expect(result?.outcome).toBe('pass');
    expect(result?.observations.every((o) => o.status === 'satisfied')).toBe(true);
  });

  it('team-notes rev-3: an app that does not start is an error, not a pass', async () => {
    const { writers } = fakeWriters();
    const executor = createFixtureExecutor({ startupTimeoutMs: 5000, trafficWriters: writers });
    const [result] = await executor.execute(jobFor('team-notes/rev-3-does-not-start', INPUT), makeContext().ctx);
    expectValidResult(result!);
    expect(result?.outcome).toBe('error');
    expect(result?.reason).toContain('exited with code 1');
    expect(result?.reason).toContain('note-store');
  });

  it('is skipped without models, before anything is started', async () => {
    const executor = createFixtureExecutor({ startupTimeoutMs: 5000 });
    const [result] = await executor.execute(jobFor('team-notes/rev-1-logs-input', INPUT), makeContext().ctx);
    expectValidResult(result!);
    expect(result?.outcome).toBe('skipped');
    expect(result?.reason).toContain('TRAFFIC_MODELS');
  });

  it('is unsupported for an app without bugfinder.json, and asks no model', async () => {
    const { writers, calls } = fakeWriters();
    const executor = createFixtureExecutor({ startupTimeoutMs: 5000, trafficWriters: writers });
    const [result] = await executor.execute(jobFor('demo-shop/rev-2-httponly-set', INPUT), makeContext().ctx);
    expectValidResult(result!);
    expect(result?.outcome).toBe('unsupported');
    expect(result?.reason).toContain('There is no bugfinder.json');
    expect(calls).toHaveLength(0);
  });

  it('is an error when a model fails, and the app is never started', async () => {
    const before = liveChildPids();
    const { writers } = fakeWriters(['example-model-a'], () => {
      throw new Error('connection refused');
    });
    const executor = createFixtureExecutor({ startupTimeoutMs: 5000, trafficWriters: writers });
    const [result] = await executor.execute(jobFor('team-notes/rev-1-logs-input', INPUT), makeContext().ctx);
    expectValidResult(result!);
    expect(result?.outcome).toBe('error');
    expect(result?.reason).toContain('"example-model-a" did not write');
    expectNoNewChildren(before);
  });
});

describe('demo app bind address (regression)', () => {
  it('the fixture executor passes HOST=127.0.0.1', () => {
    expect(fixtureAppEnv(1234, 'u', 'p')).toMatchObject({ HOST: '127.0.0.1', PORT: '1234' });
  });

  /** Local addresses (hex ip:port) in LISTEN state for `port`, from /proc/net/tcp. Null when unavailable. */
  function listeners(port: number): string[] | null {
    let table: string;
    try {
      table = readFileSync('/proc/net/tcp', 'utf8');
    } catch {
      return null;
    }
    const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
    return table
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((cols) => cols[3] === '0A' && cols[1]?.endsWith(`:${hexPort}`))
      .map((cols) => cols[1]!);
  }

  async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  it.each(['rev-1-missing-httponly', 'rev-2-httponly-set'])('demo-shop %s listens on HOST when given, 0.0.0.0 otherwise', async (rev) => {
    if (listeners(1) === null) return;
    const dir = path.join(FIXTURE_REPOS_DIR, 'demo-shop', rev);
    for (const [host, expected] of [['127.0.0.1', '0100007F'], [undefined, '00000000']] as const) {
      const port = await freePort();
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', PORT: String(port) };
      if (host) env.HOST = host;
      const child = spawn(process.execPath, ['server.js'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'ignore'] });
      try {
        await new Promise<void>((resolve, reject) => {
          child.stdout!.once('data', () => resolve());
          child.once('exit', () => reject(new Error('demo app exited')));
        });
        const found = listeners(port)!;
        expect(found.length).toBeGreaterThan(0);
        for (const address of found) expect(address.split(':')[0]).toBe(expected);
      } finally {
        child.kill('SIGKILL');
        await new Promise((resolve) => child.once('exit', resolve));
      }
    }
  });

  it('rev-1 and rev-2 still differ only in the cookie line', () => {
    const read = (rev: string) => readFileSync(path.join(FIXTURE_REPOS_DIR, 'demo-shop', rev, 'server.js'), 'utf8').split('\n');
    const a = read('rev-1-missing-httponly');
    const b = read('rev-2-httponly-set');
    expect(a).toHaveLength(b.length);
    const differing = a.map((line, i) => (line === b[i] ? null : i)).filter((i) => i !== null);
    expect(differing).toHaveLength(1);
    expect(b[differing[0]!]).toContain('HttpOnly');
    for (const rev of ['rev-1-missing-httponly', 'rev-2-httponly-set', 'rev-3-does-not-start']) {
      expect(read(rev).join('\n')).toContain("process.env.HOST || '0.0.0.0'");
    }
  });
});

