/**
 * Starting the agent manager with one container per user, in an order that is safe when a
 * second copy is started by mistake, or while `npm run agents:move` runs:
 *
 * 1. Take the lock of the agents' storage folder. Somebody else holds it: stop, touching nothing.
 * 2. Bind the listening socket. Taken (by a manager from before this lock, or by another
 *    program): stop, before Docker is asked anything. Until step 3 is done, whoever asks is
 *    told that the manager is still starting.
 * 3. Take stock of what Docker runs, and bring the agent door up.
 *
 * The lock is held until the last piece of work with Docker is done. Kept apart from
 * manager-main.ts so the order can be tested.
 */
import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { AgentManagerConfig } from '../config.ts';
import { ProcessLockError, acquireProcessLock } from '../core/process-lock.ts';
import type { LockProbe, ProcessLock } from '../core/process-lock.ts';
import { ContainerError, MANAGER_LOCK_FILE, createContainerProvisioner, defaultDockerRun } from './containers.ts';
import type { ContainerProvisioner, DockerRun } from './containers.ts';
import { createManagerServer } from './manager.ts';

/**
 * Takes the lock that everything which starts or stops the agents' containers holds. The
 * folder is not made here: a missing one is told as what it is (see requireStorage in
 * containers.ts).
 */
export function lockAgentStorage(dataDir: string, probe?: LockProbe): ProcessLock {
  if (fs.statSync(dataDir, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new ContainerError('storage_missing', 'The folder for the storage of the agents is not there.');
  }
  return acquireProcessLock(dataDir, { file: MANAGER_LOCK_FILE, holder: 'agent manager or agents:move run', guards: 'storage folder' }, probe);
}

/** Another starter that does not know the guard can take the lock over just after we took it (see breakStaleLock in process-lock.ts). Checked before Docker is touched. */
export function assertStillHeld(lock: ProcessLock): void {
  if (!lock.held()) throw new ProcessLockError(`Another agent manager took over the lock ${lock.path} while this one was starting; this one is not starting.`);
}

/**
 * Whether a holder that has started may go on. A lock file that was only deleted by hand is
 * nobody else's, and no reason to stop serving, also where the file is all there is of the lock;
 * one that names another process is.
 */
export const notTakenOver = (lock: ProcessLock) => (): boolean => lock.held() || !fs.existsSync(lock.path);

export interface ManagerStartOptions {
  config: AgentManagerConfig;
  logger: { info(msg: string): void; warn(msg: string): void };
  /** For tests: a fake Docker with the door behind it, no waiting, and a lock probe. */
  run?: DockerRun;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  lockProbe?: LockProbe;
}

export interface RunningManager {
  lock: ProcessLock;
  containers: ContainerProvisioner;
  server: FastifyInstance;
  /** Stops the server, lets the work with Docker that is under way end, then gives up the lock. */
  stop(): Promise<void>;
}

export async function startContainerManager(options: ManagerStartOptions): Promise<RunningManager> {
  const { config, logger } = options;
  const settings = config.containers;
  if (settings === null) throw new Error('the container settings are missing');

  const lock = lockAgentStorage(settings.dataDir, options.lockProbe);
  if (lock.warning) logger.warn(lock.warning);
  // A crash leaves the file behind; the next start sees that its process is gone.
  const releaseOnExit = () => lock.release();
  process.once('exit', releaseOnExit);

  let ready = false;
  const containers = createContainerProvisioner({
    settings,
    run: options.run ?? defaultDockerRun(settings.dockerBin),
    fetch: options.fetch,
    sleep: options.sleep,
    logger,
    owned: notTakenOver(lock),
  });
  const server = createManagerServer({ containers, sharedSecret: config.sharedSecret, onError: (message) => logger.warn(message), ready: () => ready });
  const stop = async () => {
    await server.close().catch(() => undefined);
    await containers.stop();
    process.removeListener('exit', releaseOnExit);
    lock.release();
  };
  try {
    await server.listen({ host: config.host, port: config.port });
    const address = server.server.address();
    logger.info(`agent manager listening on ${config.host}:${typeof address === 'object' && address !== null ? address.port : config.port}, not ready yet`);
    logger.info(`one container per user: at most ${settings.maxRunning} running, stopped after ${Math.round(settings.idleMs / 1000)} s without a question, ${settings.storageCapMb} MB of storage each`);
    assertStillHeld(lock);
    await containers.start();
    ready = true;
  } catch (error) {
    await stop();
    throw error;
  }
  const health = await containers.health();
  if (health.ok) logger.info('ready');
  else logger.warn(`no agent can be served yet: ${health.problem}`);
  return { lock, containers, server, stop };
}
