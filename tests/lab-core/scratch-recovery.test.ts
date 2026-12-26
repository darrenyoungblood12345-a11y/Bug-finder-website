import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import { createDockerExecutor } from '../../src/lab/executors/docker.ts';
import type { DockerExecutor, DockerRun } from '../../src/lab/executors/docker.ts';
import { makeContext, makeJob } from '../lab-checks/helpers.ts';
import { makeTempDirs, stateDocker, TEST_DOCKER, writeProbeDir, writeSnapshot } from '../lab-checks/docker-fakes.ts';

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return { ...real, rm: vi.fn(real.rm), readdir: vi.fn(real.readdir) };
});
const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

const OWNER = 'ownerkey-tests';
const STALE = `job-${OWNER}-Ab12Cd`;
const temps = makeTempDirs();
const executors: DockerExecutor[] = [];
afterEach(() => {
  vi.mocked(fsp.rm).mockImplementation(real.rm);
  vi.mocked(fsp.readdir).mockImplementation(real.readdir as typeof fsp.readdir);
  for (const executor of executors.splice(0)) executor.close();
  temps.cleanup();
});

async function setup(run: DockerRun, cleanupRetryMs = 60_000) {
  const snapshotDir = temps.make();
  const workDir = path.join(temps.make(), 'work');
  const snapshotId = await writeSnapshot(snapshotDir, 'demo-shop/rev-2-httponly-set');
  const executor = createDockerExecutor({ docker: TEST_DOCKER, snapshotDir, workDir, probeDir: writeProbeDir(temps.make()), sourceReviewer: null, run, owner: OWNER, cleanupRetryMs });
  executors.push(executor);
  const job = makeJob({ repository: 'example-org/shop-app', commitSha: 'a'.repeat(40), snapshotId, checks: [CHECK_SESSION_COOKIE_HTTPONLY, CHECK_COOKIE_FLAGS_SOURCE] });
  job.mode = 'live';
  return { executor, job, workDir };
}

function seedStale(workDir: string): void {
  mkdirSync(path.join(workDir, STALE), { recursive: true });
  writeFileSync(path.join(workDir, STALE, 'server.js'), '// private source\n');
}

