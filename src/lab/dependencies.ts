/**
 * Puts the npm packages of an app where the app finds them, without running anything.
 *
 * A stranger's repository decides what is installed, and an ordinary install runs what that names:
 * install scripts, git, a build. So the lab never runs npm. It reads package-lock.json as data,
 * downloads the packages it names from the npm registry and from nowhere else, compares each one
 * with the hash in the lock file, and unpacks it the way it unpacks a snapshot. The first code of
 * a package that runs is what the app itself loads, inside its container without a network.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { chmod, cp, mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { rootFilesIn } from './checks/root-files.ts';
import type { RootFiles } from './checks/root-files.ts';
import { detectStack } from './checks/stack.ts';
import { JobFailure } from './ports.ts';
import { extractArchive } from './snapshots.ts';

/** The only place packages come from. */
export const REGISTRY_ORIGIN = 'https://registry.npmjs.org';

export interface InstallLimits {
  maxPackages: number;
  /** Of one package as it is downloaded. DOWNLOADS_AT_ONCE of them are held in memory. */
  maxPackageBytes: number;
  maxDownloadBytes: number;
  maxUnpackedBytes: number;
  maxFiles: number;
}

export const INSTALL_LIMITS: InstallLimits = {
  maxPackages: 1500,
  maxPackageBytes: 25 * 1024 * 1024,
  maxDownloadBytes: 200 * 1024 * 1024,
  maxUnpackedBytes: 500 * 1024 * 1024,
  maxFiles: 60_000,
};

const DOWNLOADS_AT_ONCE = 6;
const DOWNLOAD_ATTEMPTS = 2;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_LOCK_BYTES = 10 * 1024 * 1024;
/** npm prefers the first one. They have the same format. */
export const LOCK_FILES = ['npm-shrinkwrap.json', 'package-lock.json'] as const;

/** The dependencies cannot be installed. `outcome` says whether that is so by the lab's rules or because something went wrong. */
export class DependencyError extends Error {
  readonly outcome: 'unsupported' | 'error';
  constructor(outcome: 'unsupported' | 'error', message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DependencyError';
    this.outcome = outcome;
  }
}

const refuse = (message: string) => new DependencyError('unsupported', message);

/** Fetches one package. The address is always below REGISTRY_ORIGIN. */
export type FetchPackage = (url: string, signal: AbortSignal) => Promise<Response>;

/** Redirects are refused: they could lead to any host. */
export const fetchFromRegistry: FetchPackage = (url, signal) =>
  fetch(url, { signal, redirect: 'error', credentials: 'omit', headers: { accept: 'application/octet-stream', 'accept-encoding': 'identity' } });

// ---------------------------------------------------------------------------------------
// Reading the lock file
// ---------------------------------------------------------------------------------------

interface LockedPackage {
  /** Its directory below the app, for example ['node_modules', '@scope', 'name']. */
  dir: string[];
  name: string;
  url: string;
  algorithm: string;
  digest: Buffer;
  /** The files that it names as its programs, by their path in the package. */
  programs: ReadonlySet<string>;
}

export interface InstallPlan {
  packages: LockedPackage[];
  /** Packages that say they have an install script. The lab does not run it, and the app may miss what it makes. */
  scriptsNotRun: string[];
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(files: RootFiles, name: string): Promise<JsonObject | null> {
  const info = await files.stat(name);
  if (!info) return null;
  if (!info.regular) throw refuse(`${name} is not a regular file.`);
  if (info.size > MAX_LOCK_BYTES) throw refuse(`${name} is too large to read.`);
  const text = await files.read(name);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw refuse(`${name} could not be read as JSON.`);
  }
  if (!isObject(parsed)) throw refuse(`${name} is not a JSON object.`);
  return parsed;
}

const MAX_NAME = 214;
const SCOPE = /^@[A-Za-z0-9~_-][A-Za-z0-9._~-]*$/;
const NAME = /^[A-Za-z0-9~_-][A-Za-z0-9._~-]*$/;
const MAX_DIR = 1000;

/** Splits `node_modules/a/node_modules/@b/c` into its parts. Null for anything else, such as a workspace. */
function packageDir(key: string): { dir: string[]; name: string } | null {
  if (key.length > MAX_DIR) return null;
  const parts = key.split('/');
  let name = '';
  for (let i = 0; i < parts.length; ) {
    if (parts[i++] !== 'node_modules') return null;
    const scope = parts[i]?.startsWith('@') ? parts[i++]! : null;
    const own = parts[i++];
    if (own === undefined || own === 'node_modules' || !NAME.test(own) || (scope !== null && !SCOPE.test(scope))) return null;
    name = scope === null ? own : `${scope}/${own}`;
    if (name.length > MAX_NAME) return null;
  }
  return name === '' ? null : { dir: parts, name };
}

