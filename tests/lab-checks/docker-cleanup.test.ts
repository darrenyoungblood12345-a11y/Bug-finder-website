import { mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import type { CheckRef } from '../../src/lab/contract.ts';
import { createDockerExecutor, dockerVersionSupported } from '../../src/lab/executors/docker.ts';
import type { DockerExecutor, DockerRun, DockerRunResult } from '../../src/lab/executors/docker.ts';
import { JobFailure } from '../../src/lab/ports.ts';
import { expectValidResult, makeContext, makeJob } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';
import { makeTempDirs, mountedAt, ok, stateDocker, TEST_DOCKER, writeProbeDir, writeSnapshot } from './docker-fakes.ts';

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
  it('starts ready, and stays ready after a cleanup Docker confirmed', async () => {
    const meanwhile: boolean[] = [];
    const docker = stateDocker((args) => void (args[0] === 'rm' && meanwhile.push(executor.readiness().ok)));
    const { executor, job } = await setup(docker.run);
    expect(executor.readiness()).toEqual({ ok: true, detail: null });
    const [result] = await executor.execute(job, makeContext().ctx);
    expect(result?.outcome).toBe('pass');
    // An ordinary cleanup under way is no reason to call the worker not ready.
    expect(meanwhile).toEqual([true, true, true]);
    expect(docker.containers.size).toBe(0);
    expect(docker.networks.size).toBe(0);
    expect(executor.readiness()).toEqual({ ok: true, detail: null });
  });

  it('regression: Docker stops answering during cleanup -> not ready, until a retry confirms nothing is left', async () => {
    let down = false;
    const docker = stateDocker((args) => {
      if (args[0] === 'run' && args.includes('--rm')) down = true; // The daemon goes away after the probe.
      if (down && args[0] !== 'run') throw new Error('Cannot connect to the Docker daemon');
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    const [result] = await executor.execute(job, makeContext().ctx);
    expectValidResult(result!);
    // The app container is still there, and nothing confirmed otherwise.
    expect(docker.containers.size).toBe(1);
    const readiness = executor.readiness();
    expect(readiness.ok).toBe(false);
    expect(readiness.detail).toContain('did not answer');

    // Still down: still not ready.
    await executor.retryCleanup();
    expect(executor.readiness().ok).toBe(false);

    down = false;
    await executor.retryCleanup();
    expect(docker.containers.size).toBe(0);
    expect(docker.networks.size).toBe(0);
    expect(executor.readiness()).toEqual({ ok: true, detail: null });
  });

  it('regression: a container that survives removal -> not ready; retried in the background until it is gone', async () => {
    let stuck = true;
    const docker = stateDocker((args) => (args[0] === 'rm' && stuck ? { code: 1, stdout: '', stderr: 'removal of container is already in progress' } : undefined));
    const { executor, job } = await setup(docker.run, { cleanupRetryMs: 5 });
    await executor.execute(job, makeContext().ctx);
    expect(docker.containers.size).toBe(1);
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

  it('regression: a container that appears after an aborted run -d was cleaned up -> not ready until a delayed sweep removes it', async () => {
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
    const { executor, job } = await setup(docker.run, { abortRecheckMs: 400 });
    await expect(executor.execute(job, makeContext(controller.signal).ctx)).rejects.toThrow('stopped');
    expect(docker.containers.size).toBe(0);
    // Cleanup found nothing, but the creation was cut short: not confirmed yet.
    expect(executor.readiness()).toMatchObject({ ok: false, detail: expect.stringContaining('making sure a stopped check left nothing running') });

    // The daemon finishes creating it after that listing.
    docker.containers.set('dddddddddddd', labelsOf(appArgs));
    // Too early for the second sweep: nothing is touched yet.
    await executor.retryCleanup();
    expect(docker.containers.size).toBe(1);
    expect(executor.readiness().ok).toBe(false);

    // The delayed sweep runs by itself, removes it, and the executor is ready again.
    await expect.poll(() => executor.readiness().ok, { timeout: 2000, interval: 10 }).toBe(true);
    expect(docker.containers.size).toBe(0);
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
  ])('regression: a network Docker finishes creating after its command was stopped is removed too (%s check)', async (_name, check, revision) => {
    let networkArgs: string[] = [];
    let listings = 0;
    const docker = stateDocker((args) => {
      if (args[0] !== 'network') return undefined;
      if (args[1] === 'create') {
        networkArgs = args;
        return { code: 1, stdout: '', stderr: '\n[stopped: time limit or output limit reached]', cutOff: true };
      }
      // The daemon finishes creating it right after the listing that confirms the cleanup.
      if (args[1] === 'ls' && ++listings === 2) {
        docker.networks.set('eeeeeeeeeeee', labelsOf(networkArgs));
        return ok();
      }
      return undefined;
    });
    const { executor, job } = await setup(docker.run, { checks: [check], revision, abortRecheckMs: 40 });
    const [result] = await executor.execute(job, makeContext().ctx);
    expect(result?.outcome).toBe('error');
    await expect.poll(() => docker.networks.size, { timeout: 2000, interval: 10 }).toBe(0);
    await expect.poll(() => executor.readiness().ok, { timeout: 2000, interval: 10 }).toBe(true);
  });

  it('regression: a network whose creation is still going on long after the job was stopped is waited for, then removed', async () => {
    const controller = new AbortController();
    let finish!: () => void;
    let looks = 0;
    const docker = stateDocker((args, opts) => {
      if (args[0] === 'network' && args[1] === 'ls') looks++;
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
    const { executor, job } = await setup(docker.run, { abortRecheckMs: 20 });
    await expect(executor.execute(job, makeContext(controller.signal).ctx)).rejects.toThrow('stopped');
    // Looked for again and again, and never taken as gone while its command is not over.
    const before = looks;
    await expect.poll(() => looks, { timeout: 2000, interval: 5 }).toBeGreaterThan(before + 4);
    expect(executor.readiness()).toMatchObject({ ok: false, detail: expect.stringContaining('making sure a stopped check left nothing running') });

    finish();
    expect(docker.networks.size).toBe(1);
    await expect.poll(() => executor.readiness().ok, { timeout: 2000, interval: 5 }).toBe(true);
    expect(docker.networks.size).toBe(0);
  });

  it('a creation Docker refused leaves nothing to wait for; one whose connection was lost is looked for again', async () => {
    for (const [stderr, ready] of [['Error response from daemon: all predefined address pools have been fully subnetted', true], ['error during connect: EOF', false]] as const) {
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
      const docker = stateDocker(answer);
      const { executor, job } = await setup(docker.run, { checks: BOTH, revision: NOTES });
      const results = await executor.execute(job, jobOf(3000));
      results.forEach(expectValidResult);
      expect(starts(docker)).toBe(1);
      expect(results[1]).toMatchObject({ outcome: 'error', observations: [], summary: 'The lab could not start the app, so the check did not run.' });
      expect(results[1]!.reason).toContain('of an earlier check of this review are gone');
      expect(results[2]!.outcome).toBe('nothing_flagged');
      expect(executor.readiness().ok).toBe(false);
    });

    it('waits a little for that cleanup, and runs once it is confirmed', async () => {
      let first = true;
      const docker = stateDocker((args) => {
        if (args[0] !== 'run' || !args.includes('-d') || !first) return undefined;
        first = false;
        // It appears although its command was stopped.
        docker.containers.set('dddddddddddd', labelsOf(args));
        return cutOff;
      });
      const { executor, job } = await setup(docker.run, { checks: BOTH, revision: NOTES, abortRecheckMs: 50 });
      const results = await executor.execute(job, makeContext().ctx);
      expect(results[0]!.outcome).toBe('error');
      expect(results[1]!.reason ?? '').not.toContain('earlier check');
      expect(starts(docker)).toBe(2);
      expect(docker.containers.size).toBe(0);
      expect(executor.readiness().ok).toBe(true);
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

  it('regression: a worker-wide retry waits while a job runs, so it cannot remove that job\'s containers', async () => {
    let downForSweep = true;
    let release!: () => void;
    const probeGate = new Promise<void>((resolve) => (release = resolve));
    let probeStarted!: () => void;
    const started = new Promise<void>((resolve) => (probeStarted = resolve));
    const docker = stateDocker(async (args) => {
      if (args[0] === 'ps' && args.includes('--format') && downForSweep) return { code: 1, stdout: '', stderr: 'daemon busy' };
      if (args[0] === 'run' && args.includes('--rm')) {
        probeStarted();
        await probeGate;
      }
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    expect((await executor.recoverLeftovers()).docker.confirmed).toBe(false);
    downForSweep = false;

    // The engine would not start a job now; run one anyway to prove the retry stays away from it.
    const running = executor.execute(job, makeContext().ctx);
    await started;
    const appContainers = docker.containers.size;
    expect(appContainers).toBeGreaterThan(0);
    await executor.retryCleanup();
    expect(docker.containers.size).toBe(appContainers);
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

  it('regression: leaves the containers of a worker from before the owner label alone until no job can be that old', async () => {
    const docker = stateDocker();
    docker.containers.set('aaaaaaaaaaaa', unowned);
    docker.networks.set('bbbbbbbbbbbb', unowned);
    docker.containers.set('cccccccccccc', unowned);
    docker.created.set('aaaaaaaaaaaa', ago(1));
    docker.created.set('bbbbbbbbbbbb', ago(1));
    docker.created.set('cccccccccccc', ago(5));
    const { executor } = await setup(docker.run);
    const { docker: outcome } = await executor.recoverLeftovers();
    expect(outcome).toMatchObject({ found: { containers: 1, networks: 0 }, removed: { containers: 1, networks: 0 }, confirmed: true });
    expect([...docker.containers.keys(), ...docker.networks.keys()]).toEqual(['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
    // They are not this worker's, so they do not keep it from working.
    expect(executor.readiness()).toEqual({ ok: true, detail: null });

    await executor.lookForStrays();
    expect(docker.containers.size + docker.networks.size).toBe(2);
    docker.created.set('aaaaaaaaaaaa', ago(3));
    docker.created.set('bbbbbbbbbbbb', ago(3));
    await executor.lookForStrays();
    expect(docker.containers.size + docker.networks.size).toBe(0);
  });

  it('an old unlabelled container that cannot be removed does not keep the worker from working', async () => {
    const docker = stateDocker((args) => (args[0] === 'rm' ? { code: 1, stdout: '', stderr: 'permission denied' } : undefined));
    docker.containers.set('aaaaaaaaaaaa', unowned);
    docker.created.set('aaaaaaaaaaaa', ago(5));
    const { executor } = await setup(docker.run);
    expect((await executor.recoverLeftovers()).docker).toMatchObject({ found: { containers: 1 }, removed: { containers: 0 }, confirmed: true });
    expect(executor.readiness().ok).toBe(true);
  });

  it('regression: a sweep whose worker lost its lock gives Docker no further command, and removes no files', async () => {
    let held = true;
    const docker = stateDocker((args) => {
      // Another worker takes over while Docker answers the listing.
      if (args[0] === 'ps') held = false;
      return undefined;
    });
    docker.containers.set('aaaaaaaaaaaa', owned('abcdefabcdef'));
    const { executor, workDir } = await setup(docker.run, { held: () => held });
    mkdirSync(path.join(workDir, `job-${OWNER}-Ab12Cd`), { recursive: true });
    await executor.recoverLeftovers();
    await executor.retryCleanup();
    await executor.lookForStrays();
    expect(docker.calls).toHaveLength(1);
    expect(docker.containers.size).toBe(1);
    expect(readdirSync(workDir)).toHaveLength(1);
    expect(executor.readiness()).toMatchObject({ ok: false, detail: expect.stringContaining('does not hold the lock') });
  });

  it('regression: finds what Docker finished creating long after its check was cleaned up, and leaves a running check alone', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let probing!: () => void;
    const started = new Promise<void>((resolve) => (probing = resolve));
    const docker = stateDocker(async (args) => {
      if (args[0] !== 'run' || !args.includes('--rm')) return undefined;
      probing();
      await gate;
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    const running = executor.execute(job, makeContext().ctx);
    await started;
    const [app, network] = [[...docker.containers.keys()][0]!, [...docker.networks.keys()][0]!];
    docker.containers.set('dddddddddddd', owned('0123456789ab'));
    docker.networks.set('eeeeeeeeeeee', owned('ba9876543210'));
    await executor.lookForStrays();
    expect([...docker.containers.keys()]).toEqual([app]);
    expect([...docker.networks.keys()]).toEqual([network]);
    expect(executor.readiness().ok).toBe(true);
    release();
    expect((await running)[0]?.outcome).toBe('pass');
  });

  it('is not ready while something it found cannot be removed', async () => {
    let stuck = true;
    const docker = stateDocker((args) => (args[0] === 'rm' && stuck ? { code: 1, stdout: '', stderr: 'device or resource busy' } : undefined));
    const { executor } = await setup(docker.run);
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
      expect(docker.calls.some((args) => args[0] === 'network' || args[0] === 'run' || args[0] === 'image')).toBe(false);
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
      if (args[0] === 'run' && args.includes('--rm')) {
        return ok(`${JSON.stringify({ reachable: true, signIn: { status: 302, cookieCount: 1 }, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 }, submissions: [1, 2, 3, 4].map(() => ({ status: 303, accepted: true })), error: null })}\n`);
      }
      if (args[0] === 'logs') return ok('listening\n');
      return undefined;
    });
    const { executor, job } = await setup(docker.run, { checks: [CHECK_INPUT_NOT_LOGGED], revision: 'team-notes/rev-2-quiet-logs' });
    const [result] = await executor.execute(job, makeContext().ctx);
    expect(result?.outcome).toBe('pass');
    const runs = docker.calls.filter((args) => args[0] === 'run');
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

  it('regression: recovery removes this worker\'s (and pre-upgrade) scratch directories once no container is left', async () => {
    const docker = stateDocker();
    const { executor, workDir } = await setup(docker.run);
    seedScratch(workDir);
    const recovered = await executor.recoverLeftovers();
    expect(recovered.scratchRemoved).toBe(2);
    expect(readdirSync(workDir).sort()).toEqual(KEPT);
  });

  it('regression: keeps scratch directories while a container may still use them, and removes them once a retry confirms', async () => {
    let down = true;
    const docker = stateDocker((args) => (down && args[0] === 'ps' ? { code: 1, stdout: '', stderr: 'no answer' } : undefined));
    const { executor, workDir } = await setup(docker.run);
    seedScratch(workDir);
    expect((await executor.recoverLeftovers()).scratchRemoved).toBe(0);
    expect(readdirSync(workDir)).toHaveLength(6);

    down = false;
    await executor.retryCleanup();
    expect(executor.readiness().ok).toBe(true);
    expect(readdirSync(workDir).sort()).toEqual(KEPT);
  });

  it('names job scratch directories with the owner, and removes them after the job', async () => {
    let seen: string[] = [];
    const docker = stateDocker((args) => {
      if (args[0] === 'run' && args.includes('-d')) seen = readdirSync(path.dirname(path.dirname(mountedAt(args, '/app'))));
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run);
    await executor.execute(job, makeContext().ctx);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(new RegExp(`^job-${OWNER}-[0-9A-Za-z]{6}$`));
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('regression: a container that Docker gets to only after the job cannot bring the directory of the job back', async () => {
    let late: string[] = [];
    const docker = stateDocker((args) => {
      if (args[0] !== 'run' || !args.includes('-d')) return undefined;
      late = args;
      return { code: 1, stdout: '', stderr: 'error during connect: EOF' };
    });
    const { executor, job, workDir } = await setup(docker.run);
    await executor.execute(job, makeContext().ctx);
    expect(readdirSync(workDir)).toEqual([]);
    // What Docker does with a source that does not exist: `-v` makes it, as root; `--mount` refuses the container.
    for (const [i, flag] of late.entries()) if (flag === '-v' || flag === '--volume') mkdirSync(late[i + 1]!.split(':')[0]!, { recursive: true });
    expect(readdirSync(workDir)).toEqual([]);
    expect(late[late.indexOf('--mount') + 1]).toMatch(/^type=bind,"source=.*\/src",target=\/app,readonly$/);
  });
});