/** Holds the next call of a mocked function until `open()`. */
function gate() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const waiting = new Promise<void>((resolve) => (reached = resolve));
  return { open, waiting, pass: () => (reached(), opened) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe('docker executor: recovery and new jobs do not overlap', () => {
  it('stays not ready after the containers are gone until the scratch directories are gone too', async () => {
    let down = true;
    const docker = stateDocker((args) => (down && args[0] === 'ps' ? { code: 1, stdout: '', stderr: 'no answer' } : undefined));
    const { executor, workDir } = await setup(docker.run);
    seedStale(workDir);
    await executor.recoverLeftovers();
    down = false;

    const removal = gate();
    vi.mocked(fsp.rm).mockImplementation(async (...args) => {
      await removal.pass();
      return real.rm(...args);
    });
    const retry = executor.retryCleanup();
    await removal.waiting;
    expect(executor.readiness().ok).toBe(false);
    removal.open();
    await retry;
    expect(executor.readiness()).toEqual({ ok: true, detail: null });
    expect(readdirSync(workDir)).toEqual([]);
  });

  it.each(['startup recovery', 'retry'])('a job that arrives while scratch directories are being listed (%s) waits, and keeps its own directory', async (when) => {
    let down = when === 'retry';
    const probe = gate();
    const docker = stateDocker(async (args) => {
      if (down && args[0] === 'ps') return { code: 1, stdout: '', stderr: 'no answer' };
      // Holds the job in its probe, so its directory is in use for as long as the test needs.
      if (args[0] === 'run' && args.includes('--rm')) await probe.pass();
      return undefined;
    });
    const { executor, job, workDir } = await setup(docker.run);
    seedStale(workDir);
    if (down) await executor.recoverLeftovers();
    down = false;
    const listing = gate();
    vi.mocked(fsp.readdir).mockImplementation((async (dir: string, options?: { withFileTypes: true }) => {
      if (dir === workDir) await listing.pass();
      return real.readdir(dir, options!);
    }) as unknown as typeof fsp.readdir);
    const recovery = when === 'retry' ? executor.retryCleanup() : executor.recoverLeftovers();
    await listing.waiting;
    const running = executor.execute(job, makeContext().ctx);
    await settle();
    const early = readdirSync(workDir);
    listing.open();
    await recovery;
    await probe.waiting;
    // The stale directory is gone, and the one the job is using is not.
    const live = readdirSync(workDir);
    probe.open();
    const outcomes = (await running).map((r) => r.outcome);
    expect(live).toHaveLength(1);
    expect(live).not.toContain(STALE);
    expect(outcomes).toEqual(['pass', 'nothing_flagged']);
    // Nothing of the job may exist before that: the listing under way would take it for a leftover.
    expect(early).toEqual([STALE]);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('a job that arrives while leftover containers are being removed waits, and keeps its own containers', async () => {
    const listing = gate();
    let first = true;
    const docker = stateDocker(async (args) => {
      if (args[0] === 'ps' && first) {
        first = false;
        await listing.pass();
      }
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    const recovery = executor.recoverLeftovers();
    await listing.waiting;
    const running = executor.execute(job, makeContext().ctx);
    await settle();
    expect(docker.calls.some((args) => args[0] === 'run')).toBe(false);
    listing.open();
    await recovery;
    expect((await running)[0]?.outcome).toBe('pass');
  });

  it('a job waiting for recovery can still be stopped', async () => {
    const listing = gate();
    const docker = stateDocker(async (args) => {
      if (args[0] === 'ps') await listing.pass();
      return undefined;
    });
    const { executor, job } = await setup(docker.run);
    const recovery = executor.recoverLeftovers();
    const controller = new AbortController();
    const running = executor.execute(job, makeContext(controller.signal).ctx);
    controller.abort(new Error('stopped'));
    await expect(running).rejects.toThrow('stopped');
    listing.open();
    await recovery;
  });
});

describe('docker executor: scratch directories that cannot be removed', () => {
  const refuse = async () => {
    throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
  };

  it('a stale one keeps the worker not ready until a retry removes it', async () => {
    const { executor, workDir } = await setup(stateDocker().run, 5);
    seedStale(workDir);
    vi.mocked(fsp.rm).mockImplementation(refuse);
    expect(await executor.recoverLeftovers()).toMatchObject({ docker: { confirmed: true }, scratchRemoved: 0 });
    expect(executor.readiness()).toMatchObject({ ok: false, detail: expect.stringContaining('scratch') });
    vi.mocked(fsp.rm).mockImplementation(real.rm);
    await expect.poll(() => executor.readiness().ok, { timeout: 2000, interval: 10 }).toBe(true);
    expect(existsSync(path.join(workDir, STALE))).toBe(false);
  });

  it('an unreadable scratch folder is not taken as empty', async () => {
    const { executor, workDir } = await setup(stateDocker().run);
    seedStale(workDir);
    vi.mocked(fsp.readdir).mockImplementation(refuse);
    await executor.recoverLeftovers();
    expect(executor.readiness().ok).toBe(false);
    vi.mocked(fsp.readdir).mockImplementation(real.readdir as typeof fsp.readdir);
    await executor.retryCleanup();
    expect(executor.readiness().ok).toBe(true);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('a finished job keeps its results, and its directory is retried instead of forgotten', async () => {
    const { executor, job, workDir } = await setup(stateDocker().run);
    vi.mocked(fsp.rm).mockImplementation(refuse);
    const results = await executor.execute(job, makeContext().ctx);
    expect(results[0]?.outcome).toBe('pass');
    expect(readdirSync(workDir)).toHaveLength(1);
    expect(executor.readiness()).toMatchObject({ ok: false, detail: expect.stringContaining('scratch') });
    vi.mocked(fsp.rm).mockImplementation(real.rm);
    await executor.retryCleanup();
    expect(readdirSync(workDir)).toEqual([]);
    expect(executor.readiness()).toEqual({ ok: true, detail: null });
  });
});