/** The address of a package when it is a plain file of the npm registry, rebuilt from its checked parts; else null. */
function registryUrl(resolved: unknown): string | null {
  if (typeof resolved !== 'string' || !URL.canParse(resolved)) return null;
  const url = new URL(resolved);
  if (url.origin !== REGISTRY_ORIGIN || url.username || url.password || url.search || url.hash) return null;
  return /^\/[A-Za-z0-9@%._~+/-]{1,500}\.tgz$/.test(url.pathname) ? `${REGISTRY_ORIGIN}${url.pathname}` : null;
}

/** Strongest first. SHA-1 is not among them: it no longer tells one file from another made to look like it. */
const HASHES = [
  ['sha512', 64],
  ['sha384', 48],
  ['sha256', 32],
] as const;

function strongestHash(integrity: unknown): { algorithm: string; digest: Buffer } | null {
  if (typeof integrity !== 'string') return null;
  for (const [algorithm, length] of HASHES) {
    for (const entry of integrity.split(/\s+/)) {
      if (!entry.startsWith(`${algorithm}-`)) continue;
      const digest = Buffer.from(entry.slice(algorithm.length + 1).split('?')[0]!, 'base64');
      if (digest.length === length) return { algorithm, digest };
    }
  }
  return null;
}

/** npm's `os` and `cpu` lists: names that are allowed, or with "!" in front, names that are not. */
function allows(list: unknown, value: string): boolean {
  const names = (Array.isArray(list) ? list : [list]).filter((name): name is string => typeof name === 'string');
  if (names.includes(`!${value}`)) return false;
  const allowed = names.filter((name) => !name.startsWith('!'));
  return allowed.length === 0 || allowed.includes(value) || allowed.includes('any');
}

/** The files in npm's `bin`: one path, or a path for each command. */
function programsOf(bin: unknown): Set<string> {
  const paths = isObject(bin) ? Object.values(bin) : [bin];
  return new Set(paths.filter((file): file is string => typeof file === 'string').map((file) => path.posix.normalize(file)));
}

/** Names and versions of the packages an app cannot do without. Also npm copies the optional ones into `dependencies`. */
function requiredOf(pkg: JsonObject): Map<string, unknown> {
  const optional = isObject(pkg.optionalDependencies) ? pkg.optionalDependencies : {};
  return new Map(Object.entries(isObject(pkg.dependencies) ? pkg.dependencies : {}).filter(([name]) => !Object.hasOwn(optional, name)));
}

/**
 * What to install for the app in a directory, or with these root files, from its lock file. Only
 * what npm would install for production on the lab's platform. Throws a DependencyError when the lab's rules do not cover it.
 * `arch` is that of the containers, which run on this machine.
 */
