import fs, { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import { loadWorkerConfig } from '../../src/config.ts';
import type { WorkerConfig } from '../../src/config.ts';
import { startWorker } from '../../src/lab/worker-startup.ts';
import type { RunningWorker } from '../../src/lab/worker-startup.ts';
import { systemProbe } from '../../src/core/process-lock.ts';
import type { LockProbe } from '../../src/core/process-lock.ts';
import { WorkerLockError } from '../../src/lab/worker-lock.ts';
import { adoptScratchBinding, SCRATCH_BINDING_FILE } from '../../src/lab/scratch-binding.ts';
import * as jobStore from '../../src/lab/job-store.ts';
import { makeJob } from '../lab-checks/helpers.ts';
import { makeTempDirs, stateDocker, writeProbeDir, writeSnapshot } from '../lab-checks/docker-fakes.ts';

const temps = makeTempDirs();
const workers: RunningWorker[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const worker of workers.splice(0)) await worker.stop();
  temps.cleanup();
});

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

function configFor(dataDir: string, overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  const config = loadWorkerConfig({ LAB_SHARED_SECRET: 'x'.repeat(40), DATA_DIR: dataDir });
  return { ...config, host: '127.0.0.1', port: 0, ...overrides };
}

function adoptFor(config: WorkerConfig): void {
  mkdirSync(config.jobsDir, { recursive: true });
  mkdirSync(config.workDir, { recursive: true });
  adoptScratchBinding(config.jobsDir, config.workDir);
}

function portOf(worker: RunningWorker): number {
  return (worker.server.server.address() as AddressInfo).port;
}

/** Starts a worker whose app check hangs in the probe until `release()`. */
async function startBusyWorker(dataDir: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let probing!: () => void;
  const probeStarted = new Promise<void>((resolve) => (probing = resolve));
  const docker = stateDocker(async (args) => {
    if (args[0] === 'start' && docker.isProbe(args.at(-1)!)) {
      probing();
      await gate;
    }
    return undefined;
  });
  const config = configFor(dataDir);
  adoptFor(config);
  mkdirSync(config.snapshotDir, { recursive: true });
  const snapshotId = await writeSnapshot(config.snapshotDir, 'demo-shop/rev-2-httponly-set');
  const worker = await startWorker({ config, logger: quiet, sourceReviewer: null, trafficWriters: [], run: docker.run, probeDir: writeProbeDir(temps.make()) });
  workers.push(worker);
  const job = makeJob({ repository: 'example-org/shop-app', commitSha: 'b'.repeat(40), snapshotId, checks: [CHECK_SESSION_COOKIE_HTTPONLY] });
  job.mode = 'live';
  const accepted = worker.engine.submit(job);
  await probeStarted;
  return { worker, docker, config, release, jobId: accepted.job_id };
}

function jobFiles(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(dir)) if (name.endsWith('.json')) files[name] = readFileSync(path.join(dir, name), 'utf8');
  return files;
}

