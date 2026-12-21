/**
 * Exclusive ownership of a lab worker's jobs directory, held for the life of the process.
 *
 * A second worker started on the same jobs directory must not sweep the first one's
 * containers or recover its running jobs, so the worker takes this lock before it does
 * either, and exits if it cannot. Node has no portable `flock`, so the lock is a file
 * created with an atomic hard link (it either appears complete or not at all) that names
 * the owning process. A lock left by a crashed worker is taken over only when that process
 * is known to be gone.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const WORKER_LOCK_FILE = 'worker.lock';

export interface WorkerLock {
  readonly path: string;
  /**
   * Stable name for what this lock guards (derived from the jobs directory's real path).
   * Containers, networks and scratch directories carry it, so one worker only ever
   * cleans up its own.
   */
  readonly ownerKey: string;
  /** Whether the lock file on disk is still this process's. */
  held(): boolean;
  /** Removes the lock file if it is still this process's. Safe to call more than once. */
  release(): void;
}

export class WorkerLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerLockError';
  }
}

export interface LockRecord {
  pid: number;
  token: string;
  bootId: string | null;
  /** Process start time from /proc, in clock ticks since boot. Linux only. */
  procStart: string | null;
  startedAt: string;
}

export interface LockProbe {
  pid: number;
  bootId(): string | null;
  procStart(pid: number): string | null;
  /** True when a process with this pid exists (whoever owns it). */
  pidExists(pid: number): boolean;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export const systemProbe: LockProbe = {
  pid: process.pid,
  bootId: () => readText('/proc/sys/kernel/random/boot_id')?.trim() || null,
  procStart(pid) {
    const stat = readText(`/proc/${pid}/stat`);
    if (!stat) return null;
    // "pid (comm) state ppid ...": comm may hold spaces or parentheses, so split after the last ')'.
    // Field 22 overall (starttime) is the 20th field after the command name.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[19] ?? null;
  },
  pidExists(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM: it exists but belongs to someone else.
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
};

function parseRecord(text: string | null): LockRecord | null {
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as Partial<LockRecord>;
    if (!Number.isInteger(value.pid) || (value.pid as number) <= 0 || typeof value.token !== 'string' || value.token.length < 16) return null;
    return {
      pid: value.pid as number,
      token: value.token,
      bootId: typeof value.bootId === 'string' ? value.bootId : null,
      procStart: typeof value.procStart === 'string' ? value.procStart : null,
      startedAt: typeof value.startedAt === 'string' ? value.startedAt : '',
    };
  } catch {
    return null;
  }
}

/** Whether the process that wrote `record` may still be running. Errs on the side of "alive". */
export function lockOwnerAlive(record: LockRecord, probe: LockProbe): boolean {
  const bootId = probe.bootId();
  // Written before the last reboot: that process is gone, whatever now has its pid.
  if (record.bootId && bootId && record.bootId !== bootId) return false;
  // Our own pid, before we wrote anything: a previous process (for example in a container,
  // where the worker is often pid 1) that had the same number.
  if (record.pid === probe.pid) return false;
  if (!probe.pidExists(record.pid)) return false;
  // The pid exists; when we can tell, check it is the same process and not a reused number.
  if (record.procStart) {
    const now = probe.procStart(record.pid);
    if (now !== null && now !== record.procStart) return false;
  }
  return true;
}

export function ownerKeyFor(dir: string): string {
  return createHash('sha256').update(fs.realpathSync(dir)).digest('hex').slice(0, 16);
}

/**
 * Takes the lock in `dir` (which must exist) or throws WorkerLockError naming the reason.
 * Touches nothing else in the directory.
 */
export function acquireWorkerLock(dir: string, probe: LockProbe = systemProbe): WorkerLock {
  const lockPath = path.join(dir, WORKER_LOCK_FILE);
  const token = randomBytes(16).toString('hex');
  const record: LockRecord = {
    pid: probe.pid,
    token,
    bootId: probe.bootId(),
    procStart: probe.procStart(probe.pid),
    startedAt: new Date().toISOString(),
  };
  const ownerKey = ownerKeyFor(dir);

  const held = () => parseRecord(readText(lockPath))?.token === token;
  const lock: WorkerLock = {
    path: lockPath,
    ownerKey,
    held,
    release() {
      if (!held()) return;
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Already gone.
      }
    },
  };

