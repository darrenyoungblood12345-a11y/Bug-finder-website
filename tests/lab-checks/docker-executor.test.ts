import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { create, WriteEntry } from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_REPOS_DIR } from '../../fixtures/manifest.ts';
import { CHECK_COMMITTED_SECRETS, CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import type { WorkerConfig } from '../../src/config.ts';
import type { CheckRef, CheckResultV1, ModelUsageV1 } from '../../src/lab/contract.ts';
import { JobFailure } from '../../src/lab/ports.ts';
import type { SourceReviewInput } from '../../src/lab/ports.ts';
import { createDockerExecutor, sweepLabLeftovers } from '../../src/lab/executors/docker.ts';
import type { DockerRun, DockerRunResult } from '../../src/lab/executors/docker.ts';
import { expectValidResult, makeContext, makeJob } from './helpers.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { createTrafficWriters } from '../../src/lab/traffic.ts';
import { createModelClient } from '../../src/model/client.ts';
import { fakeWriters } from './traffic-helpers.ts';
import { mountedAt } from './docker-fakes.ts';

const ALL: CheckRef[] = [CHECK_SESSION_COOKIE_HTTPONLY, CHECK_COOKIE_FLAGS_SOURCE, CHECK_MODEL_SOURCE_REVIEW];
const REPOSITORY = 'example-org/shop-app';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

const DOCKER: WorkerConfig['docker'] = {
  bin: 'docker',
  runtimeImage: 'lab-runtime:test',
  memory: '256m',
  cpus: '0.5',
  pidsLimit: 64,
  startupTimeoutMs: 4000,
};

const OWNER = 'ownerkey-tests';
const PROBE_SOURCE = '// stand-in for the sign-in probe\n';
const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-lab-docker-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function snapshotOf(snapshotDir: string, revisionDir: string): Promise<string> {
  const src = path.join(FIXTURE_REPOS_DIR, revisionDir);
  const top = 'example-org-shop-app-0123456/';
  const entries = [new WriteEntry({ path: top, type: 'Directory', mode: 0o755 })];
  for (const name of readdirSync(src).sort()) {
    entries.push(new WriteEntry({ path: `${top}${name}`, mode: 0o644 }, readFileSync(path.join(src, name))));
  }
  const tmp = path.join(snapshotDir, 'tmp.tgz');
  await create({ file: tmp, gzip: true }, entries);
  const bytes = readFileSync(tmp);
  rmSync(tmp);
  const id = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(path.join(snapshotDir, `${id}.tar.gz`), bytes);
  return id;
}

const probeLine = (httpOnly: boolean) =>
  JSON.stringify({
    reachable: true,
    signIn: {
      status: 302,
      cookieCount: 1,
      withoutHttpOnly: httpOnly ? 0 : 1,
      cookies: [{ name: 'sid', valueLength: 43, attributes: httpOnly ? ['Path=/', 'HttpOnly', 'SameSite=Lax'] : ['Path=/', 'SameSite=Lax'], unknownAttributes: 0, httpOnly, secure: false, sameSite: 'Lax' }],
    },
    session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 },
    error: null,
  });

interface Call {
  args: string[];
  timeoutMs: number;
  hadSignal: boolean;
}

interface FakeOptions {
  version?: DockerRunResult | 'throw';
  image?: DockerRunResult;
  probe?: DockerRunResult | 'hang';
  onProbe?: () => void;
  /** Answers any other command first, when it returns a result. */
  other?: (args: string[]) => DockerRunResult | undefined;
}

function fakeDocker(options: FakeOptions = {}) {
  const calls: Call[] = [];
  const ok = (stdout = ''): DockerRunResult => ({ code: 0, stdout, stderr: '' });
  const run: DockerRun = async (args, opts) => {
    calls.push({ args: [...args], timeoutMs: opts.timeoutMs, hadSignal: Boolean(opts.signal) });
    if (opts.signal?.aborted) throw opts.signal.reason;
    const answer = options.other?.(args);
    if (answer) return answer;
    const [cmd, sub] = args;
    if (cmd === 'version') {
      if (options.version === 'throw') throw new Error('spawn docker ENOENT');
      return options.version ?? ok('29.0.0\n');
    }
    if (cmd === 'image' && sub === 'inspect') return options.image ?? ok('sha256:abc\n');
    if (cmd === 'run' && args.includes('-d')) return ok('containerid\n');
    if (cmd === 'run') {
      options.onProbe?.();
      if (options.probe === 'hang') {
        return new Promise((_, reject) => {
          opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true });
        });
      }
      return options.probe ?? ok(`${probeLine(false)}\n`);
    }
    if (cmd === 'inspect') return ok('exited 1\n');
    if (cmd === 'wait') return ok('93\n');
    if (cmd === 'logs') return { code: 0, stdout: '', stderr: 'Cannot start: could not read config/settings.json (ENOENT)\n' };
    return ok();
  };
  return { run, calls };
}