export async function readInstallPlan(source: string | RootFiles, limits: InstallLimits = INSTALL_LIMITS, arch: string = process.arch): Promise<InstallPlan> {
  const files = typeof source === 'string' ? rootFilesIn(source) : source;
  let lock: JsonObject | null = null;
  let lockName = '';
  for (lockName of LOCK_FILES) if ((lock = await readJson(files, lockName))) break;
  if (!lock) {
    throw refuse('The app has dependencies but no package-lock.json at the repository root, so nothing says which versions to install. Run "npm install" and commit package-lock.json. The lock files of yarn, pnpm and bun are not supported.');
  }
  if (!isObject(lock.packages)) throw refuse(`${lockName} has the format of an old npm. Run "npm install" with npm 7 or later and commit the file again.`);
  const locked = lock.packages;

  const wanted = requiredOf((await readJson(files, 'package.json')) ?? {});
  const known = requiredOf(isObject(locked['']) ? locked[''] : {});
  const outdated = wanted.size !== known.size || [...wanted].some(([name, version]) => known.get(name) !== version || !Object.hasOwn(locked, `node_modules/${name}`));
  if (outdated) throw refuse(`${lockName} does not match the dependencies in package.json. Run "npm install" and commit ${lockName} again.`);

  const packages: LockedPackage[] = [];
  const scriptsNotRun = new Set<string>();
  for (const [key, entry] of Object.entries(locked)) {
    if (key === '') continue;
    if (!isObject(entry)) throw refuse(`${lockName} has an entry that is not an object.`);
    // A bundled package comes inside the one that needs it.
    if (entry.dev === true || entry.extraneous === true || entry.inBundle === true) continue;
    const place = packageDir(key);
    if (!place) throw refuse(`${lockName} lists a package outside node_modules, as workspaces and local packages do. The lab installs only packages from the npm registry.`);
    const { dir: packagePath, name } = place;
    if ((entry.optional === true || entry.devOptional === true) && !(allows(entry.os, 'linux') && allows(entry.cpu, arch))) continue;
    const url = registryUrl(entry.resolved);
    if (entry.link === true || !url) throw refuse(`The package "${name}" does not come from the npm registry (${REGISTRY_ORIGIN}), and the lab installs packages from nowhere else.`);
    const hash = strongestHash(entry.integrity);
    if (!hash) throw refuse(`${lockName} has no SHA-256 or stronger hash for the package "${name}", so the lab could not tell whether it got the right one.`);
    if (packages.length === limits.maxPackages) throw refuse(`The app needs more than ${limits.maxPackages} packages, which is more than the lab installs.`);
    packages.push({ dir: packagePath, name, url, ...hash, programs: programsOf(entry.bin) });
    if (entry.hasInstallScript === true) scriptsNotRun.add(name);
  }
  // A package before those inside its directory.
  packages.sort((a, b) => a.dir.length - b.dir.length);
  return { packages, scriptsNotRun: [...scriptsNotRun] };
}

// ---------------------------------------------------------------------------------------
// Downloading and unpacking
// ---------------------------------------------------------------------------------------

const mb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;

async function download(pkg: LockedPackage, fetchPackage: FetchPackage, budget: { left: number }, limits: InstallLimits, signal: AbortSignal): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    const timed = AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
    let status = 0;
    try {
      const response = await fetchPackage(pkg.url, timed);
      status = response.status;
      if (status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new Error(`HTTP ${status}`);
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        budget.left -= chunk.length;
        if (size > limits.maxPackageBytes) throw refuse(`The package "${pkg.name}" is larger than ${mb(limits.maxPackageBytes)}, which is more than the lab downloads for one.`);
        if (budget.left < 0) throw refuse(`The app's packages are larger than ${mb(limits.maxDownloadBytes)} together, which is more than the lab downloads.`);
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (!timingSafeEqual(createHash(pkg.algorithm).update(bytes).digest(), pkg.digest)) {
        throw new DependencyError('error', `The package "${pkg.name}" from the npm registry does not have the hash that the lock file gives, so nothing was installed.`);
      }
      return bytes;
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      if (err instanceof DependencyError) throw err;
      const mayPass = status === 0 || status === 200 || status === 429 || status >= 500;
      if (mayPass && attempt < DOWNLOAD_ATTEMPTS) continue;
      const detail = status === 0 || status === 200 ? '' : ` (HTTP ${status})`;
      throw new DependencyError('error', `The package "${pkg.name}" could not be downloaded from the npm registry${detail}.`, { cause: err });
    }
  }
}

/** Installs `plan` below `appDir`, where nobody but the lab has written. Throws a DependencyError. */
export async function installPackages(
  plan: InstallPlan,
  appDir: string,
  options: { fetchPackage: FetchPackage; signal: AbortSignal; limits?: InstallLimits },
): Promise<void> {
  const { fetchPackage, limits = INSTALL_LIMITS } = options;
  const { packages } = plan;
  const root = await realpath(appDir);
  // Ends the other downloads when one step fails.
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  const downloadLeft = { left: limits.maxDownloadBytes };
  let bytesLeft = limits.maxUnpackedBytes;
  let filesLeft = limits.maxFiles;
  const downloads: Array<Promise<Buffer> | null> = [];
  const startUpTo = (end: number) => {
    while (downloads.length < Math.min(end, packages.length)) {
      const next = download(packages[downloads.length]!, fetchPackage, downloadLeft, limits, signal);
      next.catch(() => {});
      downloads.push(next);
    }
  };
  try {
    for (const [i, pkg] of packages.entries()) {
      startUpTo(i + DOWNLOADS_AT_ONCE);
      const archive = await downloads[i]!;
      downloads[i] = null;
      // What the package around it brought along at this place is not what the lock file names.
      await rm(path.join(root, ...pkg.dir), { recursive: true, force: true });
      const unpacked = await extractArchive(Readable.from([archive]), root, {
        below: pkg.dir,
        maxEntries: filesLeft,
        maxTotalBytes: bytesLeft,
        signal,
        what: `package "${pkg.name}"`,
        // As npm does: a package may start a file of its own, and only the app's container can run it.
        mayRun: (file, marked) => marked || pkg.programs.has(file),
      }).catch((err: unknown) => {
        if (signal.aborted) throw signal.reason;
        if (!(err instanceof JobFailure) || err.code !== 'snapshot_invalid') throw err;
        throw refuse(`The package "${pkg.name}" could not be unpacked: it is not a readable archive, or the app's packages together are more than ${limits.maxFiles} files or ${mb(limits.maxUnpackedBytes)}.`);
      });
      filesLeft -= unpacked.entries;
      bytesLeft -= unpacked.bytes;
    }
  } finally {
    stop.abort(new Error('the install ended'));
  }
}

