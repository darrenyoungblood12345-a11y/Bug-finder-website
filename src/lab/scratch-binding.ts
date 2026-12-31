/** Durable association between a jobs directory and its one scratch directory.
 * Adoption is a separate operator action, never an automatic startup fallback.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireWorkerLock, WorkerLockError } from './worker-lock.ts';

export const SCRATCH_BINDING_FILE = '.scratch-binding';
type Identity = { version: 1; path: string; dev: string; ino: string };
class ScratchBindingError extends Error {}
const sanitized = (error: unknown): ScratchBindingError => error instanceof ScratchBindingError
  ? error : new ScratchBindingError('Scratch binding unavailable or invalid; stop and investigate before adoption or startup.');

function identity(workDir: string): Identity {
  if (!path.isAbsolute(workDir)) throw new ScratchBindingError('Scratch directory must be an absolute path');
  const canonical = fs.realpathSync(workDir);
  const stat = fs.statSync(canonical, { bigint: true });
  if (!stat.isDirectory()) throw new ScratchBindingError('Scratch path is not a directory');
  fs.accessSync(canonical, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  return { version: 1, path: canonical, dev: String(stat.dev), ino: String(stat.ino) };
}

function readBinding(jobsDir: string): Identity {
  const file = path.join(jobsDir, SCRATCH_BINDING_FILE);
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch {
    throw new ScratchBindingError('Scratch binding unavailable; stop and investigate. If unbound, explicitly adopt only after checking all prior scratch locations.');
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()) || stat.size > 4096) {
      throw new ScratchBindingError('Scratch binding must be a private, owned regular file with one link');
    }
    const bytes = Buffer.alloc(4097);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    if (used > 4096) throw new ScratchBindingError('Invalid scratch binding');
    const value: unknown = JSON.parse(bytes.subarray(0, used).toString('utf8'));
    if (!value || typeof value !== 'object') throw new ScratchBindingError('Invalid scratch binding');
    const record = value as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'dev,ino,path,version' || record.version !== 1 || typeof record.path !== 'string' || !path.isAbsolute(record.path) || path.normalize(record.path) !== record.path || typeof record.dev !== 'string' || !/^\d+$/.test(record.dev) || typeof record.ino !== 'string' || !/^\d+$/.test(record.ino)) throw new ScratchBindingError('Invalid scratch binding');
    // An interrupted adoption can leave a complete but not yet durable record.
    fs.fsyncSync(fd);
    const dir = fs.openSync(jobsDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    return record as Identity;
  } finally { fs.closeSync(fd); }
}

export function verifyScratchBinding(jobsDir: string, workDir: string): void {
  try {
    const binding = readBinding(jobsDir);
    const actual = identity(workDir);
    if (binding.path !== actual.path || binding.dev !== actual.dev || binding.ino !== actual.ino) {
      throw new ScratchBindingError('Scratch binding mismatch: configured work directory changed or was replaced; stop and investigate the original scratch directory');
    }
  } catch (error) { throw sanitized(error); }
}

/** Explicit, offline operator adoption; never overwrite or repair an existing record. */
export function adoptScratchBinding(jobsDir: string, workDir: string): void {
  try { adopt(jobsDir, workDir); } catch (error) { throw sanitized(error); }
}

function adopt(jobsDir: string, workDir: string): void {
  if (!path.isAbsolute(jobsDir)) throw new ScratchBindingError('Jobs directory must be an absolute path');
  let lock;
  try { lock = acquireWorkerLock(jobsDir, undefined, { requireGuard: true }); }
  catch (error) {
    if (error instanceof WorkerLockError) throw new ScratchBindingError('Exclusive worker guard unavailable; adoption refused.');
    throw error;
  }
  try {
    const binding = identity(workDir);
    if (!lock.held()) throw new Error('Worker lock lost before scratch adoption');
    const fd = fs.openSync(path.join(jobsDir, SCRATCH_BINDING_FILE), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(binding)}\n`);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const dir = fs.openSync(jobsDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    if (!lock.held()) throw new Error('Worker lock lost during scratch adoption; investigate before starting');
    verifyScratchBinding(jobsDir, workDir);
  } finally { lock.release(); }
}

function isEntrypoint(): boolean {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]!) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (isEntrypoint()) {
  const [command, jobsDir, workDir, ...extra] = process.argv.slice(2);
  if (command !== 'adopt' || !jobsDir || !workDir || extra.length) {
    console.error('Usage: node src/lab/scratch-binding.ts adopt /absolute/jobs/dir /absolute/work/dir');
    process.exitCode = 1;
  } else {
    try {
      adoptScratchBinding(jobsDir, workDir);
      console.log('Scratch binding adopted. Start the worker with the same directories.');
    } catch (error) { console.error(`Scratch adoption failed: ${sanitized(error).message}`); process.exitCode = 1; }
  }
}
