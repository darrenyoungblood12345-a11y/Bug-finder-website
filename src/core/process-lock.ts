/**
 * Exclusive ownership of a directory, held for the life of the process: the lab worker's of
 * its jobs directory (src/lab/worker-lock.ts), the website's of its database, the agent
 * manager's of the agents' storage.
 *
 * A second process started on the same directory must not clean up after, or take over the
 * work of, one that still runs, so each takes its lock before it does either, and exits if it
 * cannot. The lock has two parts:
 *
 *  - The guard, `<file>.guard`: an empty file that the holder keeps locked in the kernel. The
 *    kernel gives it to one process at a time and takes it back when that process ends, however
 *    it ends, so nobody ever has to guess whether its holder is gone. Node has no `flock`;
 *    SQLite, which the site has anyway, locks files on every system, and an open exclusive
 *    transaction is such a lock.
 *  - The lock file: created with an atomic hard link (it either appears complete or not at
 *    all), it names the owning process. It is what a refused start tells the operator, and all
 *    that versions from before the guard know: they respect it, and they are kept out by it. It
 *    is looked at, taken over from a process that is known to be gone, and written only by the
 *    one who has the guard.
 *
 * It tells processes on one machine apart. Two machines must not be given the same directory.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/** Whose lock it is, for the file's name and for what a refused start tells the operator. */
export interface LockSubject {
  /** Name of the lock file in the directory, e.g. "worker.lock". */
  file: string;
  /** What holds it, e.g. "lab worker". */
  holder: string;
  /** What it guards, e.g. "jobs directory". */
  guards: string;
}

export interface ProcessLock {
  readonly path: string;
  /**
   * Stable name for what this lock guards (derived from the directory's real path). What the
   * holder starts elsewhere can carry it, so that a holder only ever cleans up its own.
   */
  readonly ownerKey: string;
  /** Names the holding process, to be kept with what it leaves behind elsewhere. `holderGone` reads it. */
  readonly identity: string;
  /** What to tell the operator when the guard could not be had here and only the lock file counts. Usually null. */
  readonly warning: string | null;
  /**
   * Whether this process still holds the lock: true for as long as it has the guard, unless the
   * lock file names another process (one of a version from before the guard).
   */
  held(): boolean;
  /** Removes the lock file if it is still this process's. Safe to call more than once. */
  release(): void;
}

export class ProcessLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProcessLockError';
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
  /** True when a process with this pid runs (whoever owns it). */
  pidExists(pid: number): boolean;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** What /proc says of a process, from its state on. Linux only; null elsewhere, and when there is no such process. */
function procFields(pid: number): string[] | null {
  const stat = readText(`/proc/${pid}/stat`);
  // "pid (comm) state ppid ...": comm may hold spaces or parentheses, so split after the last ')'.
  return stat ? stat.slice(stat.lastIndexOf(')') + 2).split(' ') : null;
}

export const systemProbe: LockProbe = {
  pid: process.pid,
  bootId: () => readText('/proc/sys/kernel/random/boot_id')?.trim() || null,
  // Field 22 overall (starttime) is the 20th field after the command name.
  procStart: (pid) => procFields(pid)?.[19] ?? null,
  pidExists(pid) {
    // Ended, but its parent has not asked after it yet (it may never do): only the number is left.
    if (procFields(pid)?.[0] === 'Z') return false;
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
  // where the program is often pid 1) that had the same number.
  if (record.pid === probe.pid) return false;
  if (!probe.pidExists(record.pid)) return false;
  // The pid exists; when we can tell, check it is the same process and not a reused number.
  if (record.procStart) {
    const now = probe.procStart(record.pid);
    if (now !== null && now !== record.procStart) return false;
  }
  return true;
}

/** Whether a process that may still be running holds the lock `file` in `dir`. For a directory that is not one's own: nothing is changed there. */
export function lockIsHeld(dir: string, file: string, probe: LockProbe = systemProbe): boolean {
  const record = parseRecord(readText(path.join(dir, file)));
  return record !== null && lockOwnerAlive(record, probe);
}

/**
 * Whether the process a lock's `identity` was given to is known to be gone. False when it may
 * still run, and when `identity` is not one.
 */
export function holderGone(identity: string, probe: LockProbe = systemProbe): boolean {
  const record = parseRecord(identity);
  return record !== null && !lockOwnerAlive(record, probe);
}

export function ownerKeyFor(dir: string): string {
  return createHash('sha256').update(fs.realpathSync(dir)).digest('hex').slice(0, 16);
}

const isMissing = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) === undefined;