  for (let attempt = 0; attempt < 5; attempt++) {
    if (tryCreate(lockPath, record)) {
      removeStaleTemps(dir, token, probe);
      return lock;
    }

    const text = readText(lockPath);
    if (text === null) continue; // Removed between our attempt and the read: try again.
    const existing = parseRecord(text);
    if (!existing) {
      throw new WorkerLockError(
        `The lock file ${lockPath} exists but cannot be read. If no lab worker is running on this jobs directory, delete the file and start again.`,
      );
    }
    if (lockOwnerAlive(existing, probe)) {
      throw new WorkerLockError(
        `Another lab worker (process ${existing.pid}) holds ${lockPath}. Only one worker may use a jobs directory; this one is not starting. ` +
          `If no lab worker is running on this jobs directory (process ${existing.pid} is then another program that reused the number), delete ${lockPath} and start again.`,
      );
    }
    breakStaleLock(lockPath, existing);
  }
  throw new WorkerLockError(`Could not take the lock ${lockPath}: other workers kept starting at the same time.`);
}

const TEMP_FILE = /^worker\.lock\.([0-9a-f]{32})\.tmp$/;
/** An unreadable temp file this old is not one a starter is writing right now. */
const UNREADABLE_TEMP_AGE_MS = 60_000;

/**
 * Removes temp files that a start killed between writing and removing them left behind:
 * those naming a process that is gone, and unreadable ones too old to be mid-write. A temp
 * file of a starter that may still be running is kept. Never throws.
 */
function removeStaleTemps(dir: string, ownToken: string, probe: LockProbe): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = TEMP_FILE.exec(name);
    if (!match || match[1] === ownToken) continue;
    const file = path.join(dir, name);
    try {
      const record = parseRecord(readText(file));
      const stale = record
        ? record.token === match[1] && !lockOwnerAlive(record, probe)
        : Date.now() - fs.statSync(file).mtimeMs > UNREADABLE_TEMP_AGE_MS;
      if (stale) fs.rmSync(file, { force: true });
    } catch {
      // Gone already, or not ours to remove.
    }
  }
}

/** Creates the lock file complete or not at all. False when one already exists. */
function tryCreate(lockPath: string, record: LockRecord): boolean {
  const temp = `${lockPath}.${record.token}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    fs.linkSync(temp, lockPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/**
 * Moves a dead worker's lock aside. Two workers can find the same stale lock at once: the
 * rename is atomic, and the content check afterwards makes sure we moved the stale lock and
 * not a fresh one another worker created in between. If we did move a fresh one, it is put
 * back and we give up.
 *
 * One interleaving still leaves two workers believing they hold the lock: A takes over the
 * stale lock; B, acting on its older reading, moves A's new lock aside; C creates a lock in
 * that gap, so B cannot put A's back. C's lock is then the one on disk, and A finds out
 * through held(). The start code checks held() before each step that touches jobs or
 * Docker (src/lab/worker-startup.ts), so A stops there.
 */
export function breakStaleLock(lockPath: string, stale: LockRecord): void {
  const aside = `${lockPath}.stale-${randomBytes(6).toString('hex')}`;
  try {
    fs.renameSync(lockPath, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // Someone else moved it.
    throw err;
  }
  const moved = parseRecord(readText(aside));
  if (moved?.token === stale.token) {
    fs.rmSync(aside, { force: true });
    return;
  }
  try {
    fs.linkSync(aside, lockPath);
  } catch {
    // A third worker created a lock in the meantime; it holds it now.
  } finally {
    fs.rmSync(aside, { force: true });
  }
  throw new WorkerLockError(`Another lab worker took ${lockPath} while this one was starting; this one is not starting.`);
}