describe('lab worker startup', () => {
  it.each(['missing', 'mismatch'] as const)('rejects a %s scratch binding before opening the store or calling Docker', async (scenario) => {
    const config = configFor(temps.make());
    mkdirSync(config.jobsDir, { recursive: true });
    mkdirSync(config.workDir, { recursive: true });
    if (scenario === 'mismatch') {
      adoptFor(config);
      config.workDir = path.join(temps.make(), 'other-work');
      mkdirSync(config.workDir);
    }
    const leftover = path.join(config.jobsDir, '.job_abcdefgh12.ab12.tmp');
    writeFileSync(leftover, 'preserve');
    const openStore = vi.spyOn(jobStore, 'createFileJobStore');
    const docker = stateDocker();
    await expect(startWorker({ config, logger: quiet, sourceReviewer: null, trafficWriters: [], run: docker.run }))
      .rejects.toThrow(scenario === 'missing' ? /adopt/i : /mismatch/i);
    expect(docker.calls).toEqual([]);
    expect(openStore).not.toHaveBeenCalled();
    expect(readFileSync(leftover, 'utf8')).toBe('preserve');
  });

  it('starts in order: lock, socket, sweep of its own leftovers, then jobs', async () => {
    const dataDir = temps.make();
    const docker = stateDocker();
    const config = configFor(dataDir);
    adoptFor(config);
    const worker = await startWorker({ config, logger: quiet, sourceReviewer: null, trafficWriters: [], run: docker.run });
    workers.push(worker);
    expect(worker.lock.held()).toBe(true);
    expect(readdirSync(config.jobsDir)).toContain('worker.lock');
    expect(worker.engine.health().ok).toBe(true);
    expect(docker.calls.slice(0, 1)).toEqual([['ps', '-a', '--no-trunc', '--filter', 'label=bug-finder-lab=1', '--format', '{{.ID}} {{.Label "bug-finder-worker"}}']]);

    await worker.stop();
    workers.splice(0);
    expect(readdirSync(config.jobsDir)).not.toContain('worker.lock');
  });

  it('regression: a second start on the same jobs directory during a review stops before touching containers or jobs', async () => {
    const dataDir = temps.make();
    const first = await startBusyWorker(dataDir);
    expect(first.worker.engine.status(first.jobId)?.state).toBe('running');
    const containersBefore = new Map(first.docker.containers);
    const recordsBefore = jobFiles(first.config.jobsDir);

    const second = stateDocker();
    // Both workers live in this test process: the second one poses as another process.
    const lockProbe = { ...systemProbe, pid: process.pid + 1_000_000 };
    const attempt = startWorker({ config: configFor(dataDir), logger: quiet, sourceReviewer: null, trafficWriters: [], run: second.run, lockProbe });
    await expect(attempt).rejects.toThrow(WorkerLockError);
    expect(second.calls).toEqual([]);
    expect(jobFiles(first.config.jobsDir)).toEqual(recordsBefore);
    expect(first.docker.containers).toEqual(containersBefore);
    expect(first.worker.lock.held()).toBe(true);

    first.release();
    await first.worker.engine.idle();
    expect(first.worker.engine.status(first.jobId)?.state).toBe('complete');
  });

  it('regression: a second worker whose socket is taken exits before its sweep and its job recovery', async () => {
    const first = await startBusyWorker(temps.make());

    // Another jobs directory, so the lock is free, but the same address.
    const otherData = temps.make();
    const otherConfig = configFor(otherData, { port: portOf(first.worker) });
    adoptFor(otherConfig);
    // A job record that startup recovery would requeue: a copy of the first worker's running job.
    const [name, body] = Object.entries(jobFiles(first.config.jobsDir))[0]!;
    expect(JSON.parse(body).state).toBe('running');
    const interrupted = { name, body };
    writeFileSync(path.join(otherConfig.jobsDir, interrupted.name), interrupted.body);
    const second = stateDocker();
    await expect(startWorker({ config: otherConfig, logger: quiet, sourceReviewer: null, trafficWriters: [], run: second.run })).rejects.toThrow(/EADDRINUSE|address already in use/);
    expect(second.calls).toEqual([]);
    expect(readdirSync(otherConfig.jobsDir).sort()).toEqual([SCRATCH_BINDING_FILE, interrupted.name, 'worker.lock.guard'].sort()); // guard is empty, and stays
    expect(readFileSync(path.join(otherConfig.jobsDir, interrupted.name), 'utf8')).toBe(interrupted.body);

    expect(first.docker.containers.size).toBeGreaterThan(0);
    first.release();
    await first.worker.engine.idle();
    expect(first.worker.engine.status(first.jobId)?.state).toBe('complete');
  });

  it('regression: two workers on one Docker host sweep only their own containers', async () => {
    const first = await startBusyWorker(temps.make());
    const running = [...first.docker.containers.keys()];
    expect(running.length).toBeGreaterThan(0);

    // A second worker, with its own jobs directory and port, talking to the same Docker.
    const config = configFor(temps.make());
    adoptFor(config);
    const worker = await startWorker({ config, logger: quiet, sourceReviewer: null, trafficWriters: [], run: first.docker.run });
    workers.push(worker);
    expect([...first.docker.containers.keys()]).toEqual(running);

    first.release();
    await first.worker.engine.idle();
    expect(first.worker.engine.status(first.jobId)?.state).toBe('complete');
  });

  it('regression: a second worker leaves the review of an older one, which puts no owner on its containers, alone', async () => {
    const docker = stateDocker();
    docker.containers.set('aaaaaaaaaaaa', { 'bug-finder-lab': '1', 'bug-finder-job': 'abcdefabcdef' });
    docker.networks.set('bbbbbbbbbbbb', { 'bug-finder-lab': '1', 'bug-finder-job': 'abcdefabcdef' });
    const config = configFor(temps.make());
    adoptFor(config);
    const worker = await startWorker({ config, logger: quiet, sourceReviewer: null, trafficWriters: [], run: docker.run });
    workers.push(worker);
    expect(docker.containers.size + docker.networks.size).toBe(2);
    expect(worker.engine.health().ok).toBe(true);
  });

  it('regression: a start that loses its lock while it sweeps gives Docker no further command and recovers no job', async () => {
    const config = configFor(temps.make());
    adoptFor(config);
    const docker = stateDocker((args) => {
      if (args[0] !== 'ps') return undefined;
      docker.containers.set('aaaaaaaaaaaa', { 'bug-finder-lab': '1' });
      // Taken over by a worker of a version that knows the lock file only.
      writeFileSync(path.join(config.jobsDir, 'worker.lock'), JSON.stringify({ pid: 400, token: '4'.repeat(32), bootId: null, procStart: null, startedAt: '' }));
      return undefined;
    });
    await expect(startWorker({ config, logger: quiet, sourceReviewer: null, trafficWriters: [], run: docker.run })).rejects.toThrow(WorkerLockError);
    expect(docker.calls).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(config.jobsDir, 'worker.lock'), 'utf8')).pid).toBe(400);
  });

  it('regression: a start whose lock another starter takes over right after it took it stops before touching jobs or Docker', async () => {
    const config = configFor(temps.make());
    adoptFor(config);
    const lockPath = path.join(config.jobsDir, 'worker.lock');
    const machine = (pid: number): LockProbe => ({ pid, bootId: () => 'boot-a', procStart: (p) => (p === 100 ? null : String(p)), pidExists: (p) => p !== 100 });
    // A stale lock from process 100, which is gone, and a temp file the job store would remove as it opens.
    const recordOf = (pid: number) => JSON.stringify({ pid, token: String(pid).padStart(32, '0'), bootId: 'boot-a', procStart: String(pid), startedAt: '' });
    writeFileSync(lockPath, recordOf(100));
    const leftover = '.job_abcdefgh12.ab12.tmp';
    writeFileSync(path.join(config.jobsDir, leftover), '{}');

    // B and C are workers of a version that knows the lock file only. As soon as this worker (A)
    // has linked its lock into place: B, acting on its older reading of the stale lock, moves A's
    // lock aside, C creates its own in the gap, and B cannot put A's back.
    const link = fs.linkSync.bind(fs);
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      link(from, to);
      if (to !== lockPath) return;
      vi.mocked(fs.linkSync).mockRestore();
      const aside = `${lockPath}.stale-bbbbbbbbbbbb`;
      fs.renameSync(lockPath, aside);
      writeFileSync(lockPath, recordOf(400));
      fs.rmSync(aside);
    });

    const docker = stateDocker();
    const attempt = startWorker({ config, logger: quiet, sourceReviewer: null, trafficWriters: [], run: docker.run, lockProbe: machine(200) });
    await expect(attempt).rejects.toThrow(WorkerLockError);
    expect(docker.calls).toEqual([]);
    expect(readdirSync(config.jobsDir)).toContain(leftover);
    // C's lock is left alone.
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(400);
  });
});