async function setup(revisionDir = 'demo-shop/rev-1-missing-httponly', fake = fakeDocker(), reviewer: ((input: SourceReviewInput) => Promise<CheckResultV1>) | null = null) {
  const snapshotDir = tempDir();
  const workDir = path.join(tempDir(), 'work');
  const snapshotId = await snapshotOf(snapshotDir, revisionDir);
  // A probe folder as a strict umask leaves it: nobody but the worker's own account may read it.
  const probeDir = path.join(tempDir(), 'lab-probe');
  mkdirSync(probeDir, { mode: 0o700 });
  writeFileSync(path.join(probeDir, 'probe.mjs'), PROBE_SOURCE, { mode: 0o600 });
  chmodSync(probeDir, 0o700);
  const executor = createDockerExecutor({ docker: DOCKER, snapshotDir, workDir, probeDir, sourceReviewer: reviewer, run: fake.run, owner: OWNER });
  const job = makeJob({ repository: REPOSITORY, commitSha: COMMIT, snapshotId, checks: ALL });
  job.mode = 'live';
  return { executor, job, workDir, fake, snapshotId };
}

const HARDENING: string[][] = [
  ['--read-only'],
  ['--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m'],
  ['--cap-drop', 'ALL'],
  ['--security-opt', 'no-new-privileges:true'],
  ['--memory', '256m'],
  ['--memory-swap', '256m'],
  ['--cpus', '0.5'],
  ['--pids-limit', '64'],
  ['--user', '10001:10001'],
  ['--pull', 'never'],
];

function hasSequence(args: string[], seq: string[]): boolean {
  return args.some((_, i) => seq.every((value, j) => args[i + j] === value));
}

const runCalls = (calls: Call[]) => calls.filter((c) => c.args[0] === 'run');
const names = (calls: Call[]) => {
  const app = runCalls(calls).find((c) => c.args.includes('-d'))!;
  const appName = app.args[app.args.indexOf('--name') + 1]!;
  const network = app.args[app.args.indexOf('--network') + 1]!;
  const probe = runCalls(calls).find((c) => c.args.includes('--rm'))!;
  const probeName = probe.args[probe.args.indexOf('--name') + 1]!;
  return { appName, network, probeName };
};

function expectCleanup(calls: Call[]): void {
  const { appName, network, probeName } = names(calls);
  const cleanup = calls.filter((c) => c.args[0] === 'rm' || (c.args[0] === 'network' && c.args[1] === 'rm'));
  expect(cleanup.map((c) => c.args)).toEqual([
    ['rm', '-f', appName],
    ['rm', '-f', probeName],
    ['network', 'rm', network],
  ]);
  for (const call of cleanup) expect(call.hadSignal).toBe(false);
}