/** How long a starter waits for a guard whose holder is not named: it is about to start, or to stop. */
const GUARD_WAIT_MS = 1000;

/** `held` keeps the kernel's lock until it is closed. `unusable`: this file system or this machine has no such locks. */
type Guard = { state: 'held'; close(): void } | { state: 'busy' } | { state: 'unusable'; reason: string };

/**
 * Tries to lock a guard file, waiting at most `waitMs`. Nothing is ever written to it.
 *
 * Nothing else in this process may open the file: the kernel drops a process's lock as soon as
 * that process closes any handle on the file. SQLite knows that and takes care for its own.
 */
function lockGuard(guardPath: string, waitMs: number): Guard {
  if (isMissing(guardPath)) {
    try {
      fs.writeFileSync(guardPath, '', { mode: 0o600, flag: 'wx' });
      // Made by root, for example by a command run by hand: the account the directory belongs to needs it next.
      if (process.getuid?.() === 0) {
        const { uid, gid } = fs.statSync(path.dirname(guardPath));
        try {
          fs.chownSync(guardPath, uid, gid);
        } catch {
          // A root that may not give files away, as in a container without that right. It can lock its own.
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; // Another starter made it.
    }
  }
  const notOurs = () => new ProcessLockError(`The file ${guardPath} cannot be locked: it is another account's, or read-only, or something was written to it. It must be an empty file of the account that runs this. If nothing runs here, delete it and start again.`);
  try {
    // SQLite opens a file it may only read as well, and then takes a lock that several can have.
    fs.accessSync(guardPath, fs.constants.W_OK);
  } catch (err) {
    if (['EACCES', 'EPERM', 'EROFS'].includes((err as NodeJS.ErrnoException).code ?? '')) throw notOurs();
    throw err;
  }
  let db: Database.Database | null = null;
  try {
    db = new Database(guardPath, { timeout: waitMs });
    // No journal file is made beside it.
    db.pragma('journal_mode = MEMORY');
    db.exec('BEGIN EXCLUSIVE');
    const holding = db;
    return { state: 'held', close: () => void holding.close() };
  } catch (err) {
    db?.close();
    const code = err instanceof Database.SqliteError ? err.code : '';
    if (code.startsWith('SQLITE_BUSY')) return { state: 'busy' };
    if (/^SQLITE_(CANTOPEN|READONLY|NOTADB|CORRUPT)/.test(code)) {
      throw notOurs();
    }
    return { state: 'unusable', reason: (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '' };
  }
}

/** Whether files can be locked in `dir` at all: some network file systems call every file "busy". */
function locksWork(dir: string, file: string): boolean {
  const trial = path.join(dir, `${file}.${randomBytes(16).toString('hex')}.tmp`);
  try {
    const guard = lockGuard(trial, 0);
    if (guard.state === 'held') guard.close();
    return guard.state === 'held';
  } finally {
    fs.rmSync(trial, { force: true });
  }
}

/**
 * Takes the lock in `dir` (which must exist) or throws ProcessLockError naming the reason.
 * With requireGuard, never create, replace or clean the lock record without the exclusive guard.
 * The guard file itself may be created even when acquisition fails. This is advisory locking,
 * not a fence against non-cooperating processes or requests already sent to another service.
 */
export function acquireProcessLock(dir: string, subject: LockSubject, probe: LockProbe = systemProbe, options: { requireGuard?: boolean } = {}): ProcessLock {
  const { file, holder, guards } = subject;
  const lockPath = path.join(dir, file);
  const guardPath = `${lockPath}.guard`;

  const refuseIfHeld = () => {
    const existing = parseRecord(readText(lockPath));
    if (existing === null || !lockOwnerAlive(existing, probe)) return;
    throw new ProcessLockError(
      `Another ${holder} (process ${existing.pid}) holds ${lockPath}. Only one ${holder} may use a ${guards}; this one is not starting. ` +
        `If no ${holder} is running on this ${guards} (process ${existing.pid} is then another program that reused the number), delete ${lockPath} and start again.`,
    );
  };

  let guard = lockGuard(guardPath, 0);
  if (guard.state === 'busy') {
    refuseIfHeld();
    // Its holder has not written its name yet, or has just removed it: a moment decides.
    guard = lockGuard(guardPath, GUARD_WAIT_MS);
  }
  if (guard.state === 'busy') {
    refuseIfHeld();
    if (options.requireGuard || locksWork(dir, file)) {
      throw new ProcessLockError(`Another ${holder} is starting or running: it keeps ${guardPath} locked. Only one ${holder} may use a ${guards}; this one is not starting.`);
    }
    guard = { state: 'unusable', reason: 'every file there counts as locked' };
  }

  if (options.requireGuard && guard.state !== 'held') {
    throw new ProcessLockError('Exclusive worker guard unavailable; lock acquisition refused.');
  }

  try {
    return takeLockFile(dir, subject, probe, guard, refuseIfHeld);
  } catch (err) {
    if (guard.state === 'held') guard.close();
    throw err;
  }
}

function takeLockFile(dir: string, { file, holder, guards }: LockSubject, probe: LockProbe, guard: Exclude<Guard, { state: 'busy' }>, refuseIfHeld: () => void): ProcessLock {
  const lockPath = path.join(dir, file);
  const token = randomBytes(16).toString('hex');
  const record: LockRecord = {
    pid: probe.pid,
    token,
    bootId: probe.bootId(),
    procStart: probe.procStart(probe.pid),
    startedAt: new Date().toISOString(),
  };

  let released = false;
  const named = () => parseRecord(readText(lockPath))?.token === token;
  const lock: ProcessLock = {
    path: lockPath,
    ownerKey: ownerKeyFor(dir),
    identity: JSON.stringify(record),
    warning:
      guard.state === 'held'
        ? null
        : `files in ${dir} cannot be locked (${guard.reason}): two copies started in the same moment may not be told apart there. Never start a second ${holder} on this ${guards}.`,
    // A lock file that was only deleted, by hand, is nobody else's while this process has the guard.
    held: () => !released && (named() || (guard.state === 'held' && isMissing(lockPath))),
    release() {
      if (released) return;
      if (named()) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Already gone.
        }
      }
      released = true;
      // The file stays: one that came and went could be locked by two processes, each its own.
      if (guard.state === 'held') guard.close();
    },
  };

  for (let attempt = 0; attempt < 5; attempt++) {
    if (tryCreate(lockPath, record)) {
      removeStaleTemps(dir, file, token, probe);
      return lock;
    }

    let text = '';
    try {
      text = fs.readFileSync(lockPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // Removed between our attempt and the read: try again.
    }
    const existing = parseRecord(text);
    if (!existing) {
      throw new ProcessLockError(
        `The lock file ${lockPath} exists but cannot be read. If no ${holder} is running on this ${guards}, delete the file and start again.`,
      );
    }
    refuseIfHeld();
    breakStaleLock(lockPath, existing, holder);
  }
  throw new ProcessLockError(`Could not take the lock ${lockPath}: others kept starting at the same time.`);
}

const TEMP_FILE = /^\.([0-9a-f]{32})\.tmp$/;
/** An unreadable temp file this old is not one a starter is writing right now. */
const UNREADABLE_TEMP_AGE_MS = 60_000;

/**
 * Removes temp files that a start killed between writing and removing them left behind:
 * those naming a process that is gone, and unreadable ones too old to be mid-write. A temp
 * file of a starter that may still be running is kept. Never throws.
 */
function removeStaleTemps(dir: string, lockFile: string, ownToken: string, probe: LockProbe): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = name.startsWith(lockFile) ? TEMP_FILE.exec(name.slice(lockFile.length)) : null;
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
  // On the disk before it gets its name. After a power cut there could otherwise be a lock file
  // with nothing in it, which no later start takes over.
  fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx', flush: true });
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
 * Moves a dead process's lock file aside. Starters that have the guard do this one after the
 * other. Those of a version from before the guard, and all of them where files cannot be locked,
 * can find the same stale file at once: the rename is atomic, and the content check afterwards
 * makes sure we moved the stale file and not a fresh one another starter created in between. If
 * we did move a fresh one, it is put back and we give up.
 *
 * Without the guard one interleaving still leaves two starters believing they hold the lock: A
 * takes over the stale one; B, acting on its older reading, moves A's new one aside; C creates
 * one in that gap, so B cannot put A's back. C's is then the one on disk, and A finds out
 * through held(). So start code checks held() before each step that touches what the lock
 * guards (see src/lab/worker-startup.ts), and A stops there.
 */
export function breakStaleLock(lockPath: string, stale: LockRecord, holder: string): void {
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
    // A third starter created a lock in the meantime; it holds it now.
  } finally {
    fs.rmSync(aside, { force: true });
  }
  throw new ProcessLockError(`Another ${holder} took ${lockPath} while this one was starting; this one is not starting.`);
}
