/**
 * Telling the installs on one Docker daemon apart (AGENT_ISOLATION=containers).
 *
 * Container, network and volume names are shared by everything on a daemon. So an install has
 * a name of its own (AGENT_INSTANCE) that is part of everything it makes there, and an id: made
 * once, kept in its storage folder and put as a label on what it makes. An install that finds
 * another one's id under its own name, or storage volumes that all lead to another folder, must
 * touch nothing: it would stop the other's containers and write to the other's storage.
 *
 * Of two installs that start at the same moment, neither finds anything of the other yet. So each
 * first makes one volume with a fixed name and its id on it. Docker makes a volume of a name only
 * once and leaves one that is there as it is: whose id is on it afterwards has the name.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { syncDirectory } from '../core/sync-directory.ts';

/** The install whose users' containers, networks and volumes carry no prefix, as before installs had names. */
export const DEFAULT_INSTANCE = 'bugfinder';
export const INSTANCE_NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** A user's container, its network, or its volume with the place it is mounted at, as an argument of a Docker command. */
const USER_RESOURCE = /^bfu-[0-9a-f]{24}(?=$|-net$|:\/)/;

export interface InstallNames {
  door: string;
  /** The volume that says whose the name is. Nothing is ever kept in it. */
  claim: string;
  /** An argument of a Docker command, with the install's name on it when it names something of a user's. */
  inDocker(arg: string): string;
  /** The other way round: what Docker lists, by the name it has in requests, in the door's routes and in the storage folder. */
  fromDocker(name: string): string;
  /** The interface of a user's network on this machine: `bfu` and 12 characters, as long as an interface name may be. */
  bridge(container: string): string;
  /** A name the container is given on its network, when the door would not find it by the container's own. */
  alias(container: string): string | null;
}

export function installNames(instance: string): InstallNames {
  if (!INSTANCE_NAME.test(instance)) throw new Error('the instance name must be lowercase letters, digits and dashes');
  const prefix = instance === DEFAULT_INSTANCE ? '' : `${instance}-`;
  return {
    door: `${instance}-door`,
    claim: `${instance}-install`,
    inDocker: (arg) => (USER_RESOURCE.test(arg) ? prefix + arg : arg),
    fromDocker: (name) => (name.startsWith(prefix) ? name.slice(prefix.length) : name),
    bridge: (container) => `bfu${(prefix === '' ? container.slice(4) : createHash('sha256').update(`${instance}:${container}`, 'utf8').digest('hex')).slice(0, 12)}`,
    alias: (container) => (prefix === '' ? null : container),
  };
}

// ---- the install's id ------------------------------------------------------------------------

export const INSTALL_ID_FILE = 'install-id';
const INSTALL_ID = /^[0-9a-f]{32}$/;

/** Where the operator writes the id that a storage folder without one is to go on with (see confirmedId). */
export const CONFIRM_FILE = `${INSTALL_ID_FILE}.confirm`;
/** What was confirmed that way, when, and what was known then: one line for each time, never taken away. */
export const CONFIRMED_LOG = `${INSTALL_ID_FILE}.log`;

/** The id kept in a storage folder. Null when there is none, or nothing that could be one. */
export const readInstallId = (dataDir: string): string | null => idIn(path.join(dataDir, INSTALL_ID_FILE));

/**
 * The id that the operator says a storage folder without one belongs to. The manager asks for it
 * when nothing it can see ties the folder to what Docker has. A wrong folder that is taken once
 * stays the storage of that install.
 */
export const confirmedId = (dataDir: string): string | null => idIn(path.join(dataDir, CONFIRM_FILE));

/**
 * On the disk when this returns, the line and the name of the file, before anything is changed because
 * of it. What Docker has survives a power failure on its own, and shows from then on that the folder
 * belongs to the install: a note that was lost would never be asked for again. So when either cannot
 * be made sure of, this throws, and the folder must not be taken.
 */
