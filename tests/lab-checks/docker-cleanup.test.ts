import { chmodSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import type { CheckRef } from '../../src/lab/contract.ts';
import { createDockerExecutor, dockerVersionSupported, removeInScope } from '../../src/lab/executors/docker.ts';
import type { DockerExecutor, DockerRun, DockerRunResult } from '../../src/lab/executors/docker.ts';
import { JobFailure } from '../../src/lab/ports.ts';
import { expectValidResult, makeContext, makeJob } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';
import { makeTempDirs, mountedAt, ok, PROBE_PASS_LINE, stateDocker, TEST_DOCKER, writeProbeDir, writeSnapshot } from './docker-fakes.ts';

const OWNER = 'ownerkey-tests';
const temps = makeTempDirs();
const executors: DockerExecutor[] = [];
afterEach(() => {
  for (const executor of executors.splice(0)) executor.close();
  temps.cleanup();
});

async function setup(run: DockerRun, options: { checks?: CheckRef[]; revision?: string; cleanupRetryMs?: number; abortRecheckMs?: number; held?: () => boolean } = {}) {
  const snapshotDir = temps.make();
  const workDir = path.join(temps.make(), 'work');
  const snapshotId = await writeSnapshot(snapshotDir, options.revision ?? 'demo-shop/rev-2-httponly-set');
  const executor = createDockerExecutor({
    docker: TEST_DOCKER,
    snapshotDir,
    workDir,
    probeDir: writeProbeDir(temps.make()),
    sourceReviewer: null,
    trafficWriters: fakeWriters().writers,
    run,
    owner: OWNER,
    cleanupRetryMs: options.cleanupRetryMs ?? 60_000,
    ...(options.held ? { held: options.held } : {}),
    ...(options.abortRecheckMs !== undefined ? { abortRecheckMs: options.abortRecheckMs } : {}),
  });
  executors.push(executor);
  const job = makeJob({ repository: 'example-org/shop-app', commitSha: 'a'.repeat(40), snapshotId, checks: options.checks ?? [CHECK_SESSION_COOKIE_HTTPONLY] });
  job.mode = 'live';
  return { executor, job, workDir };
}

describe('docker executor: cleanup is confirmed, not assumed', () => {
  it('keeps same-owner same-job resources without the exact lab label during cleanup and strays', async () => {
    let suffix = '';
    const docker = stateDocker((args) => {
      if (args[0] === 'create') {
        suffix = args.find((arg) => arg.startsWith('bug-finder-job='))!.split('=')[1]!;
        const foreign = { 'bug-finder-worker': OWNER, 'bug-finder-job': suffix };
        docker.containers.set('aaaaaaaaaaaa', foreign);
        docker.networks.set('bbbbbbbbbbbb', foreign);
        docker.containers.set('cccccccccccc', { ...foreign, 'bug-finder-lab': '0' });
        docker.networks.set('dddddddddddd', { ...foreign, 'bug-finder-lab': '0' });
      }
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    expect((await executor.execute(job, makeContext().ctx))[0]?.outcome).toBe('pass');
    await executor.lookForStrays();
    await executor.retryCleanup();
    expect([...docker.containers.keys()].sort()).toEqual(['aaaaaaaaaaaa', 'cccccccccccc']);
    expect([...docker.networks.keys()].sort()).toEqual(['bbbbbbbbbbbb', 'dddddddddddd']);
    const scopedLists = docker.calls.filter((args) => args.includes(`label=bug-finder-job=${suffix}`));
    expect(scopedLists.length).toBeGreaterThan(0);
    expect(scopedLists.every((args) => args.includes('label=bug-finder-lab=1'))).toBe(true);
    const strayLists = docker.calls.filter((args) => args.includes(`label=bug-finder-worker=${OWNER}`));
    expect(strayLists.length).toBeGreaterThan(0);
    expect(strayLists.every((args) => args.includes('label=bug-finder-lab=1'))).toBe(true);
    expect(executor.readiness().ok).toBe(true);
  });
  it.each(['ps', 'network'])('fails closed on an unterminated owner listing from %s', async (kind) => {
    const docker = stateDocker((args) =>
      (kind === 'ps' ? args[0] === 'ps' : args[0] === 'network' && args[1] === 'ls')
        ? ok('aaaaaaaaaaaa ownerkey-test') : undefined);
    const owned = { 'bug-finder-lab': '1', 'bug-finder-worker': OWNER, 'bug-finder-job': 'abcdefabcdef' };
    docker.containers.set('aaaaaaaaaaaa', owned);
    docker.networks.set('bbbbbbbbbbbb', owned);
    const { executor } = await setup(docker.run);
    expect((await executor.recoverLeftovers()).docker).toMatchObject({ confirmed: false, answered: false });
    expect(executor.readiness().ok).toBe(false);
    expect(docker.calls.some((args) => args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm'))).toBe(false);
    expect(docker.containers.has('aaaaaaaaaaaa')).toBe(true);
    expect(docker.networks.has('bbbbbbbbbbbb')).toBe(true);
  });

  it.each(['ps', 'network'])('fails closed on an unterminated ID-only listing from %s', async (kind) => {
    const docker = stateDocker((args) =>
      (kind === 'ps' ? args[0] === 'ps' : args[0] === 'network' && args[1] === 'ls')
        ? ok('aaaaaaaaaaaa') : undefined);
    docker.containers.set('aaaaaaaaaaaa', { 'bug-finder-lab': '1' });
    docker.networks.set('bbbbbbbbbbbb', { 'bug-finder-lab': '1' });
    const result = await removeInScope(docker.run, { label: 'bug-finder-lab=1' });
    expect(result).toMatchObject({ confirmed: false, answered: false });
    expect(docker.calls.some((args) => args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm'))).toBe(false);
    expect(docker.containers.has('aaaaaaaaaaaa')).toBe(true);
    expect(docker.networks.has('bbbbbbbbbbbb')).toBe(true);
  });

  it('accepts newline-terminated owner and ID-only listings and confirms cleanup', async () => {
    const ownerDocker = stateDocker();
    const owned = { 'bug-finder-lab': '1', 'bug-finder-worker': OWNER, 'bug-finder-job': 'abcdefabcdef' };
    ownerDocker.containers.set('aaaaaaaaaaaa', owned);
    ownerDocker.networks.set('bbbbbbbbbbbb', owned);
    const { executor } = await setup(ownerDocker.run);
    expect((await executor.recoverLeftovers()).docker).toMatchObject({ confirmed: true, answered: true });
    expect(executor.readiness().ok).toBe(true);
    expect(ownerDocker.containers.size).toBe(0);
    expect(ownerDocker.networks.size).toBe(0);

    const idDocker = stateDocker();
    idDocker.containers.set('aaaaaaaaaaaa', { 'bug-finder-lab': '1' });
    idDocker.networks.set('bbbbbbbbbbbb', { 'bug-finder-lab': '1' });
    expect(await removeInScope(idDocker.run, { label: 'bug-finder-lab=1' })).toMatchObject({ confirmed: true, answered: true });
    expect(idDocker.containers.size).toBe(0);
    expect(idDocker.networks.size).toBe(0);
  });

  it.each(['bad-id\n', 'aaaaaaaaaaaa\nbroken\n'])('rejects malformed unowned listing %j', async (stdout) => {
    const docker = stateDocker((args) => args[0] === 'ps' ? ok(stdout) : undefined);
    const result = await removeInScope(docker.run, { label: 'bug-finder-lab=1' });
    expect(result).toMatchObject({ confirmed: false, answered: false });
    expect(docker.calls.some((args) => args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm'))).toBe(false);
  });

  it.each([{ ...ok('bad\n'), cutOff: true }, ok('abcdefabcdef\nbad\n')])('fails closed on an invalid stray listing %#', async (invalid) => {
    let broken = false;
    const docker = stateDocker((args) => broken && args[0] === 'ps' ? invalid : undefined);
    const { executor } = await setup(docker.run);
    await executor.recoverLeftovers();
    const owned = { 'bug-finder-lab': '1', 'bug-finder-worker': OWNER, 'bug-finder-job': 'abcdefabcdef' };
    docker.containers.set('aaaaaaaaaaaa', owned);
    broken = true;
    await executor.lookForStrays();
    expect(executor.readiness().ok).toBe(false);
    expect(docker.containers.has('aaaaaaaaaaaa')).toBe(true);
    expect(docker.calls.some((args) => args[0] === 'rm')).toBe(false);
  });
  it.each([
    ['container cutoff', 'ps', { code: 0, stdout: '', stderr: '', cutOff: true }],
    ['container malformed', 'ps', { code: 0, stdout: 'not-an-id ownerkey-tests\n', stderr: '' }],
    ['network cutoff', 'network', { code: 0, stdout: '', stderr: '', cutOff: true }],
    ['network malformed', 'network', { code: 0, stdout: 'aaaaaaaaaaaa ownerkey-tests\nbroken\n', stderr: '' }],
  ])('fails closed before any removal on %s listing', async (_label, kind, invalid) => {
    const docker = stateDocker((args) =>
      (kind === 'ps' ? args[0] === 'ps' : args[0] === 'network' && args[1] === 'ls') ? invalid : undefined);
    const owned = { 'bug-finder-lab': '1', 'bug-finder-worker': OWNER, 'bug-finder-job': 'abcdefabcdef' };
    docker.containers.set('aaaaaaaaaaaa', owned);
    docker.networks.set('bbbbbbbbbbbb', owned);
    const { executor } = await setup(docker.run);
    expect((await executor.recoverLeftovers()).docker.confirmed).toBe(false);
    expect(executor.readiness().ok).toBe(false);
    expect(docker.calls.some((args) => args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm'))).toBe(false);
    expect(docker.containers.has('aaaaaaaaaaaa')).toBe(true);
    expect(docker.networks.has('bbbbbbbbbbbb')).toBe(true);
  });

  it.each(['ps', 'network'])('issues no further cleanup command after close during the %s listing', async (kind) => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const beginning = new Promise<void>((resolve) => { started = resolve; });
    const docker = stateDocker(async (args) => {
      if (kind === 'ps' ? args[0] === 'ps' : args[0] === 'network' && args[1] === 'ls') { started(); await gate; }
      return undefined;
    });
    const owned = { 'bug-finder-lab': '1', 'bug-finder-worker': OWNER, 'bug-finder-job': 'abcdefabcdef' };
    docker.containers.set('aaaaaaaaaaaa', owned);
    docker.networks.set('bbbbbbbbbbbb', owned);
    const { executor } = await setup(docker.run);
    const recovering = executor.recoverLeftovers();
    await beginning;
    executor.close();
    const before = docker.calls.length;
    release();
    expect((await recovering).docker.confirmed).toBe(false);
    await executor.retryCleanup();
    await executor.lookForStrays();
    expect(docker.calls).toHaveLength(before);
    expect(docker.containers.has('aaaaaaaaaaaa')).toBe(true);
    expect(docker.networks.has('bbbbbbbbbbbb')).toBe(true);
    expect(executor.readiness().ok).toBe(false);
  });
  it('does not start new job work when closed during runtime discovery', async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const beginning = new Promise<void>((resolve) => { started = resolve; });
    const docker = stateDocker(async (args) => {
      if (args[0] === 'version') { started(); await gate; }
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run, { checks: [CHECK_COOKIE_FLAGS_SOURCE] });
    const running = executor.execute(job, makeContext().ctx);
    const finished = running.catch((err: unknown) => err);
    await beginning;
    executor.close();
    release();
    expect(await finished).toBeInstanceOf(Error);
    expect(() => readdirSync(workDir)).toThrow();
    expect(docker.calls.some((args) => args[0] === 'run')).toBe(false);
  });

  it('never removes any resources during uncertain creation, even on retries and stray sweeps', async () => {
    const docker = stateDocker((args) => args[0] === 'network' && args[1] === 'create'
      ? { code: 1, stdout: '', stderr: 'connection lost' } : undefined);
    const { executor, job, workDir } = await setup(docker.run);
    await executor.execute(job, makeContext().ctx);
    const owned = { 'bug-finder-lab': '1', 'bug-finder-worker': OWNER, 'bug-finder-job': 'abcdefabcdef' };
    docker.containers.set('aaaaaaaaaaaa', owned);
    docker.networks.set('bbbbbbbbbbbb', owned);
    await executor.retryCleanup();
    await executor.lookForStrays();
    await executor.recoverLeftovers();
    expect(docker.calls.filter((args) => args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm'))).toEqual([]);
    expect(docker.containers.has('aaaaaaaaaaaa')).toBe(true);
    expect(docker.networks.has('bbbbbbbbbbbb')).toBe(true);
    expect(readdirSync(workDir)).toHaveLength(1);
    expect(executor.readiness().ok).toBe(false);
  });
  it('shares cleanup when retry overlaps a successful check cleanup', async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const beginning = new Promise<void>((resolve) => { started = resolve; });
    let delayed = false;
    const docker = stateDocker(async (args) => {
      if (args[0] === 'ps' && args.some((arg) => arg.startsWith('label=bug-finder-job=')) && !delayed) {
        delayed = true;
        started();
        await gate;
      }
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    const execution = executor.execute(job, makeContext().ctx);
    await beginning;
    const retry = executor.retryCleanup();
    release();
    await retry;
    expect((await execution)[0]?.outcome).toBe('pass');
    expect(docker.calls.filter((args) => args[0] === 'rm')).toHaveLength(1);
    expect(docker.calls.filter((args) => args[0] === 'network' && args[1] === 'rm')).toHaveLength(1);
    expect(executor.readiness().ok).toBe(true);
  });

  it('starts ready, and stays ready after a cleanup Docker confirmed', async () => {
    const meanwhile: boolean[] = [];
    const docker = stateDocker((args) => void (args[0] === 'rm' && meanwhile.push(executor.readiness().ok)));
    const { executor, job } = await setup(docker.run);
    expect(executor.readiness().ok).toBe(false); // Startup must be checked first.
    const [result] = await executor.execute(job, makeContext().ctx);
    expect(result?.outcome).toBe('pass');
    // Admission is blocked while cleanup is in progress.
    expect(meanwhile).toEqual([false]);
    expect(docker.containers.size).toBe(0);
    expect(docker.networks.size).toBe(0);
    expect(executor.readiness()).toEqual({ ok: true, detail: null });
  });

  it('regression: Docker stops answering during cleanup -> not ready, until a retry confirms nothing is left', async () => {
    let down = false;
    const docker = stateDocker((args) => {
      if (args[0] === 'logs' && docker.isProbe(args.at(-1)!)) {
        down = true; // The daemon goes away after the probe answers.
        return ok(`${PROBE_PASS_LINE}\n`);
      }
      if (down) throw new Error('Cannot connect to the Docker daemon');
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run);
    const [result] = await executor.execute(job, makeContext().ctx);
    expectValidResult(result!);
    expect(readdirSync(workDir)).toHaveLength(1);
    // Both app and probe are still there, and nothing confirmed otherwise.
    expect(docker.containers.size).toBe(2);
    const readiness = executor.readiness();
    expect(readiness.ok).toBe(false);
    expect(readiness.detail).toContain('did not answer');

    // Still down: still not ready.
    await executor.retryCleanup();
    expect(executor.readiness().ok).toBe(false);
    expect(readdirSync(workDir)).toHaveLength(1);

    down = false;
    await executor.retryCleanup();
    expect(readdirSync(workDir)).toEqual([]);
    expect(docker.containers.size).toBe(0);
    expect(docker.networks.size).toBe(0);
    expect(executor.readiness()).toEqual({ ok: true, detail: null });
  });

  it('regression: a container that survives removal -> not ready; retried in the background until it is gone', async () => {
    let stuck = true;
    const docker = stateDocker((args) => (args[0] === 'rm' && stuck ? { code: 1, stdout: '', stderr: 'removal of container is already in progress' } : undefined));
    const { executor, job } = await setup(docker.run, { cleanupRetryMs: 5 });
    await executor.execute(job, makeContext().ctx);
    expect(docker.containers.size).toBe(2);
    expect(executor.readiness()).toMatchObject({ ok: false, detail: expect.stringContaining('could not be confirmed removed') });

    stuck = false;
    await expect.poll(() => executor.readiness().ok, { timeout: 2000, interval: 10 }).toBe(true);
    expect(docker.containers.size).toBe(0);
  });

  /** Labels a `docker run` was given, as Docker would store them. */
  function labelsOf(args: string[]): Record<string, string> {
    const labels: Record<string, string> = {};
    args.forEach((arg, i) => {
      if (arg === '--label') {
        const [key, ...rest] = args[i + 1]!.split('=');
        labels[key!] = rest.join('=');
      }
    });
    return labels;
  }

  it('retains a container that appears after an uncertain aborted run', async () => {
    const controller = new AbortController();
    let appArgs: string[] = [];
    const docker = stateDocker((args) => {
      if (args[0] === 'run' && args.includes('-d')) {
        // The CLI is stopped while the daemon is still creating the container.
        appArgs = args;
        controller.abort(new Error('stopped'));
        throw controller.signal.reason;
      }
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run, { abortRecheckMs: 20, cleanupRetryMs: 100 });
    await expect(executor.execute(job, makeContext(controller.signal).ctx)).rejects.toThrow('stopped');
    expect(docker.containers.size).toBe(0);
    // Cleanup found nothing, but the creation was cut short: not confirmed yet.
    expect(executor.readiness()).toMatchObject({ ok: false, detail: expect.stringContaining('Operator intervention') });

    // The daemon finishes creating it after that listing.
    docker.containers.set('dddddddddddd', labelsOf(appArgs));
    // A retry cannot prove that the daemon has no pending creation.
    await executor.retryCleanup();
    expect(executor.readiness().ok).toBe(false);

    await executor.lookForStrays();
    expect(docker.containers.size).toBe(1);
    expect(executor.readiness().ok).toBe(false);
    expect(readdirSync(workDir)).toHaveLength(1);
  });

  it('retains scratch across restart despite arbitrarily late creation', async () => {
    const controller = new AbortController();
    let creation: string[] = [];
    const docker = stateDocker((args) => {
      if (args[0] === 'network' && args[1] === 'create') {
        creation = args;
        controller.abort(new Error('stopped'));
        throw new Error('connection lost');
      }
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run, { abortRecheckMs: 1, cleanupRetryMs: 10 });
    await expect(executor.execute(job, makeContext(controller.signal).ctx)).rejects.toThrow('stopped');
    executor.close();
    const restarted = createDockerExecutor({ docker: TEST_DOCKER, snapshotDir: '', workDir, sourceReviewer: null, run: docker.run, owner: OWNER, cleanupRetryMs: 10 });
    executors.push(restarted);
    expect((await restarted.recoverLeftovers()).docker.confirmed).toBe(false);
    for (let n = 0; n < 5; n++) await restarted.retryCleanup();
    // Much later than the configured 1ms recheck, an empty sweep still proves nothing.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(restarted.readiness()).toMatchObject({ ok: false, detail: expect.stringContaining('Operator intervention') });
    expect(readdirSync(workDir)).toHaveLength(1);
    docker.networks.set('eeeeeeeeeeee', labelsOf(creation));
    await restarted.retryCleanup();
    await restarted.lookForStrays();
    expect(docker.networks.size).toBe(1);
    expect(readdirSync(workDir)).toHaveLength(1);
    expect(restarted.readiness().ok).toBe(false);
    // Simulate operator intervention after independently fencing all old senders and daemon
    // requests and removing exact-owner resources; an empty listing alone is not enough.
    rmSync(path.join(workDir, readdirSync(workDir)[0]!), { recursive: true, force: true });
    await restarted.retryCleanup();
    expect(restarted.readiness().ok).toBe(true);
  });

  it('restart sees durable scratch while the old create is still in flight', async () => {
    let started!: () => void;
    let finish!: (result: DockerRunResult) => void;
    const beginning = new Promise<void>((resolve) => { started = resolve; });
    const creation = new Promise<DockerRunResult>((resolve) => { finish = resolve; });
    const docker = stateDocker((args) => {
      if (args[0] === 'network' && args[1] === 'create') { started(); return creation; }
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run);
    const jobPromise = executor.execute(job, makeContext().ctx);
    await beginning;
    const restarted = createDockerExecutor({ docker: TEST_DOCKER, snapshotDir: '', workDir, sourceReviewer: null, run: docker.run, owner: OWNER });
    executors.push(restarted);
    expect((await restarted.recoverLeftovers()).docker.confirmed).toBe(false);
    expect(readdirSync(workDir)).toHaveLength(1);
    expect(restarted.readiness().ok).toBe(false);
    finish(ok('eeeeeeeeeeee\n'));
    await jobPromise;
  });

  it('does not send creation if the durable directory cannot be opened for sync', async () => {
    const docker = stateDocker();
    const { executor, job, workDir } = await setup(docker.run);
    mkdirSync(workDir, { recursive: true });
    chmodSync(workDir, 0o300);
    try {
      await expect(executor.execute(job, makeContext().ctx)).rejects.toThrow();
      expect(docker.calls.some((args) => args[0] === 'run' || (args[0] === 'network' && args[1] === 'create'))).toBe(false);
    } finally {
      chmodSync(workDir, 0o700);
    }
  });

  it('does not send creation if the durable directory sync fails', async () => {
    const docker = stateDocker();
    const { executor, job, workDir } = await setup(docker.run);
    mkdirSync(workDir, { recursive: true });
    const handle = await open(workDir, 'r');
    const sync = vi.spyOn(Object.getPrototypeOf(handle) as { sync(): Promise<void> }, 'sync').mockRejectedValue(new Error('sync failed'));
    try {
      await expect(executor.execute(job, makeContext().ctx)).rejects.toThrow('sync failed');
      expect(docker.calls.some((args) => args[0] === 'run' || (args[0] === 'network' && args[1] === 'create'))).toBe(false);
    } finally {
      sync.mockRestore();
      await handle.close();
    }
  });

  it('does not send creation when syncing a newly created workDir ancestor fails', async () => {
    const docker = stateDocker();
    const { job, workDir } = await setup(docker.run);
    const executor = createDockerExecutor({ docker: TEST_DOCKER, snapshotDir: '', workDir: path.join(workDir, 'nested', 'deep'), sourceReviewer: null, run: docker.run, owner: OWNER });
    executors.push(executor);
    const handle = await open(path.dirname(workDir), 'r');
    const sync = vi.spyOn(Object.getPrototypeOf(handle) as { sync(): Promise<void> }, 'sync')
      .mockResolvedValueOnce().mockRejectedValueOnce(new Error('parent sync failed'));
    try {
      await expect(executor.execute(job, makeContext().ctx)).rejects.toThrow('parent sync failed');
      expect(sync).toHaveBeenCalledTimes(2);
      expect(docker.calls.some((args) => args[0] === 'run' || (args[0] === 'network' && args[1] === 'create'))).toBe(false);
    } finally {
      sync.mockRestore();
      await handle.close();
    }
  });

  it('blocks concurrent direct admissions when startup finds prior scratch', async () => {
    const docker = stateDocker();
    const { executor, job, workDir } = await setup(docker.run);
    mkdirSync(path.join(workDir, `job-${OWNER}-Ab12Cd`), { recursive: true });
    const outcomes = await Promise.allSettled([
      executor.execute(job, makeContext().ctx), executor.execute(job, makeContext().ctx),
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    expect(docker.calls.some((args) => args[0] === 'version' || args[0] === 'run' || (args[0] === 'network' && args[1] === 'create'))).toBe(false);
    expect(executor.readiness().ok).toBe(false);
    expect(readdirSync(workDir)).toHaveLength(1);
  });

  it('rejects another job while the first network creation is in flight', async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const beginning = new Promise<void>((resolve) => { started = resolve; });
    const docker = stateDocker(async (args) => {
      if (args[0] === 'network' && args[1] === 'create') { started(); await gate; }
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    const running = executor.execute(job, makeContext().ctx);
    await beginning;
    try {
      const before = docker.calls.length;
      await expect(executor.execute({ ...job, checks: [CHECK_COOKIE_FLAGS_SOURCE] }, makeContext().ctx)).rejects.toMatchObject({ code: 'runtime_unavailable' });
      expect(docker.calls).toHaveLength(before);
    } finally {
      release();
      await running;
    }
    expect((await executor.execute(job, makeContext().ctx))[0]?.outcome).toBe('pass');
  });

  it('admits only one of simultaneous callers waiting for startup recovery', async () => {
    let releaseSweep!: () => void;
    let sweepStarted!: () => void;
    let releaseCreate!: () => void;
    const sweepGate = new Promise<void>((resolve) => { releaseSweep = resolve; });
    const sweepBeginning = new Promise<void>((resolve) => { sweepStarted = resolve; });
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    let firstListing = true;
    const docker = stateDocker(async (args) => {
      if (args[0] === 'ps' && firstListing) { firstListing = false; sweepStarted(); await sweepGate; }
      if (args[0] === 'network' && args[1] === 'create') await createGate;
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    const first = executor.execute(job, makeContext().ctx);
    await sweepBeginning;
    const second = executor.execute(job, makeContext().ctx);
    const rejected = expect(second).rejects.toMatchObject({ code: 'runtime_unavailable' });
    releaseSweep();
    try {
      await rejected;
    } finally {
      releaseCreate();
      await first;
    }
  });

  it('sweeps owned Docker leftovers before a direct execution with empty scratch', async () => {
    const docker = stateDocker();
    const owned = { 'bug-finder-lab': '1', 'bug-finder-worker': OWNER, 'bug-finder-job': 'abcdefabcdef' };
    docker.containers.set('aaaaaaaaaaaa', owned);
    docker.networks.set('bbbbbbbbbbbb', owned);
    const { executor, job } = await setup(docker.run);
    expect((await executor.execute(job, makeContext().ctx))[0]?.outcome).toBe('pass');
    const version = docker.calls.findIndex((args) => args[0] === 'version');
    const containerRemoval = docker.calls.findIndex((args) => args[0] === 'rm' && args.includes('aaaaaaaaaaaa'));
    const networkRemoval = docker.calls.findIndex((args) => args[0] === 'network' && args[1] === 'rm' && args.includes('bbbbbbbbbbbb'));
    expect(containerRemoval).toBeGreaterThanOrEqual(0);
    expect(networkRemoval).toBeGreaterThanOrEqual(0);
    expect(containerRemoval).toBeLessThan(version);
    expect(networkRemoval).toBeLessThan(version);
    expect(docker.containers.size + docker.networks.size).toBe(0);
  });

  it('fails direct admission when the startup Docker sweep cannot be confirmed', async () => {
    const docker = stateDocker((args) => args[0] === 'ps' ? { code: 1, stdout: '', stderr: 'unavailable' } : undefined);
    const { executor, job } = await setup(docker.run);
    await expect(executor.execute(job, makeContext().ctx)).rejects.toMatchObject({ code: 'runtime_unavailable' });
    expect(executor.readiness().ok).toBe(false);
    expect(docker.calls.some((args) => args[0] === 'version' || args[0] === 'run' || (args[0] === 'network' && args[1] === 'create'))).toBe(false);
  });

  it('blocks a direct admission as soon as another job starts cleanup', async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const beginning = new Promise<void>((resolve) => { started = resolve; });
    let blocked = false;
    const docker = stateDocker(async (args) => {
      if (args[0] === 'rm' && !blocked) { blocked = true; started(); await gate; }
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    const running = executor.execute(job, makeContext().ctx);
    await beginning;
    try {
      await expect(executor.execute(job, makeContext().ctx)).rejects.toMatchObject({ code: 'runtime_unavailable' });
      expect(executor.readiness().ok).toBe(false);
    } finally {
      release();
      await running;
    }
  });

  it('waits for in-progress startup recovery without deadlocking admission', async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const beginning = new Promise<void>((resolve) => { started = resolve; });
    let blocked = false;
    const docker = stateDocker(async (args) => {
      if (args[0] === 'ps' && !blocked) { blocked = true; started(); await gate; }
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    const recovering = executor.recoverLeftovers();
    await beginning;
    const running = executor.execute(job, makeContext().ctx);
    release();
    expect((await recovering).docker.confirmed).toBe(true);
    expect((await running)[0]?.outcome).toBe('pass');
  });

  it('rejects direct admission while worker-wide recovery is pending', async () => {
    const docker = stateDocker((args) => args[0] === 'ps' ? { code: 1, stdout: '', stderr: 'unavailable' } : undefined);
    const { executor, job } = await setup(docker.run);
    expect((await executor.recoverLeftovers()).docker.confirmed).toBe(false);
    const before = docker.calls.length;
    await expect(executor.execute(job, makeContext().ctx)).rejects.toMatchObject({ code: 'runtime_unavailable' });
    expect(docker.calls).toHaveLength(before);
  });

  it('fails closed immediately when the lock is lost and does not resume on reacquisition', async () => {
    let held = true;
    const docker = stateDocker();
    const { executor, job } = await setup(docker.run, { held: () => held });
    await executor.recoverLeftovers();
    expect(executor.readiness().ok).toBe(true);
    held = false;
    expect(executor.readiness().ok).toBe(false);
    held = true;
    const before = docker.calls.length;
    await expect(executor.execute(job, makeContext().ctx)).rejects.toMatchObject({ code: 'runtime_unavailable' });
    expect(docker.calls).toHaveLength(before);
    expect(executor.readiness().ok).toBe(false);
  });

  it('fences further Docker commands and retains scratch when lock is lost during creation', async () => {
    let held = true;
    const docker = stateDocker((args) => {
      if (args[0] === 'network' && args[1] === 'create') {
        held = false;
        return ok('eeeeeeeeeeee\n');
      }
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run, { held: () => held });
    await executor.execute(job, makeContext().ctx);
    const creation = docker.calls.findIndex((args) => args[0] === 'network' && args[1] === 'create');
    expect(creation).toBeGreaterThanOrEqual(0);
    expect(docker.calls).toHaveLength(creation + 1);
    expect(readdirSync(workDir)).toHaveLength(1);
    expect(executor.readiness().ok).toBe(false);
  });

  it('retains scratch when an apparent daemon error is followed by a late side effect', async () => {
    let creation: string[] = [];
    const docker = stateDocker((args) => {
      if (args[0] === 'network' && args[1] === 'create') {
        creation = args;
        return { code: 1, stdout: '', stderr: 'Error response from daemon: refused' };
      }
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run, { cleanupRetryMs: 10, abortRecheckMs: 1 });
    await executor.execute(job, makeContext().ctx);
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(executor.readiness().ok).toBe(false);
    docker.networks.set('eeeeeeeeeeee', labelsOf(creation));
    await executor.retryCleanup();
    await executor.lookForStrays();
    expect(docker.networks.size).toBe(1);
    expect(executor.readiness().ok).toBe(false);
    expect(readdirSync(workDir)).toHaveLength(1);
  });

  it('regression: a run -d stopped by its time limit is swept again too; a clean job is not', async () => {
    const docker = stateDocker((args) => (args[0] === 'run' && args.includes('-d') ? { code: 1, stdout: '', stderr: '\n[stopped: time limit or output limit reached]' } : undefined));
    const { executor, job } = await setup(docker.run, { abortRecheckMs: 60_000 });
    const [result] = await executor.execute(job, makeContext().ctx);
    expect(result?.outcome).toBe('error');
    expect(executor.readiness().ok).toBe(false);
    await executor.retryCleanup();
    expect(executor.readiness().ok).toBe(false); // Not before the delay.

    const clean = stateDocker();
    const second = await setup(clean.run, { abortRecheckMs: 60_000 });
    await second.executor.execute(second.job, makeContext().ctx);
    expect(second.executor.readiness()).toEqual({ ok: true, detail: null });
  });

  it.each([
    ['session-cookie', CHECK_SESSION_COOKIE_HTTPONLY, 'demo-shop/rev-2-httponly-set'],
    ['input-logging', CHECK_INPUT_NOT_LOGGED, 'team-notes/rev-2-quiet-logs'],
  ])('retains a network created after an uncertain response (%s check)', async (_name, check, revision) => {
    let networkArgs: string[] = [];
    const docker = stateDocker((args) => {
      if (args[0] !== 'network') return undefined;
      if (args[1] === 'create') {
        networkArgs = args;
        return { code: 1, stdout: '', stderr: '\n[stopped: time limit or output limit reached]', cutOff: true };
      }
      return undefined;
    });
    const { executor, job } = await setup(docker.run, { checks: [check], revision, abortRecheckMs: 40, cleanupRetryMs: 20 });
    const [result] = await executor.execute(job, makeContext().ctx);
    expect(result?.outcome).toBe('error');
    expect(networkArgs.length).toBeGreaterThan(0);
    docker.networks.set('eeeeeeeeeeee', labelsOf(networkArgs));
    await executor.retryCleanup();
    await executor.lookForStrays();
    expect(docker.networks.has('eeeeeeeeeeee')).toBe(true);
    expect(docker.calls.some((args) => args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm'))).toBe(false);
    expect(executor.readiness().ok).toBe(false);
  });

  it('regression: a network whose creation is still going on long after the job was stopped is waited for, then removed', async () => {
    const controller = new AbortController();
    let finish!: () => void;
    const docker = stateDocker((args, opts) => {
      if (args[0] !== 'network' || args[1] !== 'create') return undefined;
      controller.abort(new Error('stopped'));
      return new Promise<DockerRunResult>((resolve, reject) => {
        // The daemon goes on, whatever happens to its client.
        finish = () => {
          docker.networks.set('eeeeeeeeeeee', labelsOf(args));
          resolve(ok('eeeeeeeeeeee\n'));
        };
        if (opts.signal?.aborted) reject(opts.signal.reason);
        opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true });
      });
    });
    const { executor, job, workDir } = await setup(docker.run, { abortRecheckMs: 20 });
    await expect(executor.execute(job, makeContext(controller.signal).ctx)).rejects.toThrow('stopped');
    expect(readdirSync(workDir)).toHaveLength(1);
    // Even an explicit worker-wide recovery must not bypass a still-creating check.
    expect((await executor.recoverLeftovers()).docker.confirmed).toBe(false);
    await executor.retryCleanup();
    expect(readdirSync(workDir)).toHaveLength(1);
    // Even a visible resource must not be removed while its creation is in flight.
    docker.containers.set('aaaaaaaaaaaa', { 'bug-finder-lab': '1', 'bug-finder-worker': OWNER, 'bug-finder-job': 'abcdefabcdef' });
    await executor.lookForStrays();
    await executor.retryCleanup();
    expect(docker.containers.has('aaaaaaaaaaaa')).toBe(true);
    expect(docker.calls.some((args) => args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm'))).toBe(false);
    expect(executor.readiness().ok).toBe(false);

    finish();
    expect(docker.networks.size).toBe(1);
    await expect.poll(() => docker.networks.size, { timeout: 2000, interval: 5 }).toBe(0);
    await executor.retryCleanup();
    expect(executor.readiness().ok).toBe(true);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('daemon errors and lost connections both leave creation uncertain', async () => {
    for (const [stderr, ready] of [['Error response from daemon: all predefined address pools have been fully subnetted', false], ['error during connect: EOF', false]] as const) {
      const docker = stateDocker((args) => (args[0] === 'network' && args[1] === 'create' ? { code: 1, stdout: '', stderr } : undefined));
      const { executor, job } = await setup(docker.run);
      expect((await executor.execute(job, makeContext().ctx))[0]?.outcome).toBe('error');
      expect(executor.readiness().ok).toBe(ready);
    }
  });

  describe('the next check of the same job', () => {
    const BOTH = [CHECK_SESSION_COOKIE_HTTPONLY, CHECK_INPUT_NOT_LOGGED, CHECK_COOKIE_FLAGS_SOURCE];
    const NOTES = 'team-notes/rev-2-quiet-logs';
    const cutOff = { code: 1, stdout: '', stderr: '\n[stopped: time limit or output limit reached]', cutOff: true };
    const starts = (docker: ReturnType<typeof stateDocker>) => docker.calls.filter((args) => args[0] === 'run' && args.includes('-d')).length;
    const jobOf = (ms: number) => {
      const endsAt = performance.now() + ms;
      return { ...makeContext().ctx, timeLeftMs: () => Math.max(0, endsAt - performance.now()) };
    };

    it.each<[string, (args: string[]) => DockerRunResult | undefined]>([
      ['a container could not be removed', (args) => (args[0] === 'rm' ? { code: 1, stdout: '', stderr: 'removal of container is already in progress' } : undefined)],
      ['Docker may still be creating a container', (args) => (args[0] === 'run' && args.includes('-d') ? cutOff : undefined)],
      ['Docker did not answer', (args) => (args[0] === 'ps' ? { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' } : undefined)],
    ])('regression: starts no other app while %s; a source check still runs', async (_name, answer) => {
      let appStarted = false;
      const docker = stateDocker((args) => {
        if (args[0] === 'run' && args.includes('-d')) appStarted = true;
        return appStarted ? answer(args) : undefined;
      });
      const { executor, job } = await setup(docker.run, { checks: BOTH, revision: NOTES });
      const results = await executor.execute(job, jobOf(3000));
      results.forEach(expectValidResult);
      expect(starts(docker)).toBe(1);
      expect(results[1]).toMatchObject({ outcome: 'error', observations: [], summary: 'The lab could not start the app, so the check did not run.' });
      expect(results[1]!.reason).toContain('of an earlier check of this review are gone');
      expect(results[2]!.outcome).toBe('nothing_flagged');
      expect(executor.readiness().ok).toBe(false);
    });

    it('does not run another app when a creation response was lost', async () => {
      let first = true;
      const docker = stateDocker((args) => {
        if (args[0] !== 'run' || !args.includes('-d') || !first) return undefined;
        first = false;
        // It appears although its command was stopped.
        docker.containers.set('dddddddddddd', labelsOf(args));
        return cutOff;
      });
      const { executor, job } = await setup(docker.run, { checks: BOTH, revision: NOTES, abortRecheckMs: 50, cleanupRetryMs: 20 });
      const results = await executor.execute(job, jobOf(3000));
      expect(results[0]!.outcome).toBe('error');
      expect(results[1]!.reason ?? '').toContain('earlier check');
      expect(starts(docker)).toBe(1);
      expect(docker.containers.size).toBe(1);
      expect(executor.readiness().ok).toBe(false);
    });
  });

  it('regression: the startup sweep counts as removed only what a later listing confirms gone', async () => {
    const owned = { 'bug-finder-lab': '1', 'bug-finder-worker': OWNER, 'bug-finder-job': 'abcdefabcdef' };
    let refuse = true;
    const docker = stateDocker((args) => (args[0] === 'rm' && refuse ? { code: 1, stdout: '', stderr: 'device or resource busy' } : undefined));
    docker.containers.set('aaaaaaaaaaaa', owned);
    docker.containers.set('bbbbbbbbbbbb', owned);
    docker.networks.set('cccccccccccc', owned);
    const { executor } = await setup(docker.run);

    const first = await executor.recoverLeftovers();
    expect(first.docker).toMatchObject({ found: { containers: 2, networks: 1 }, removed: { containers: 0, networks: 1 }, confirmed: false, answered: true });
    expect(executor.readiness().ok).toBe(false);

    refuse = false;
    await executor.retryCleanup();
    expect(docker.containers.size).toBe(0);
    expect(executor.readiness().ok).toBe(true);
  });

  it('rejects another job without deleting the running job scratch', async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const probing = new Promise<void>((resolve) => (started = resolve));
    const docker = stateDocker(async (args) => {
      if (args[0] === 'start' && docker.isProbe(args.at(-1)!)) {
        started();
        await gate;
      }
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run);
    const running = executor.execute(job, makeContext().ctx);
    await probing;
    const appCount = docker.containers.size;
    const sourceJob = { ...job, checks: [CHECK_COOKIE_FLAGS_SOURCE] };
    await expect(executor.execute(sourceJob, makeContext().ctx)).rejects.toMatchObject({ code: 'runtime_unavailable' });
    expect(readdirSync(workDir)).toHaveLength(1);
    await executor.retryCleanup();
    expect(readdirSync(workDir)).toHaveLength(1);
    expect(docker.containers.size).toBe(appCount);
    release();
    await running;
    await executor.retryCleanup();
    expect(readdirSync(workDir)).toEqual([]);
    expect(executor.readiness().ok).toBe(true);
  });

  it('regression: a worker-wide retry waits while a job runs, so it cannot remove that job\'s containers', async () => {
    let downForSweep = false;
    let release!: () => void;
    const probeGate = new Promise<void>((resolve) => (release = resolve));
    let probeStarted!: () => void;
    const started = new Promise<void>((resolve) => (probeStarted = resolve));
    const docker = stateDocker(async (args) => {
      if (args[0] === 'ps' && args.includes('--format') && downForSweep) return { code: 1, stdout: '', stderr: 'daemon busy' };
      if (args[0] === 'start' && docker.isProbe(args.at(-1)!)) {
        probeStarted();
        await probeGate;
      }
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run);
    const running = executor.execute(job, makeContext().ctx);
    await started;
    downForSweep = true;
    expect((await executor.recoverLeftovers()).docker.confirmed).toBe(false);
    downForSweep = false;
    const appContainers = docker.containers.size;
    expect(appContainers).toBeGreaterThan(0);
    await executor.retryCleanup();
    expect(docker.containers.size).toBe(appContainers);
    expect(readdirSync(workDir)).toHaveLength(1);
    expect(executor.readiness().ok).toBe(false);

    release();
    await running;
    await executor.retryCleanup();
    expect(executor.readiness().ok).toBe(true);
  });
});

describe('docker executor: a sweep takes only what cannot belong to a running review', () => {
  const HOUR_MS = 3_600_000;
  const ago = (hours: number) => new Date(Date.now() - hours * HOUR_MS).toISOString();
  const unowned = { 'bug-finder-lab': '1', 'bug-finder-job': 'abcdefabcdef' };
  const owned = (suffix: string) => ({ 'bug-finder-lab': '1', 'bug-finder-worker': OWNER, 'bug-finder-job': suffix });

  it('leaves old legacy and other workers resources untouched during startup, retries, and stray cleanup', async () => {
    const docker = stateDocker();
    docker.containers.set('aaaaaaaaaaaa', unowned);
    docker.networks.set('bbbbbbbbbbbb', unowned);
    docker.containers.set('cccccccccccc', { ...unowned, 'bug-finder-worker': 'other-worker' });
    docker.networks.set('dddddddddddd', { ...unowned, 'bug-finder-worker': 'other-worker' });
    docker.containers.set('eeeeeeeeeeee', owned('abcdefabcdef'));
    docker.networks.set('ffffffffffff', owned('abcdefabcdef'));
    docker.created.set('aaaaaaaaaaaa', ago(5));
    docker.created.set('bbbbbbbbbbbb', ago(5));
    docker.created.set('cccccccccccc', ago(5));
    docker.created.set('dddddddddddd', ago(5));
    const { executor } = await setup(docker.run);
    const { docker: outcome } = await executor.recoverLeftovers();
    expect(outcome).toMatchObject({ found: { containers: 1, networks: 1 }, removed: { containers: 1, networks: 1 }, confirmed: true });
    expect([...docker.containers.keys(), ...docker.networks.keys()].sort()).toEqual(['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd']);
    // They are not this worker's, so they do not keep it from working.
    expect(executor.readiness()).toEqual({ ok: true, detail: null });

    // The stray shares a job label with old unowned and foreign resources.
    docker.containers.set('eeeeeeeeeeee', owned('abcdefabcdef'));
    docker.networks.set('ffffffffffff', owned('abcdefabcdef'));
    await executor.lookForStrays();
    await executor.retryCleanup();
    expect([...docker.containers.keys(), ...docker.networks.keys()].sort()).toEqual(['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd']);
  });

  it('does not remove foreign resources by a colliding generated name when creation fails', async () => {
    let network = '';
    const docker = stateDocker((args) => {
      if (args[0] === 'network' && args[1] === 'create') {
        network = args.at(-1)!;
        return { code: 1, stdout: '', stderr: 'name already exists' };
      }
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    await executor.execute(job, makeContext().ctx);
    expect(network).not.toBe('');
    expect(docker.calls.some((args) => args[0] === 'network' && args[1] === 'rm' && args.includes(network))).toBe(false);
  });

  it('an old unowned container does not keep the worker from working', async () => {
    const docker = stateDocker((args) => (args[0] === 'rm' ? { code: 1, stdout: '', stderr: 'permission denied' } : undefined));
    docker.containers.set('aaaaaaaaaaaa', unowned);
    docker.created.set('aaaaaaaaaaaa', ago(5));
    const { executor } = await setup(docker.run);
    expect((await executor.recoverLeftovers()).docker).toMatchObject({ found: { containers: 0 }, removed: { containers: 0 }, confirmed: true });
    expect(docker.containers.has('aaaaaaaaaaaa')).toBe(true);
    expect(docker.calls.some((args) => args[0] === 'rm')).toBe(false);
    expect(executor.readiness().ok).toBe(true);
  });

  it('regression: a sweep whose worker lost its lock gives Docker no further command, and removes no files', async () => {
    let held = true;
    let workDir = '';
    const docker = stateDocker((args) => {
      // Another worker takes over while Docker answers the listing.
      if (args[0] === 'ps') { mkdirSync(path.join(workDir, `job-${OWNER}-Ab12Cd`), { recursive: true }); held = false; }
      return undefined;
    });
    docker.containers.set('aaaaaaaaaaaa', owned('abcdefabcdef'));
    const setupResult = await setup(docker.run, { held: () => held });
    const { executor } = setupResult;
    workDir = setupResult.workDir;
    await executor.recoverLeftovers();
    await executor.retryCleanup();
    await executor.lookForStrays();
    expect(docker.calls).toHaveLength(1);
    expect(docker.containers.size).toBe(1);
    expect(readdirSync(workDir)).toHaveLength(1);
    expect(executor.readiness()).toMatchObject({ ok: false, detail: expect.stringContaining('does not hold the lock') });
  });

  it('defers stray cleanup while another creation is in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let probing!: () => void;
    const started = new Promise<void>((resolve) => (probing = resolve));
    const docker = stateDocker(async (args) => {
      if (args[0] !== 'start' || !docker.isProbe(args.at(-1)!)) return undefined;
      probing();
      await gate;
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    const running = executor.execute(job, makeContext().ctx);
    await started;
    const [app, probe] = [...docker.containers.keys()];
    const network = [...docker.networks.keys()][0]!;
    expect(app).toBeDefined();
    expect(probe).toBeDefined();
    docker.containers.set('dddddddddddd', owned('0123456789ab'));
    docker.networks.set('eeeeeeeeeeee', owned('ba9876543210'));
    await executor.lookForStrays();
    expect([...docker.containers.keys()]).toEqual([app, probe, 'dddddddddddd']);
    expect([...docker.networks.keys()]).toEqual([network, 'eeeeeeeeeeee']);
    expect(executor.readiness().ok).toBe(true);
    release();
    expect((await running)[0]?.outcome).toBe('pass');
    await executor.lookForStrays();
    expect(docker.containers.size + docker.networks.size).toBe(0);
  });

  it('is not ready while something it found cannot be removed', async () => {
    let stuck = true;
    const docker = stateDocker((args) => (args[0] === 'rm' && stuck ? { code: 1, stdout: '', stderr: 'device or resource busy' } : undefined));
    const { executor } = await setup(docker.run);
    await executor.recoverLeftovers();
    docker.containers.set('dddddddddddd', owned('0123456789ab'));
    await executor.lookForStrays();
    expect(executor.readiness().ok).toBe(false);
    stuck = false;
    await executor.retryCleanup();
    expect(executor.readiness().ok).toBe(true);
    expect(docker.containers.size).toBe(0);
  });
});

describe('docker executor: the job network keeps the app away from the Docker host', () => {
  it('regression: creates an internal bridge with gateway mode isolated, for IPv4 and IPv6', async () => {
    const docker = stateDocker();
    const { executor, job } = await setup(docker.run);
    await executor.execute(job, makeContext().ctx);
    const create = docker.calls.find((args) => args[0] === 'network' && args[1] === 'create')!;
    const opts = create.flatMap((arg, i) => (arg === '--opt' ? [create[i + 1]] : []));
    expect(create).toContain('--internal');
    expect(create.slice(create.indexOf('--driver'), create.indexOf('--driver') + 2)).toEqual(['--driver', 'bridge']);
    expect(opts).toEqual(['com.docker.network.bridge.gateway_mode_ipv4=isolated', 'com.docker.network.bridge.gateway_mode_ipv6=isolated']);
  });

  it('regression: on a Docker Engine too old for gateway mode isolated, app checks get no verdict and source reviews still run', async () => {
    for (const version of ['27.5.1', '20.10.24', 'garbage']) {
      const docker = stateDocker((args) => (args[0] === 'version' ? ok(`${version}\n`) : undefined));
      const { executor, job } = await setup(docker.run, { checks: [CHECK_SESSION_COOKIE_HTTPONLY, CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED] });
      const results = await executor.execute(job, makeContext().ctx);
      expect(results.map((r) => [r.check.id, r.outcome])).toEqual([
        [CHECK_SESSION_COOKIE_HTTPONLY.id, 'error'],
        [CHECK_COOKIE_FLAGS_SOURCE.id, results[1]!.outcome],
        [CHECK_INPUT_NOT_LOGGED.id, 'error'],
      ]);
      for (const result of results) expectValidResult(result);
      expect(['flagged', 'nothing_flagged']).toContain(results[1]!.outcome);
      for (const result of [results[0]!, results[2]!]) {
        expect(result.reason).toContain('Docker Engine 28.0');
        expect(result.reason).toContain('operator must upgrade');
      }
      // Nothing was created, and the image was not even looked at.
      expect(docker.calls.some((args) => (args[0] === 'network' && args[1] === 'create') || args[0] === 'run' || args[0] === 'image')).toBe(false);
      expect(executor.readiness().ok).toBe(true);
    }
  });

  it('still fails the whole job when Docker does not answer the version question', async () => {
    const docker = stateDocker((args) => (args[0] === 'version' ? { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' } : undefined));
    const { executor, job } = await setup(docker.run, { checks: [CHECK_SESSION_COOKIE_HTTPONLY, CHECK_COOKIE_FLAGS_SOURCE] });
    const err = await executor.execute(job, makeContext().ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobFailure);
    expect((err as JobFailure).code).toBe('runtime_unavailable');
  });

  it('still runs source-only jobs on an older engine, which start no container', async () => {
    const docker = stateDocker((args) => (args[0] === 'version' ? ok('27.5.1\n') : undefined));
    const { executor, job } = await setup(docker.run, { checks: [CHECK_COOKIE_FLAGS_SOURCE] });
    const [result] = await executor.execute(job, makeContext().ctx);
    expectValidResult(result!);
    expect(docker.calls.some((args) => args[0] === 'run')).toBe(false);
  });

  it('compares versions by major and minor', () => {
    expect(dockerVersionSupported('28.0.0')).toBe(true);
    expect(dockerVersionSupported('28.0.0-rc.1')).toBe(true);
    expect(dockerVersionSupported('29.1.3\n')).toBe(true);
    expect(dockerVersionSupported('100.0.0')).toBe(true);
    expect(dockerVersionSupported('27.99.0')).toBe(false);
    expect(dockerVersionSupported('')).toBe(false);
  });
});

describe('docker executor: host-side container logs are bounded', () => {
  it('regression: every container gets the local log driver with a size and file limit, and the app logs are still read', async () => {
    const docker = stateDocker((args) => {
      if (args[0] === 'logs' && docker.isProbe(args.at(-1)!)) {
        return ok(`${JSON.stringify({ reachable: true, signIn: { status: 302, cookieCount: 1 }, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 }, submissions: [1, 2, 3, 4].map(() => ({ status: 303, accepted: true })), error: null })}\n`);
      }
      if (args[0] === 'logs') return ok('listening\n');
      return undefined;
    });
    const { executor, job } = await setup(docker.run, { checks: [CHECK_INPUT_NOT_LOGGED], revision: 'team-notes/rev-2-quiet-logs' });
    const [result] = await executor.execute(job, makeContext().ctx);
    expect(result?.outcome).toBe('pass');
    const runs = docker.calls.filter((args) => args[0] === 'run' || args[0] === 'create');
    expect(runs).toHaveLength(2);
    for (const args of runs) {
      const at = args.indexOf('--log-driver');
      expect(args.slice(at, at + 6)).toEqual(['--log-driver', 'local', '--log-opt', 'max-size=32m', '--log-opt', 'max-file=2']);
      // Before the image: everything after it is the container's command.
      expect(at).toBeLessThan(args.indexOf(TEST_DOCKER.runtimeImage));
    }
    expect(docker.calls.some((args) => args[0] === 'logs')).toBe(true);
  });
});

describe('docker executor: stale scratch directories', () => {
  function seedScratch(workDir: string) {
    mkdirSync(workDir, { recursive: true });
    for (const name of [`job-${OWNER}-Ab12Cd`, 'job-Zz9yX8', 'job-Yy8xW7', 'job-otherworker00001-Ab12Cd', 'notes', 'job-toolongname1']) {
      mkdirSync(path.join(workDir, name));
      writeFileSync(path.join(workDir, name, 'server.js'), '// private source\n');
    }
    // From before the owner prefix: only one that no job can be using any more is a leftover.
    const longAgo = new Date(Date.now() - 3 * 3_600_000);
    utimesSync(path.join(workDir, 'job-Zz9yX8'), longAgo, longAgo);
  }
  const KEPT = ['job-Yy8xW7', 'job-otherworker00001-Ab12Cd', 'job-toolongname1', 'notes'];

  it('recovery retains prior and pre-upgrade scratch even when no container is visible', async () => {
    const docker = stateDocker();
    const { executor, workDir } = await setup(docker.run);
    seedScratch(workDir);
    const recovered = await executor.recoverLeftovers();
    expect(recovered.scratchRemoved).toBe(0);
    expect(readdirSync(workDir).sort()).toEqual([...KEPT, 'job-Zz9yX8', `job-${OWNER}-Ab12Cd`].sort());
    expect(executor.readiness().ok).toBe(false);
  });

  it('keeps prior scratch after Docker becomes reachable and lists no resources', async () => {
    let down = true;
    const docker = stateDocker((args) => (down && args[0] === 'ps' ? { code: 1, stdout: '', stderr: 'no answer' } : undefined));
    const { executor, workDir } = await setup(docker.run);
    seedScratch(workDir);
    expect((await executor.recoverLeftovers()).scratchRemoved).toBe(0);
    expect(readdirSync(workDir)).toHaveLength(6);

    down = false;
    await executor.retryCleanup();
    expect(executor.readiness().ok).toBe(false);
    expect(readdirSync(workDir).sort()).toEqual([...KEPT, 'job-Zz9yX8', `job-${OWNER}-Ab12Cd`].sort());
  });

  it('names job scratch directories with the owner, and removes them after the job', async () => {
    let seen: string[] = [];
    const docker = stateDocker((args) => {
      if (args[0] === 'run' && args.includes('-d')) seen = readdirSync(path.dirname(path.dirname(mountedAt(args, '/src'))));
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run);
    await executor.execute(job, makeContext().ctx);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(new RegExp(`^job-${OWNER}-[0-9A-Za-z]{6}$`));
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('retains scratch and uses non-creating bind mounts after a lost response', async () => {
    let late: string[] = [];
    const docker = stateDocker((args) => {
      if (args[0] !== 'run' || !args.includes('-d')) return undefined;
      late = args;
      return { code: 1, stdout: '', stderr: 'error during connect: EOF' };
    });
    const { executor, job, workDir } = await setup(docker.run, { abortRecheckMs: 40 });
    await executor.execute(job, makeContext().ctx);
    expect(readdirSync(workDir)).toHaveLength(1);
    // Docker must not recreate a missing bind source via -v; --mount refuses it instead.
    expect(late).not.toContain('-v');
    expect(late).not.toContain('--volume');
    expect(late[late.indexOf('--mount') + 1]).toMatch(/^type=bind,"source=.*\/src",target=\/src,readonly$/);
    await executor.retryCleanup();
    expect(readdirSync(workDir)).toHaveLength(1);
    expect(executor.readiness().ok).toBe(false);
  });
});
