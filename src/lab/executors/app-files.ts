/**
 * How an app under test gets its files. Many apps write into their own folder: a small database, a
 * `data` or `uploads` directory. So the app runs in a copy of its source, in memory, that is gone
 * with the container. The files of the job on the lab machine are only ever mounted read-only.
 */
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';

/** Where the app runs, and what its messages name (see src/lab/checks/output-lines.ts). */
export const APP_DIR = '/app';
/** Where the source is mounted when the app runs in a copy of it. */
export const APP_SOURCE_DIR = '/src';
const PACKAGES = 'node_modules';

/** Files that are larger than this together, or more than this many, are not copied. */
export const MAX_COPIED_BYTES = 32 * 1024 * 1024;
export const MAX_COPIED_FILES = 5_000;
/**
 * The size of the copy's file system: the source and at least twice as much again. It counts towards
 * the memory limit of the container, like /tmp.
 */
const COPY_FLAGS = 'rw,noexec,nosuid,nodev,size=96m,mode=0755';

/** Runs in the container, as the app's user. The packages are mounted in the copy, not copied. */
const COPY_SOURCE = `require('node:fs').cpSync('${APP_SOURCE_DIR}', '${APP_DIR}', { recursive: true, filter: (from) => from !== '${APP_SOURCE_DIR}/${PACKAGES}' })`;

export interface AppFiles {
  /** Flags of `docker run`. */
  flags: string[];
  /** What the container runs, given the arguments of `node`. */
  command(nodeArgs: readonly string[]): string[];
  /** Whether the app can write into its folder. */
  writable: boolean;
}

/**
 * A read-only mount of a directory of the job. Not `-v`: when Docker creates the container only
 * after the job is over and its directory gone, `-v` makes the directory again, as root, and a worker
 * under its own account can never remove it. With `--mount` Docker refuses to create the container.
 */
export function bindMount(source: string, target: string): string[] {
  // The value is a line of CSV, so a path with a comma or a quote in it needs quotes.
  return ['--mount', `type=bind,"source=${source.replaceAll('"', '""')}",target=${target},readonly`];
}

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

/** A native program or module. It could not run from the copy, which is mounted noexec. */
async function isNative(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(ELF.length), 0, ELF.length, 0);
    return bytesRead === ELF.length && buffer.equals(ELF);
  } finally {
    await handle.close();
  }
}

/** Whether the source in `dir`, apart from its packages, is small enough to copy and works from there. */
async function canCopy(dir: string, signal: AbortSignal): Promise<boolean> {
  let bytes = 0;
  let files = 0;
  const left = [dir];
  for (let current = left.pop(); current !== undefined; current = left.pop()) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (signal.aborted) throw signal.reason;
      if (current === dir && entry.name === PACKAGES) continue;
      const full = path.join(current, entry.name);
      if (++files > MAX_COPIED_FILES) return false;
      if (entry.isDirectory()) {
        left.push(full);
        continue;
      }
      bytes += (await lstat(full)).size;
      if (bytes > MAX_COPIED_BYTES || (await isNative(full))) return false;
    }
  }
  return true;
}

/**
 * How the container of an app gets the files in `dir`. `user` is the numeric uid:gid it runs as.
 * A source that cannot be copied is mounted read-only as it is: such an app starts when it does not
 * write into its folder.
 */
export async function appFiles(dir: string, user: string, signal: AbortSignal): Promise<AppFiles> {
  if (!(await canCopy(dir, signal))) {
    return { flags: [...bindMount(dir, APP_DIR), '-w', APP_DIR], command: (nodeArgs) => ['node', ...nodeArgs], writable: false };
  }
  const packages = path.join(dir, PACKAGES);
  const hasPackages = await lstat(packages).then((stat) => stat.isDirectory(), () => false);
  const [uid, gid] = user.split(':');
  return {
    flags: [
      '--tmpfs', `${APP_DIR}:${COPY_FLAGS},uid=${uid},gid=${gid}`,
      ...bindMount(dir, APP_SOURCE_DIR),
      ...(hasPackages ? bindMount(packages, `${APP_DIR}/${PACKAGES}`) : []),
      '-w', APP_DIR,
    ],
    // `exec`, so that the app is the process that Docker signals and whose exit code it reports.
    // The arguments are passed as they are, never as part of the script.
    command: (nodeArgs) => ['sh', '-c', 'node -e "$0" && exec node "$@"', COPY_SOURCE, ...nodeArgs],
    writable: true,
  };
}