// ---------------------------------------------------------------------------------------
// The app as it is started
// ---------------------------------------------------------------------------------------

export type PreparedApp =
  /** `dir` is what the app is started from. */
  | { ready: true; dir: string; scriptsNotRun: string[] }
  | { ready: false; outcome: 'unsupported' | 'error'; summary: string; reason: string };

export interface PrepareOptions {
  /** The extracted snapshot. It is left as it is, for the checks that read it. */
  sourceDir: string;
  /** Where a copy with the packages goes, when the app has any. Must not exist. */
  runDir: string;
  /** Null: apps with dependencies are not started. */
  fetchPackage: FetchPackage | null;
  signal: AbortSignal;
}

export function unsupportedStack(reason: string): PreparedApp & { ready: false } {
  return { ready: false, outcome: 'unsupported', summary: 'The app was not started because its stack is not supported.', reason };
}

/** Why an app with this many dependencies is not started by a lab that is told to install none. */
export function installsNothing(dependencies: number): string {
  return `package.json lists ${dependencies} dependenc${dependencies === 1 ? 'y' : 'ies'}, and this lab does not install packages.`;
}

/** Decides whether the lab can start the app, and installs its packages when it has any. */
export async function prepareApp({ sourceDir, runDir, fetchPackage, signal }: PrepareOptions): Promise<PreparedApp> {
  const stack = await detectStack(sourceDir);
  if (!stack.supported) return unsupportedStack(stack.reason);
  if (stack.dependencies === 0) return { ready: true, dir: sourceDir, scriptsNotRun: [] };
  if (!fetchPackage) return unsupportedStack(installsNothing(stack.dependencies));
  try {
    const plan = await readInstallPlan(sourceDir);
    await copyWithoutPackages(sourceDir, runDir, signal);
    await installPackages(plan, runDir, { fetchPackage, signal });
    return { ready: true, dir: runDir, scriptsNotRun: plan.scriptsNotRun };
  } catch (err) {
    if (!(err instanceof DependencyError)) throw err;
    if (err.outcome === 'unsupported') return { ...unsupportedStack(err.message), summary: 'The app was not started because the lab cannot install its dependencies.' };
    return { ready: false, outcome: 'error', summary: 'The dependencies of the app could not be installed, so the check did not run.', reason: err.message };
  }
}

/** A node_modules directory in the repository is left behind, as "npm ci" does. The source holds no symbolic links. */
async function copyWithoutPackages(from: string, to: string, signal: AbortSignal): Promise<void> {
  const committed = path.join(from, 'node_modules');
  await mkdir(to, { mode: 0o755 });
  await cp(from, to, {
    recursive: true,
    filter: (source) => {
      if (signal.aborted) throw signal.reason;
      return source !== committed;
    },
  });
  await chmod(to, 0o755);
}

const NAMES_SHOWN = 3;

/** Added to why an app did not start, when a package may lack what its install script makes. Empty otherwise. */
export function scriptsNotRunNote(names: readonly string[]): string {
  if (names.length === 0) return '';
  const shown = names.slice(0, NAMES_SHOWN).map((name) => `"${name.slice(0, 80)}"`).join(', ');
  const more = names.length > NAMES_SHOWN ? ` and ${names.length - NAMES_SHOWN} more` : '';
  return ` The lab does not run the install scripts of packages, and the app may need what they make (${shown}${more}).`;
}