export function logConfirmation(dataDir: string, line: string): void {
  const handle = fs.openSync(path.join(dataDir, CONFIRMED_LOG), 'a', 0o600);
  try {
    fs.writeFileSync(handle, `${line}\n`);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  if (!syncDirectory(dataDir)) throw new Error(`The confirmation cannot be noted for certain: the file system of ${dataDir} does not let a program make sure that a new file is kept. Nothing was changed.`);
}

/** It counts once: a folder that loses its id again later is asked about again. */
export const dropConfirmation = (dataDir: string): void => fs.rmSync(path.join(dataDir, CONFIRM_FILE), { force: true });

function idIn(file: string): string | null {
  try {
    const id = fs.readFileSync(file, 'utf8').trim();
    return INSTALL_ID.test(id) ? id : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export const newInstallId = (): string => randomBytes(16).toString('hex');

/** On the disk when this returns: what is made next carries the id for as long as it exists. */
export function writeInstallId(dataDir: string, id: string): void {
  const file = path.join(dataDir, INSTALL_ID_FILE);
  const staged = `${file}.new`;
  const handle = fs.openSync(staged, 'w', 0o600);
  try {
    fs.writeSync(handle, `${id}\n`);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  fs.renameSync(staged, file);
  // Where that cannot be done, the claim in Docker still names this folder.
  syncDirectory(dataDir);
}

// ---- where a user's storage is ---------------------------------------------------------------

/** Whether two paths are the same folder, by name or by what they lead to. */
export function sameFolder(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Whether a user's folder has something in it. One that this account may not look into has
 * been given to a container's user, so a container has kept something there.
 */
export function holdsData(folder: string): boolean {
  try {
    return fs.readdirSync(folder).length > 0;
  } catch (error) {
    return ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');
  }
}

/**
 * What a folder is, whatever path leads to it: its device and number, as `stat -c %d:%i` prints
 * them, also inside a container that has it mounted. A folder that was moved away and made again
 * under the same name, or a link that leads somewhere else now, has another. Null when there is none.
 */
export function folderId(folder: string): string | null {
  const seen = fs.statSync(folder, { bigint: true, throwIfNoEntry: false });
  return seen?.isDirectory() ? `${seen.dev}:${seen.ino}` : null;
}

/** Where a volume leads: to the folder it should, to another one whose content was copied to where it should, or to another one. */
export type VolumePlace = 'here' | 'copied' | 'elsewhere';

export function placeOf(device: string, home: string): VolumePlace {
  if (sameFolder(device, home)) return 'here';
  return holdsData(home) ? 'copied' : 'elsewhere';
}

// ---- whose the things under this install's name are ---------------------------------------------

export interface Evidence {
  /** The id in this install's storage folder, or the one the operator confirmed for it. */
  ownId: string | null;
  /** Every id found on what Docker has under this install's name. Older versions put none. */
  ids: ReadonlySet<string>;
  /** Whether there are containers, running or not: something that would be taken away from its owner. */
  containers: boolean;
  /** The door was started with exactly this install's settings, its secret among them. */
  sameDoor: boolean;
  /** Where the users' storage volumes lead, one entry for each. */
  volumes: readonly VolumePlace[];
  /** The storage folder that what was made under the name says it was made for. Null when it says none: older versions did not. */
  madeFor: 'here' | 'elsewhere' | null;
  /** There is nothing under the name but the claim to it. */
  bare: boolean;
  /** An agent manager has kept things in this storage folder before. */
  usedBefore: boolean;
}

/**
 * Whether what Docker has under this install's name is this install's. `id` is the one it is
 * known by, null when nothing carries one yet.
 */
export function judgeOwner(seen: Evidence): { ours: true; id: string | null } | { ours: false } {
  const { ownId, ids, volumes } = seen;
  const dataHere = volumes.some((place) => place !== 'elsewhere');
  const dataElsewhere = volumes.includes('elsewhere');
  // Every user's storage is in another folder: another install's, or this one's before its folder was changed without copying it.
  if (dataElsewhere && !dataHere) return { ours: false };
  if ([...ids].some((id) => id !== ownId)) {
    // The folder may have been copied, or put back from a backup, without the file that holds the
    // id. An empty one is no such folder: it may be the place of a drive that is not mounted. It is
    // no matter when Docker has nothing either: then a first start ended before the id was written.
    const [only] = ids;
    // Something has to tie this folder to what Docker has: a user's volume that leads here, or the
    // folder's own path. A door with this install's settings and secret does not. It says which
    // install it is, and nothing about the folder, which may be another install's backup or a wrong
    // one of this. Then only the operator can say it.
    const madeForHere = seen.madeFor === 'here';
    const known = ownId === null && ids.size === 1 && !dataElsewhere && (seen.usedBefore ? dataHere || madeForHere : madeForHere && seen.bare);
    return known && only !== undefined ? { ours: true, id: only } : { ours: false };
  }
  if (ids.size > 0 || seen.sameDoor || !seen.containers) return { ours: true, id: ownId };
  // Containers from a version that gave no ids, behind a door with other settings: the storage tells.
  if (dataHere ? !dataElsewhere : seen.usedBefore) return { ours: true, id: ownId };
  return { ours: false };
}
