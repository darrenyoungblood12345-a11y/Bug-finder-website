/**
 * Starting a lab worker, in an order that is safe when a second copy is started by mistake:
 *
 * 1. Take the jobs directory's lock. Another worker holds it: stop, touching nothing.
 * 2. Verify the previously adopted scratch binding; otherwise stop without opening jobs or Docker.
 * 3. Bind the listening socket. Taken: stop, before any container or job is touched.
 * 4. Recheck the binding, then remove this worker's leftover containers, networks and scratch directories.
 * 5. Recover interrupted jobs and start taking work.
 *
 * Kept apart from worker-main.ts so the order can be tested.
 */
import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { WorkerConfig } from '../config.ts';
import { createDockerExecutor, defaultDockerRun } from './executors/docker.ts';
import type { DockerExecutor, DockerRun } from './executors/docker.ts';
import { fetchFromRegistry } from './dependencies.ts';
import type { FetchPackage } from './dependencies.ts';
import { createFileJobStore } from './job-store.ts';
import { createLabEngine } from './engine.ts';
import type { LabEngine, SourceReviewer } from './ports.ts';
import type { TrafficWriter } from './traffic.ts';
import { acquireWorkerLock, WorkerLockError } from './worker-lock.ts';
import type { LockProbe, WorkerLock } from './worker-lock.ts';
import { createWorkerServer } from './worker-server.ts';
import { verifyScratchBinding } from './scratch-binding.ts';

export interface WorkerLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface WorkerStartOptions {
  config: WorkerConfig;
  logger: WorkerLogger;
  sourceReviewer: SourceReviewer | null;
  trafficWriters: readonly TrafficWriter[];
  /** For tests: a fake container CLI, a stand-in for the npm registry, a lock probe and the probe script folder. */
  run?: DockerRun;
  fetchPackage?: FetchPackage;
  lockProbe?: LockProbe;
  probeDir?: string;
}

export interface RunningWorker {
  lock: WorkerLock;
  executor: DockerExecutor;
  engine: LabEngine;
  server: FastifyInstance;
  /** Stops the server and the engine, then gives up the lock. */
  stop(): Promise<void>;
}

export async function startWorker(options: WorkerStartOptions): Promise<RunningWorker> {
  const { config, logger } = options;
  fs.mkdirSync(config.jobsDir, { recursive: true, mode: 0o700 });

  const lock = acquireWorkerLock(config.jobsDir, options.lockProbe, { requireGuard: true });
  // A crash leaves the file behind; the next start sees that its process is gone.
  const releaseOnExit = () => lock.release();
  process.once('exit', releaseOnExit);

  // Another starter that does not know the guard can take the lock over just after we took it (see
  // breakStaleLock in src/core/process-lock.ts). Checked before each step that touches job records or Docker.
  const stillHeld = () => {
    if (!lock.held()) throw new WorkerLockError(`Another lab worker took over the lock ${lock.path} while this one was starting; this one is not starting.`);
  };

  let executor: DockerExecutor | null = null;
  let engine: LabEngine | null = null;
  let server: FastifyInstance | null = null;
  try {
    stillHeld();
    verifyScratchBinding(config.jobsDir, config.workDir);
    stillHeld();
    executor = createDockerExecutor({
      docker: config.docker,
      snapshotDir: config.snapshotDir,
      workDir: config.workDir,
      ...(options.probeDir ? { probeDir: options.probeDir } : {}),
      sourceReviewer: options.sourceReviewer,
      trafficWriters: options.trafficWriters,
      fetchPackage: config.installDependencies ? (options.fetchPackage ?? fetchFromRegistry) : null,
      run: options.run ?? defaultDockerRun(config.docker.bin),
      owner: lock.ownerKey,
      held: () => {
        if (!lock.held()) return false;
        verifyScratchBinding(config.jobsDir, config.workDir);
        return lock.held();
      },
      logger,
    });
    // The job store removes leftover temp files as it opens.
    stillHeld();
    engine = createLabEngine({
      executor,
      jobs: createFileJobStore(config.jobsDir, { logger }),
      workerId: config.workerId,
      maxAttempts: config.maxAttempts,
      jobTimeoutMs: config.jobTimeoutMs,
      logger,
    });
    server = createWorkerServer({ engine, sharedSecret: config.sharedSecret });
    // Until engine.start() below, the server answers that the worker has not started.
    await server.listen({ host: config.host, port: config.port });

    // Containers, networks and scratch directories a crashed or killed run of this worker
    // left behind are removed before any job runs. Only this worker's: another worker's
    // live review on the same Docker host is left alone. The sweep itself stops as soon as the
    // lock is lost.
    stillHeld();
    verifyScratchBinding(config.jobsDir, config.workDir);
    stillHeld();
    const recovered = await executor.recoverLeftovers();
    stillHeld();
    const { found, removed } = recovered.docker;
    if (found.containers > 0 || found.networks > 0) {
      logger.warn(`found ${found.containers} leftover container(s) and ${found.networks} network(s); confirmed removed ${removed.containers} and ${removed.networks}`);
    }
    if (!recovered.docker.confirmed) logger.warn(`not ready: ${executor.readiness().detail ?? 'cleanup unconfirmed'}`);
    if (recovered.scratchRemoved > 0) logger.warn(`removed ${recovered.scratchRemoved} stale scratch director${recovered.scratchRemoved === 1 ? 'y' : 'ies'}`);

    engine.start();
  } catch (err) {
    executor?.close();
    await server?.close().catch(() => {});
    process.removeListener('exit', releaseOnExit);
    lock.release();
    throw err;
  }

  const running = { executor, engine, server };
  return {
    lock,
    ...running,
    async stop() {
      // An unfinished job stays "running" on disk and is retried (or failed) at the next start.
      await Promise.allSettled([running.server.close(), running.engine.stop()]);
      running.executor.close();
      process.removeListener('exit', releaseOnExit);
      lock.release();
    },
  };
}
