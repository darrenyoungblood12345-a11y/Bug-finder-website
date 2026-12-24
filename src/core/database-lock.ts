import path from 'node:path';
import { realTarget } from '../config.ts';
import { acquireProcessLock } from './process-lock.ts';
import type { LockProbe, ProcessLock } from './process-lock.ts';

/**
 * The lock of a website's database: held by the website for as long as it runs, and by a command
 * that must not run beside one. It is next to the database file and has its name, so that a demo
 * site and a live one can go on sharing a DATA_DIR: each has a database of its own there. Throws
 * ProcessLockError when another process has it.
 */
export function lockDatabase(databasePath: string, probe?: LockProbe): ProcessLock {
  const database = realTarget(databasePath);
  return acquireProcessLock(path.dirname(database), { file: `${path.basename(database)}.lock`, holder: 'website', guards: 'database' }, probe);
}