describe('docker executor', () => {
  it('declares itself', async () => {
    const { executor } = await setup();
    expect(executor.runner).toBe('docker');
    expect(executor.modes).toEqual(['live']);
    expect(executor.supportedChecks()).toEqual([CHECK_SESSION_COOKIE_HTTPONLY, CHECK_INPUT_NOT_LOGGED, CHECK_COOKIE_FLAGS_SOURCE, CHECK_COMMITTED_SECRETS, CHECK_MODEL_SOURCE_REVIEW]);
  });

  it('hardens both containers, uses an internal network and read-only mounts, and cleans up on success', async () => {
    const { executor, job, workDir, fake, snapshotId } = await setup();
    const results = await executor.execute(job, makeContext().ctx);
    results.forEach(expectValidResult);
    expect(results.map((r) => r.check.id)).toEqual(ALL.map((c) => c.id));

    const runs = runCalls(fake.calls);
    expect(runs).toHaveLength(2);
    for (const call of runs) {
      for (const seq of HARDENING) expect(hasSequence(call.args, seq), `${seq.join(' ')} in ${call.args.join(' ')}`).toBe(true);
      expect(call.args).toContain(DOCKER.runtimeImage);
    }
    const [app, probe] = [runs.find((c) => c.args.includes('-d'))!, runs.find((c) => c.args.includes('--rm'))!];
    const { appName, network, probeName } = names(fake.calls);
    expect(appName).toMatch(/^bf-[0-9a-f]{12}-app$/);
    expect(probeName).toMatch(/^bf-[0-9a-f]{12}-probe$/);
    expect(network).toMatch(/^bf-[0-9a-f]{12}-net$/);
    const suffix = network.slice(3, 15);
    expect(fake.calls.find((c) => c.args[0] === 'network' && c.args[1] === 'create')?.args).toEqual([
      'network', 'create', '--driver', 'bridge', '--internal',
      '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--opt', 'com.docker.network.bridge.gateway_mode_ipv6=isolated',
      '--label', 'bug-finder-lab=1', '--label', `bug-finder-worker=${OWNER}`, '--label', `bug-finder-job=${suffix}`, network,
    ]);
    for (const call of runs) {
      expect(hasSequence(call.args, ['--label', 'bug-finder-lab=1'])).toBe(true);
      expect(hasSequence(call.args, ['--label', `bug-finder-worker=${OWNER}`])).toBe(true);
      expect(hasSequence(call.args, ['--label', `bug-finder-job=${suffix}`])).toBe(true);
    }
    expect(hasSequence(probe.args, ['--network', network])).toBe(true);
    expect(hasSequence(app.args, ['--network-alias', 'app'])).toBe(true);

    // The app writes into a copy in memory; the job's own files are mounted read-only.
    expect(mountedAt(app.args, '/src').startsWith(workDir)).toBe(true);
    expect(hasSequence(app.args, ['--tmpfs', '/app:rw,noexec,nosuid,nodev,size=96m,mode=0755,uid=10001,gid=10001'])).toBe(true);
    for (const [i, arg] of app.args.entries()) if (arg === '--mount') expect(app.args[i + 1]).toMatch(/,readonly$/);
    expect(app.args.slice(app.args.indexOf(DOCKER.runtimeImage) + 1)).toEqual(['sh', '-c', 'node -e "$0" && exec node "$@"', expect.stringContaining("cpSync('/src', '/app'"), 'server.js']);
    const probeMount = mountedAt(probe.args, '/probe');
    expect(probeMount).toMatch(/\/probe$/);
    expect(probeMount.startsWith(workDir)).toBe(true);
    expect(probe.args.slice(-4)).toEqual([DOCKER.runtimeImage, 'node', '/probe/probe.mjs', 'http://app:8080']);

    for (const call of fake.calls) {
      const joined = call.args.join(' ');
      expect(joined).not.toContain('shop-app');
      expect(joined).not.toContain('example-org');
      expect(joined).not.toContain(COMMIT);
      expect(joined).not.toContain(COMMIT.slice(0, 7));
      expect(joined).not.toContain(snapshotId);
    }
    expectCleanup(fake.calls);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('gives the probe container its own readable copy of the probe, whatever the modes of the original', async () => {
    let seen: { dir: number; file: number; text: string } | null = null;
    const fake = fakeDocker({
      other: (args) => {
        if (args[0] === 'run' && args.includes('--rm')) {
          const dir = mountedAt(args, '/probe');
          seen = { dir: statSync(dir).mode & 0o777, file: statSync(path.join(dir, 'probe.mjs')).mode & 0o777, text: readFileSync(path.join(dir, 'probe.mjs'), 'utf8') };
        }
        return undefined;
      },
    });
    const { executor, job, workDir } = await setup('demo-shop/rev-1-missing-httponly', fake);
    await executor.execute(job, makeContext().ctx);
    expect(seen).toEqual({ dir: 0o755, file: 0o644, text: PROBE_SOURCE });
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('fails the job, with no containers started, when the probe cannot be prepared', async () => {
    const snapshotDir = tempDir();
    const workDir = path.join(tempDir(), 'work');
    const snapshotId = await snapshotOf(snapshotDir, 'demo-shop/rev-1-missing-httponly');
    const fake = fakeDocker();
    const executor = createDockerExecutor({ docker: DOCKER, snapshotDir, workDir, probeDir: path.join(tempDir(), 'missing'), sourceReviewer: null, run: fake.run });
    const job = makeJob({ repository: REPOSITORY, commitSha: COMMIT, snapshotId, checks: ALL });
    job.mode = 'live';
    await expect(executor.execute(job, makeContext().ctx)).rejects.toMatchObject({ code: 'runtime_unavailable' });
    expect(fake.calls.some((c) => c.args[0] === 'run')).toBe(false);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('maps fake probe output to fail and pass', async () => {
    const failing = await setup();
    const failed = await failing.executor.execute(failing.job, makeContext().ctx);
    expect(failed[0]?.outcome).toBe('fail');
    expect(failed[1]?.outcome).toBe('flagged');

    const passing = await setup('demo-shop/rev-2-httponly-set', fakeDocker({ probe: { code: 0, stdout: `${probeLine(true)}\n`, stderr: '' } }));
    const passed = await passing.executor.execute(passing.job, makeContext().ctx);
    expect(passed[0]?.outcome).toBe('pass');
    expect(passed[1]?.outcome).toBe('nothing_flagged');
  });

  it('probe garbage -> error, with cleanup', async () => {
    const { executor, job, fake, workDir } = await setup('demo-shop/rev-1-missing-httponly', fakeDocker({ probe: { code: 0, stdout: 'Set-Cookie: sid=abc\n{"reachable":', stderr: '' } }));
    const results = await executor.execute(job, makeContext().ctx);
    results.forEach(expectValidResult);
    expect(results[0]?.outcome).toBe('error');
    expect(results[0]?.reason).not.toContain('sid=abc');
    expectCleanup(fake.calls);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('probe says unreachable -> error with exit code and log tail, with cleanup', async () => {
    const unreachable = JSON.stringify({ reachable: false, signIn: null, error: 'no HTTP response within 4000 ms' });
    const { executor, job, fake } = await setup('demo-shop/rev-3-does-not-start', fakeDocker({ probe: { code: 0, stdout: `${unreachable}\n`, stderr: '' } }));
    const results = await executor.execute(job, makeContext().ctx);
    results.forEach(expectValidResult);
    expect(results[0]?.outcome).toBe('error');
    expect(results[0]?.reason).toContain('exited with code 1');
    expect(results[0]?.reason).toContain('config/settings.json');
    expect(results[0]?.reason).toContain('within 4 seconds');
    expectCleanup(fake.calls);
  });

  it('abort during the probe -> rejects, and cleanup still happens', async () => {
    const controller = new AbortController();
    const fake = fakeDocker({ probe: 'hang', onProbe: () => setTimeout(() => controller.abort(new Error('stopped')), 10) });
    const { executor, job, workDir } = await setup('demo-shop/rev-1-missing-httponly', fake);
    await expect(executor.execute(job, makeContext(controller.signal).ctx)).rejects.toThrow('stopped');
    expectCleanup(fake.calls);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('docker version failing -> runtime_unavailable', async () => {
    for (const version of [{ code: 1, stdout: '', stderr: 'Cannot connect to the daemon' }, 'throw' as const]) {
      const { executor, job, fake } = await setup('demo-shop/rev-1-missing-httponly', fakeDocker({ version }));
      const err = await executor.execute(job, makeContext().ctx).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(JobFailure);
      expect((err as JobFailure).code).toBe('runtime_unavailable');
      expect(runCalls(fake.calls)).toEqual([]);
    }
  });

  it('missing runtime image -> runtime_unavailable naming the operator', async () => {
    const { executor, job } = await setup('demo-shop/rev-1-missing-httponly', fakeDocker({ image: { code: 1, stdout: '', stderr: 'No such image' } }));
    const err = await executor.execute(job, makeContext().ctx).catch((e: unknown) => e);
    expect((err as JobFailure).code).toBe('runtime_unavailable');
    expect((err as JobFailure).message).toContain('operator');
  });

  it('missing snapshot -> snapshot_missing, nothing started', async () => {
    const { executor, job, fake } = await setup();
    job.source = { ...job.source, snapshot_id: 'e'.repeat(64) };
    const err = await executor.execute(job, makeContext().ctx).catch((e: unknown) => e);
    expect((err as JobFailure).code).toBe('snapshot_missing');
    expect(runCalls(fake.calls)).toEqual([]);
  });

  it('unsupported stack -> unsupported, no container started', async () => {
    const { executor, job, fake } = await setup('demo-notes/rev-1-python');
    const results = await executor.execute(job, makeContext().ctx);
    results.forEach(expectValidResult);
    expect(results[0]?.outcome).toBe('unsupported');
    expect(results[1]?.outcome).toBe('unsupported');
    expect(runCalls(fake.calls)).toEqual([]);
  });

  it('looks for committed secrets in an app that it cannot start, without a container', async () => {
    const { executor, job, fake } = await setup('demo-notes/rev-2-export-password');
    const results = await executor.execute({ ...job, checks: [{ ...CHECK_COMMITTED_SECRETS }] }, makeContext().ctx);
    results.forEach(expectValidResult);
    expect(results[0]).toMatchObject({ check: CHECK_COMMITTED_SECRETS, outcome: 'flagged', coverage: { complete: true } });
    expect(results[0]!.observations).toHaveLength(1);
    expect(runCalls(fake.calls)).toEqual([]);
  });

  it('reviewer null -> error with the configured reason', async () => {
    const { executor, job } = await setup();
    const results = await executor.execute(job, makeContext().ctx);
    expect(results[2]).toMatchObject({ outcome: 'error', reason: 'No local model is configured for the lab, so this check did not run.' });
  });

  it('passes the reviewer result through, with files and omissions', async () => {
    let seen: SourceReviewInput | null = null;
    const reviewed: CheckResultV1 = {
      check: CHECK_MODEL_SOURCE_REVIEW,
      kind: 'source_review',
      outcome: 'nothing_flagged',
      summary: 'Nothing flagged by the local model.',
      reason: null,
      observations: [],
      duration_ms: 5,
    };
    const { executor, job } = await setup('demo-shop/rev-1-missing-httponly', fakeDocker(), async (input) => {
      seen = input;
      return reviewed;
    });
    const results = await executor.execute(job, makeContext().ctx);
    expect(results[2]).toEqual(reviewed);
    expect(seen!.files.map((f) => f.path)).toEqual(['README.md', 'package.json', 'server.js']);
    expect(seen!.check).toEqual(CHECK_MODEL_SOURCE_REVIEW);
    // Without it, a line would have the same fingerprint in every project.
    expect(seen!.project).toBe(job.subject.project_ref);
  });

  it('a reviewer that throws -> error with a generic reason', async () => {
    const { executor, job } = await setup('demo-shop/rev-1-missing-httponly', fakeDocker(), async () => {
      throw new Error('model said something secret');
    });
    const results = await executor.execute(job, makeContext().ctx);
    expectValidResult(results[2]!);
    expect(results[2]?.outcome).toBe('error');
    expect(results[2]?.reason).not.toContain('secret');
  });

  it('regression: a reviewer result with the wrong kind or outcome -> error', async () => {
    const wrong: CheckResultV1[] = [
      {
        check: CHECK_MODEL_SOURCE_REVIEW,
        kind: 'assertion',
        outcome: 'pass',
        summary: 'All good.',
        reason: null,
        observations: [
          {
            key: 'k',
            title: 't',
            status: 'satisfied',
            severity: 'low',
            expected: 'e',
            observed: 'o',
            location: { type: 'scenario', scenario: 's@1', step: null },
            remediation: null,
            evidence: [],
          },
        ],
        duration_ms: 1,
      },
      { check: CHECK_MODEL_SOURCE_REVIEW, kind: 'source_review', outcome: 'skipped', summary: 'Skipped.', reason: 'Because.', observations: [], duration_ms: 1 },
      { check: CHECK_MODEL_SOURCE_REVIEW, kind: 'assertion', outcome: 'error', summary: 'x', reason: 'y', observations: [], duration_ms: 1 },
    ];
    for (const result of wrong) {
      const { executor, job } = await setup('demo-shop/rev-1-missing-httponly', fakeDocker(), async () => result);
      const results = await executor.execute(job, makeContext().ctx);
      expectValidResult(results[2]!);
      expect(results[2]).toMatchObject({ kind: 'source_review', outcome: 'error', reason: 'The model source review returned a result the lab could not accept.' });
    }
    const errorResult: CheckResultV1 = { check: CHECK_MODEL_SOURCE_REVIEW, kind: 'source_review', outcome: 'error', summary: 'x', reason: 'model timed out', observations: [], duration_ms: 1 };
    const { executor, job } = await setup('demo-shop/rev-1-missing-httponly', fakeDocker(), async () => errorResult);
    expect((await executor.execute(job, makeContext().ctx))[2]).toEqual(errorResult);
  });

  it('regression: an ordinary error inside the session-cookie check -> that check errors, the job goes on', async () => {
    const fake = fakeDocker({
      other: (args) => {
        if (args[0] === 'network' && args[1] === 'create') throw new Error('spawn failed: secret detail');
        return undefined;
      },
    });
    const { executor, job, workDir } = await setup('demo-shop/rev-1-missing-httponly', fake);
    const results = await executor.execute(job, makeContext().ctx);
    results.forEach(expectValidResult);
    expect(results[0]).toMatchObject({ kind: 'assertion', outcome: 'error', reason: 'The check failed inside the lab before it produced a result.' });
    expect(JSON.stringify(results[0])).not.toContain('secret detail');
    expect(results[1]?.outcome).toBe('flagged');
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('regression: the probe run throwing -> error, with cleanup', async () => {
    const fake = fakeDocker({
      other: (args) => {
        if (args[0] === 'run' && args.includes('--rm')) throw new Error('boom');
        return undefined;
      },
    });
    const { executor, job } = await setup('demo-shop/rev-1-missing-httponly', fake);
    const results = await executor.execute(job, makeContext().ctx);
    expect(results[0]?.outcome).toBe('error');
    expect(fake.calls.filter((c) => c.args[0] === 'rm').length).toBeGreaterThanOrEqual(2);
  });

  it('regression: reading the source failing -> the source checks error, the job goes on', async () => {
    const { executor, job, workDir } = await setup('demo-shop/rev-1-missing-httponly', fakeDocker(), async () => {
      throw new Error('unreachable');
    });
    // The source tree vanishes right before the first source check reads it, so readSourceFiles throws.
    const results = await executor.execute(job, {
      ...makeContext().ctx,
      onProgress(p) {
        if (p.phase === 'running cookie-flags-source') {
          const [jobDir] = readdirSync(workDir);
          rmSync(path.join(workDir, jobDir!, 'src'), { recursive: true, force: true });
        }
      },
    });
    results.forEach(expectValidResult);
    expect(results[0]?.outcome).toBe('fail');
    expect(results[1]).toMatchObject({ kind: 'source_review', outcome: 'error', reason: 'The check failed inside the lab before it produced a result.' });
    expect(results[2]).toMatchObject({ kind: 'source_review', outcome: 'error' });
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('regression: a reviewer that never settles does not keep an aborted job (or its directory) alive', async () => {
    const controller = new AbortController();
    const { executor, job, workDir } = await setup('demo-shop/rev-1-missing-httponly', fakeDocker(), () => {
      setTimeout(() => controller.abort(new Error('stopped')), 10);
      return new Promise<CheckResultV1>(() => {});
    });
    await expect(executor.execute(job, makeContext(controller.signal).ctx)).rejects.toThrow('stopped');
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('regression: after cleanup, removes anything still carrying the job label', async () => {
    let suffix = '';
    const fake = fakeDocker({
      other: (args) => {
        if (args[0] === 'network' && args[1] === 'create') suffix = args.find((a) => a.startsWith('bug-finder-job='))!.split('=')[1]!;
        if (args[0] === 'ps') return { code: 0, stdout: 'aaaaaaaaaaaa\nnot an id\nbbbbbbbbbbbb\n', stderr: '' };
        if (args[0] === 'network' && args[1] === 'ls') return { code: 0, stdout: 'cccccccccccc\n', stderr: '' };
        if (args[0] === 'network' && args[1] === 'rm' && args[2] === 'cccccccccccc') return { code: 1, stdout: '', stderr: 'in use' };
        return undefined;
      },
    });
    const { executor, job } = await setup('demo-shop/rev-1-missing-httponly', fake);
    await executor.execute(job, makeContext().ctx);
    const { appName, probeName, network } = names(fake.calls);
    const after = fake.calls.slice(fake.calls.findIndex((c) => c.args[0] === 'rm')).map((c) => c.args);
    expect(after).toEqual([
      ['rm', '-f', appName],
      ['rm', '-f', probeName],
      ['network', 'rm', network],
      ['ps', '-aq', '--filter', `label=bug-finder-job=${suffix}`],
      ['rm', '-f', 'aaaaaaaaaaaa', 'bbbbbbbbbbbb'],
      ['network', 'ls', '-q', '--filter', `label=bug-finder-job=${suffix}`],
      ['network', 'rm', 'cccccccccccc'],
      ['network', 'ls', '-q', '--filter', `label=bug-finder-job=${suffix}`],
      ['network', 'rm', 'cccccccccccc'],
      // Listed again to confirm they are gone.
      ['ps', '-aq', '--filter', `label=bug-finder-job=${suffix}`],
      ['network', 'ls', '-q', '--filter', `label=bug-finder-job=${suffix}`],
    ]);
    expect(suffix).toMatch(/^[0-9a-f]{12}$/);
    for (const call of fake.calls.slice(-8)) expect(call.hadSignal).toBe(false);
  });

  it('sweepLabLeftovers removes this worker\'s and old unowned containers and networks, confirms, and never throws', async () => {
    const calls: string[][] = [];
    const removed = { containers: false, networks: false, unowned: false };
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString().replace('Z', '123456Z');
    const run: DockerRun = async (args) => {
      calls.push(args);
      if (args[0] === 'rm') removed.containers = true;
      if (args[0] === 'network' && args[1] === 'rm') removed[args[2]!.startsWith('d') ? 'unowned' : 'networks'] = true;
      // Unowned: one from long ago, one that an older worker may be using now, and one of unknown age.
      if (args[0] === 'network' && args[1] === 'inspect') return { code: 1, stdout: `${'d'.repeat(64)} "${hoursAgo(3)}"\n${'e'.repeat(64)} "${hoursAgo(1)}"\n${'f'.repeat(64)} null\n`, stderr: 'No such network' };
      // Another worker's container is never removed, and stays listed.
      if (args[0] === 'ps') return { code: 0, stdout: `${removed.containers ? '' : `${'a'.repeat(64)} ${OWNER}\n`}${'b'.repeat(64)} someone-else\n`, stderr: '' };
      if (args[0] === 'network' && args[1] === 'ls') return { code: 0, stdout: `${removed.networks ? '' : `${'c'.repeat(64)} ${OWNER}\n`}${removed.unowned ? '' : `${'d'.repeat(64)} \n`}${'e'.repeat(64)} \n${'f'.repeat(64)} \n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const outcome = await sweepLabLeftovers(run, OWNER);
    expect(outcome).toEqual({ found: { containers: 1, networks: 2 }, removed: { containers: 1, networks: 2 }, confirmed: true, answered: true });
    const format = ['--format', '{{.ID}} {{.Label "bug-finder-worker"}}'];
    expect(calls).toEqual([
      ['ps', '-a', '--no-trunc', '--filter', 'label=bug-finder-lab=1', ...format],
      ['rm', '-f', 'a'.repeat(64)],
      ['network', 'ls', '--no-trunc', '--filter', 'label=bug-finder-lab=1', ...format],
      ['network', 'rm', 'c'.repeat(64)],
      ['ps', '-a', '--no-trunc', '--filter', 'label=bug-finder-lab=1', ...format],
      ['network', 'ls', '--no-trunc', '--filter', 'label=bug-finder-lab=1', ...format],
      // Then the unowned ones, by age.
      ['ps', '-a', '--no-trunc', '--filter', 'label=bug-finder-lab=1', ...format],
      ['network', 'ls', '--no-trunc', '--filter', 'label=bug-finder-lab=1', ...format],
      ['network', 'inspect', '--format', '{{.Id}} {{json .Created}}', 'd'.repeat(64), 'e'.repeat(64), 'f'.repeat(64)],
      ['network', 'rm', 'd'.repeat(64)],
      ['network', 'ls', '--no-trunc', '--filter', 'label=bug-finder-lab=1', ...format],
    ]);

    const empty: string[][] = [];
    expect(
      await sweepLabLeftovers(async (args) => {
        empty.push(args);
        return { code: 0, stdout: '', stderr: '' };
      }, OWNER),
    ).toEqual({ found: { containers: 0, networks: 0 }, removed: { containers: 0, networks: 0 }, confirmed: true, answered: true });
    expect(empty.map((a) => a[0])).toEqual(['ps', 'network', 'ps', 'network', 'ps', 'network']);

    await expect(
      sweepLabLeftovers(async () => {
        throw new Error('daemon down');
      }, OWNER),
    ).resolves.toEqual({ found: { containers: 0, networks: 0 }, removed: { containers: 0, networks: 0 }, confirmed: false, answered: false });
  });
});

describe('docker executor: generated input not in captured output', () => {
  interface Plan {
    signIn: { path: string; usernameField: string; passwordField: string } | null;
    submissions: Array<{ path: string; fields: Record<string, string>; accepted?: unknown }>;
  }

  /** A container CLI whose probe reads the plan the lab wrote, and whose app "printed" `appOutput(plan)`. */
  function inputDocker(appOutput: (plan: Plan, password: string) => string, probeStatus = 303) {
    let plan: Plan | null = null;
    let password = '';
    const fake = fakeDocker({
      other: (args) => {
        if (args[0] === 'run' && args.includes('-d')) {
          password = args.find((a) => a.startsWith('LAB_SYNTHETIC_PASSWORD='))!.slice('LAB_SYNTHETIC_PASSWORD='.length);
          return undefined;
        }
        if (args[0] === 'run' && args.includes('--rm')) {
          const dir = mountedAt(args, '/probe');
          plan = JSON.parse(readFileSync(path.join(dir, 'inputs.json'), 'utf8')) as Plan;
          const line = { reachable: true, signIn: { status: 302, cookieCount: 1 }, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 }, submissions: plan.submissions.map(() => ({ status: probeStatus, accepted: probeStatus < 400 })), error: null };
          return { code: 0, stdout: `${JSON.stringify(line)}\n`, stderr: '' };
        }
        if (args[0] === 'logs') return { code: 0, stdout: appOutput(plan!, password), stderr: '' };
        return undefined;
      },
    });
    return { ...fake, plan: () => plan };
  }

  async function setupInputs(revisionDir: string, fake: ReturnType<typeof fakeDocker>, writers = fakeWriters().writers) {
    const snapshotDir = tempDir();
    const workDir = path.join(tempDir(), 'work');
    const snapshotId = await snapshotOf(snapshotDir, revisionDir);
    const probeDir = path.join(tempDir(), 'lab-probe');
    mkdirSync(probeDir);
    writeFileSync(path.join(probeDir, 'probe.mjs'), PROBE_SOURCE);
    const executor = createDockerExecutor({ docker: DOCKER, snapshotDir, workDir, probeDir, sourceReviewer: null, trafficWriters: writers, run: fake.run });
    const job = makeJob({ repository: REPOSITORY, commitSha: COMMIT, snapshotId, checks: [CHECK_INPUT_NOT_LOGGED] });
    job.mode = 'live';
    return { executor, job, workDir };
  }

  it('hands the probe the plan, reads the app output, fails what leaked, and cleans up', async () => {
    const fake = inputDocker((plan, password) =>
      [`POST /login username=u&password=${password}`, ...plan.submissions.map((s) => `saved ${JSON.stringify(s.fields)}`)].join('\n'),
    );
    const { executor, job, workDir } = await setupInputs('team-notes/rev-1-logs-input', fake);
    const [result] = await executor.execute(job, makeContext().ctx);
    expectValidResult(result!);
    expect(result?.outcome).toBe('fail');
    expect(result?.observations.map((o) => o.status)).toEqual(['violated', 'violated', 'violated']);

    const plan = fake.plan()!;
    expect(plan.signIn).toEqual({ path: '/login', usernameField: 'username', passwordField: 'password' });
    expect(plan.submissions).toHaveLength(4);
    // The probe compares each answer with the one that bugfinder.json declares.
    expect(plan.submissions.every((s) => JSON.stringify(s.accepted) === '{"status":303,"location":"/"}')).toBe(true);
    const probe = runCalls(fake.calls).find((c) => c.args.includes('--rm'))!;
    expect(probe.args.slice(-6)).toEqual([DOCKER.runtimeImage, 'node', '/probe/probe.mjs', 'http://app:8080', '--inputs', '/probe/inputs.json']);
    for (const call of runCalls(fake.calls)) {
      for (const seq of HARDENING) expect(hasSequence(call.args, seq), `${seq.join(' ')} in ${call.args.join(' ')}`).toBe(true);
    }
    const { appName } = names(fake.calls);
    expect(fake.calls.some((c) => c.args.join(' ') === `logs ${appName}`)).toBe(true);
    expectCleanup(fake.calls);
    expect(readdirSync(workDir)).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/bfm-[0-9a-f]{16}/);
  });

  it('reports the calls of the traffic writers and of the source review as model usage of the job', async () => {
    const model = { baseUrl: 'http://model.example.com/v1', apiKey: null, name: 'main-model', contextTokens: 100_000, maxOutputTokens: null, timeoutMs: 5000 };
    const answer = (content: string) =>
      (async () => Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 10 } })) as unknown as typeof fetch;
    const usageOf = async (executor: ReturnType<typeof createDockerExecutor>, job: ReturnType<typeof makeJob>) => {
      let usage: ModelUsageV1[] | undefined;
      await executor.execute(job, { ...makeContext().ctx, onModelUsage: (u) => (usage = u) });
      return usage;
    };

    const writers = createTrafficWriters(model, ['main-model', 'other-model'], { fetch: answer('A note') });
    const inputs = await setupInputs('team-notes/rev-2-quiet-logs', inputDocker(() => 'listening\n'), writers);
    expect(await usageOf(inputs.executor, inputs.job)).toEqual([
      expect.objectContaining({ model: 'main-model', context_tokens: 100_000, calls: 4, total_tokens: 440, in_flight: null }),
      expect.objectContaining({ model: 'other-model', context_tokens: null, calls: 4, total_tokens: 440 }),
    ]);

    const reviewer = createModelSourceReviewer({ model: createModelClient(model, { fetch: answer('{"findings":[]}') }) });
    const review = await setup(undefined, undefined, reviewer);
    const usage = await usageOf(review.executor, review.job);
    expect(usage).toEqual([expect.objectContaining({ model: 'main-model', context_tokens: 100_000, largest_prompt_tokens: 100, in_flight: null })]);
    expect(usage![0]!.calls).toBeGreaterThan(0);
  });

  it('passes when the app output holds none of it', async () => {
    const fake = inputDocker(() => 'listening\nsaved note { id: 1, bodyLength: 30 }\n');
    const { executor, job } = await setupInputs('team-notes/rev-2-quiet-logs', fake);
    const [result] = await executor.execute(job, makeContext().ctx);
    expectValidResult(result!);
    expect(result?.outcome).toBe('pass');
  });

  it('has no verdict when the declared route refuses the posts', async () => {
    const fake = inputDocker(() => 'listening\n', 404);
    const { executor, job } = await setupInputs('team-notes/rev-2-quiet-logs', fake);
    const [result] = await executor.execute(job, makeContext().ctx);
    expect(result?.outcome).toBe('error');
    expect(result?.reason).toContain('answered HTTP 404');
    expectCleanup(fake.calls);
  });

  it('starts no container when the repository declares no inputs, or no model is configured', async () => {
    const noManifest = fakeDocker();
    const first = await setupInputs('demo-shop/rev-2-httponly-set', noManifest);
    const [unsupported] = await first.executor.execute(first.job, makeContext().ctx);
    expect(unsupported?.outcome).toBe('unsupported');
    expect(runCalls(noManifest.calls)).toHaveLength(0);

    const noModels = fakeDocker();
    const second = await setupInputs('team-notes/rev-1-logs-input', noModels, []);
    const [skipped] = await second.executor.execute(second.job, makeContext().ctx);
    expect(skipped?.outcome).toBe('skipped');
    expect(runCalls(noModels.calls)).toHaveLength(0);
  });
});
