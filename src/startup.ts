/**
 * Starting the website, in an order that is safe when a second copy is started by mistake, or a
 * new version before the old one has stopped:
 *
 * 1. Take the database's lock. Another website holds it: stop, touching nothing.
 * 2. Open the database (which upgrades it) and build the services. Nothing is cleaned up yet.
 * 3. Bind the port. Taken: stop. The lock alone does not cover this: a website of a version from
 *    before the lock holds only its port, and may be in the middle of an answer.
 * 4. Take up what an earlier process left unfinished, then answer requests.
 *
 * Kept apart from server.ts so the order can be tested.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { composeServices, consoleLogger } from './compose.ts';
import type { ServiceOverrides, Services } from './compose.ts';
import { realTarget } from './config.ts';
import type { AppConfig } from './config.ts';
import { ProcessLockError, acquireProcessLock } from './core/process-lock.ts';
import type { LockProbe, ProcessLock } from './core/process-lock.ts';
import { buildApp } from './web/app.ts';

/** The website cannot run here now. The message says why, and what to do, to whoever started it. */
export class WebsiteStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebsiteStartError';
  }
}

export interface RunningWebsite {
  services: Services;
  app: FastifyInstance;
  /** Stops the services, which closes the database, and then gives up the lock. The app must be closed first. */
  close(): Promise<void>;
}

/**
 * The lock is next to the database file and has its name, so that a demo site and a live one can
 * go on sharing a DATA_DIR: each has a database of its own there.
 */
function lockDatabase(databasePath: string, probe: LockProbe | undefined): ProcessLock {
  const database = realTarget(databasePath);
  try {
    return acquireProcessLock(path.dirname(database), { file: `${path.basename(database)}.lock`, holder: 'website', guards: 'database' }, probe);
  } catch (err) {
    if (!(err instanceof ProcessLockError)) throw err;
    throw new WebsiteStartError(`${err.message} If one is running, stop it first, or give this one a DATA_DIR of its own.`);
  }
}

export async function startWebsite(config: AppConfig, options: { overrides?: ServiceOverrides; lockProbe?: LockProbe } = {}): Promise<RunningWebsite> {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const lock = lockDatabase(config.databasePath, options.lockProbe);
  if (lock.warning) (options.overrides?.logger ?? consoleLogger).warn(lock.warning);
  // A crash leaves the file behind; the next start sees that its process is gone.
  const releaseOnExit = () => lock.release();
  process.once('exit', releaseOnExit);
  const release = () => {
    process.removeListener('exit', releaseOnExit);
    lock.release();
  };

  // Another starter that does not know the guard can take the lock over just after we took it (see
  // breakStaleLock in src/core/process-lock.ts). Checked before each step that touches what an
  // earlier site left.
  const stillHeld = () => {
    if (!lock.held()) throw new WebsiteStartError(`Another website took over the lock ${lock.path} while this one was starting; this one is not starting.`);
  };

  let services: Services | null = null;
  let app: FastifyInstance | null = null;
  try {
    stillHeld();
    services = composeServices(config, options.overrides, { identity: lock.identity, probe: options.lockProbe });
    app = buildApp(services);
    const { start } = services;
    const { server } = app;
    // On the event, and not once listen() has returned: the event comes before the first request,
    // so no question can get ahead of the clean-up.
    const started = new Promise<void>((resolve, reject) => {
      server.once('listening', () => {
        try {
          stillHeld();
          start();
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    });
    const listening = app.listen({ host: config.host, port: config.port }).catch((err: unknown) => {
      throw new WebsiteStartError(`Could not listen on port ${config.port}: ${err instanceof Error ? err.message : 'unknown error'}`);
    });
    await Promise.all([started, listening]);
  } catch (err) {
    await app?.close().catch(() => undefined);
    await services?.close().catch(() => undefined);
    release();
    throw err;
  }

  const running = services;
  return {
    services: running,
    app,
    async close() {
      await running.close();
      release();
    },
  };
}
