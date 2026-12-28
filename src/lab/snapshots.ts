import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readlink, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { entries } from 'tar';
import { JobFailure } from './ports.ts';
import type { SourceFile } from './ports.ts';
import { EXPORT_IGNORE, LINK_TO_FILE } from './checks/common.ts';

// ---------------------------------------------------------------------------------------
// Reading source files
// ---------------------------------------------------------------------------------------

export interface SourceReadLimits {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The job was aborted.', 'AbortError');
}

/**
 * Settles with `work`, or rejects as soon as `signal` aborts. A stalled file system can leave
 * a read or write pending for ever; the caller must not wait for it past its job's timeout.
 * The work itself checks the signal between steps, so it stops at its next step and closes
 * what it opened.
 */
function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work();
  if (signal.aborted) return Promise.reject(abortReason(signal));
  const running = work();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      running.catch(() => {});
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    running.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

export interface SourceReadResult {
  files: SourceFile[];
  omitted: Array<{ path: string; reason: string }>;
}

const SKIPPED_DIRS = new Set(['.git', 'node_modules']);
const LOCK_FILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
  'composer.lock',
  'gemfile.lock',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'go.sum',
]);
const REASON_LINK = 'symbolic link (not followed)';
const REASON_NOT_A_FILE = 'not a regular file';
const BINARY_SNIFF_BYTES = 8 * 1024;

function isLockFile(name: string): boolean {
  const lower = name.toLowerCase();
  return LOCK_FILES.has(lower) || lower.endsWith('.lock');
}

/** Far longer than any real one: each part of it is looked up. */
const MAX_LINK_TARGET = 1000;

/**
 * Whether the symbolic link at `rel`, a path below `root`, leads to a regular file below `root`.
 * No other link is followed on the way: what lies behind one is not known.
 */
async function leadsToFile(root: string, rel: string, target: string): Promise<boolean> {
  if (target.length > MAX_LINK_TARGET || path.posix.isAbsolute(target)) return false;
  const at = rel.split('/').slice(0, -1);
  let isFile = false;
  for (const part of target.split('/')) {
    if (part === '' || part === '.') continue;
    if (isFile) return false;
    if (part === '..') {
      if (at.pop() === undefined) return false;
      continue;
    }
    at.push(part);
    const info = await lstat(path.join(root, ...at)).catch(() => null);
    if (!info?.isFile() && !info?.isDirectory()) return false;
    isFile = info.isFile();
  }
  return isFile;
}

/** Git's own files, which many repositories leave out of their archives. They hold no code. */
const GIT_FILE = /^\.git(?:attributes|ignore|keep|modules)$/;

/**
 * What a .gitattributes file in `dir` says is left out of the archive a snapshot is made from:
 * GitHub builds it as `git archive` does, without the files marked `export-ignore`. The files are
 * gone, so all that can be given is the pattern, from the root of the repository; a name that
 * counts in every directory below starts with `**`. A later line that takes the mark back is not
 * looked at: the pattern then only says that less is known than there is.
 */
function exportIgnored(dir: string, content: string): SourceReadResult['omitted'] {
  const patterns: string[] = [];
  for (const line of content.split(/\r\n?|\n/)) {
    // A pattern may be quoted. A macro (`[attr]name export-ignore`) can be given to any path.
    const [, pattern, attributes] = /^\s*("(?:[^"\\]|\\.)*"|[^\s"#]\S*)\s+(\S.*)$/.exec(line) ?? [];
    if (!pattern || !attributes?.split(/\s+/).includes('export-ignore')) continue;
    if (pattern.startsWith('[attr]') || pattern.startsWith('"')) patterns.push('**');
    else if (!GIT_FILE.test(pattern.replace(/^.*\//, ''))) patterns.push(pattern.slice(0, -1).includes('/') ? pattern.replace(/^\//, '') : `**/${pattern}`);
  }
  return patterns.map((pattern) => ({ path: dir ? `${dir}/${pattern}` : pattern, reason: EXPORT_IGNORE }));
}

/**
 * Reads the text files of a directory for source checks. Symbolic links are never
 * followed. Returns paths relative to `dir`, with forward slashes, sorted. Rejects as soon as
 * `signal` aborts.
 */
export function readSourceFiles(dir: string, limits: SourceReadLimits = {}, signal?: AbortSignal): Promise<SourceReadResult> {
  return untilAborted(() => readSourceFilesUnguarded(dir, limits, signal), signal);
}

async function readSourceFilesUnguarded(dir: string, limits: SourceReadLimits, signal: AbortSignal | undefined): Promise<SourceReadResult> {
  const maxFileBytes = limits.maxFileBytes ?? 256 * 1024;
  const maxTotalBytes = limits.maxTotalBytes ?? 20 * 1024 * 1024;
  const maxFiles = limits.maxFiles ?? 5000;
  const files: SourceFile[] = [];
  const omitted: Array<{ path: string; reason: string }> = [];
  let totalBytes = 0;
  let stopped = false;

  async function walk(absDir: string, relDir: string): Promise<void> {
    const names = (await readdir(absDir)).sort();
    for (const name of names) {
      if (stopped) return;
      throwIfAborted(signal);
      const rel = relDir ? `${relDir}/${name}` : name;
      const abs = path.join(absDir, name);
      const info = await lstat(abs);
      if (info.isSymbolicLink()) {
        omitted.push({ path: rel, reason: (await leadsToFile(dir, rel, await readlink(abs))) ? LINK_TO_FILE : REASON_LINK });
        continue;
      }
      if (info.isDirectory()) {
        if (SKIPPED_DIRS.has(name)) {
          omitted.push({ path: rel, reason: `${name} directory skipped` });
          continue;
        }
        await walk(abs, rel);
        continue;
      }
      if (!info.isFile()) {
        omitted.push({ path: rel, reason: REASON_NOT_A_FILE });
        continue;
      }
      if (isLockFile(name)) {
        omitted.push({ path: rel, reason: 'lock file' });
        continue;
      }
      if (info.size > maxFileBytes) {
        omitted.push({ path: rel, reason: `larger than ${Math.round(maxFileBytes / 1024)} KB` });
        continue;
      }
      if (files.length >= maxFiles || totalBytes + info.size > maxTotalBytes) {
        stopped = true;
        omitted.push({ path: rel, reason: `source budget reached (${maxFiles} files or ${Math.round(maxTotalBytes / (1024 * 1024))} MB); this and later files were not read` });
        return;
      }
      const handle = await open(abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      let bytes: Buffer;
      try {
        bytes = await handle.readFile();
      } finally {
        await handle.close();
      }
      if (bytes.length > maxFileBytes) {
        omitted.push({ path: rel, reason: `larger than ${Math.round(maxFileBytes / 1024)} KB` });
        continue;
      }
      if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
        omitted.push({ path: rel, reason: 'binary file' });
        continue;
      }
      totalBytes += bytes.length;
      const content = bytes.toString('utf8');
      files.push({ path: rel, content });
      if (name === '.gitattributes') omitted.push(...exportIgnored(relDir, content));
    }
  }

  await walk(dir, '');
  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  files.sort(byPath);
  return { files, omitted };
}

// ---------------------------------------------------------------------------------------
// Extracting a snapshot tarball
// ---------------------------------------------------------------------------------------

export interface ExtractLimits {
  maxEntries?: number;
  maxTotalBytes?: number;
}

export interface ExtractOptions {
  snapshotDir: string;
  snapshotId: string;
  destDir: string;
  limits?: ExtractLimits;
  /** The job's signal: extraction rejects as soon as it aborts, even if a read or write is stuck. */
  signal?: AbortSignal;
}

export interface ExtractSummary {
  entries: number;
  files: number;
  directories: number;
  skipped: number;
  bytes: number;
  /**
   * The skipped entries, as readSourceFiles would have reported them had they been written: the
   * extracted copy no longer shows that a symbolic link was there, so whoever reads its source
   * must add these to what the reader left out.
   */
  omitted: SourceReadResult['omitted'];
}

const SNAPSHOT_ID = /^[0-9a-f]{64}$/;
const FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);
const FILE_MODE = 0o644;
const PROGRAM_MODE = 0o755;
const DIR_MODE = 0o755;

/** Splits an archive path into safe parts, after removing the top-level directory. Null means "skip". */
function safeParts(entryPath: string): string[] | null {
  const parts = entryPath
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.');
  if (parts.some((part) => part === '..' || part.includes('\0'))) return null;
  const stripped = parts.slice(1);
  return stripped.length > 0 ? stripped : null;
}

function invalid(message: string, cause?: unknown): JobFailure {
  return new JobFailure('snapshot_invalid', message, cause === undefined ? undefined : { cause });
}

function diskWriteFailed(message: string, cause?: unknown): JobFailure {
  // Not the snapshot's fault: the lab's own disk did not take the bytes.
  return new JobFailure('internal', message, cause === undefined ? undefined : { cause });
}

/**
 * Writes all of `chunk`. One write call may take fewer bytes than it was given (a full disk,
 * a signal); the rest is written again, and a write that makes no progress is an error.
 */
async function writeFully(out: FileHandle, chunk: Uint8Array): Promise<number> {
  let offset = 0;
  while (offset < chunk.length) {
    let bytesWritten: number;
    try {
      ({ bytesWritten } = await out.write(chunk, offset, chunk.length - offset));
    } catch (err) {
      throw diskWriteFailed('The lab could not write a snapshot file to disk.', err);
    }
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) throw diskWriteFailed('The lab could not write a snapshot file to disk (no progress).');
    offset += bytesWritten;
  }
  return offset;
}

export interface ArchiveOptions {
  maxEntries: number;
  /** The most the files of the archive may take together, unpacked. */
  maxTotalBytes: number;
  signal?: AbortSignal;
  /** What the archive is, for messages. */
  what: string;
  /** Where below the root its files go. Nothing is written outside. Default: the root itself. */
  below?: readonly string[];
  /**
   * Which files may be run as programs, given the path without the top-level directory and whether the
   * archive says so. Only for an archive that nothing on the lab machine itself runs. Default: none.
   */
  mayRun?: (path: string, marked: boolean) => boolean;
}

/**
 * Unpacks a tar archive somebody else made, without its top-level directory, below `root`: a real
 * path, in which nobody but the lab has made anything, so no symbolic link. Only regular files and
 * directories are written, all with one of the fixed modes above, and nothing is run. Throws a JobFailure
 * `snapshot_invalid` when the archive is at fault, `internal` when the lab's disk is.
 */
export async function extractArchive(input: Readable, root: string, options: ArchiveOptions): Promise<ExtractSummary> {
  const { maxEntries, maxTotalBytes, signal, what, below = [], mayRun = () => false } = options;
  const base = path.join(root, ...below);
  const summary: ExtractSummary = { entries: 0, files: 0, directories: 0, skipped: 0, bytes: 0, omitted: [] };
  /** Links left out, judged at the end: what they lead to may come after them in the archive. */
  const links: Array<{ omitted: SourceReadResult['omitted'][number]; target: string }> = [];
  const skip = (entry: { path: string; type: string; linkpath?: string }) => {
    summary.skipped++;
    const parts = safeParts(entry.path) ?? [entry.path];
    // The reader never looks inside these directories either.
    if (parts.slice(0, -1).some((part) => SKIPPED_DIRS.has(part))) return;
    const omitted = { path: parts.join('/'), reason: entry.type === 'SymbolicLink' ? REASON_LINK : REASON_NOT_A_FILE };
    summary.omitted.push(omitted);
    if (entry.type === 'SymbolicLink' && entry.linkpath) links.push({ omitted, target: entry.linkpath });
  };
  const madeDirs = new Set<string>([root]);
  const ensureDir = async (dir: string) => {
    await mkdir(dir, { recursive: true, mode: DIR_MODE });
    for (let d = dir; d.startsWith(root + path.sep) && !madeDirs.has(d); d = path.dirname(d)) madeDirs.add(d);
  };
  try {
    for await (const entry of entries(input, { strict: true })) {
      throwIfAborted(signal);
      summary.entries++;
      if (summary.entries > maxEntries) throw invalid(`The ${what} has more than ${maxEntries} entries.`);
      const isFile = FILE_TYPES.has(entry.type);
      const isDir = entry.type === 'Directory';
      const parts = isFile || isDir ? safeParts(entry.path) : null;
      if (!parts) {
        // The archive's own top-level directory has no name left, and a directory holds no text itself.
        if (isDir) summary.skipped++;
        else skip(entry);
        continue;
      }
      const target = path.join(base, ...parts);
      if (!target.startsWith(base + path.sep)) {
        skip(entry);
        continue;
      }
      if (isDir) {
        await ensureDir(target);
        summary.directories++;
        continue;
      }
      if (summary.bytes + entry.size > maxTotalBytes) throw invalid(`The ${what} holds more than ${maxTotalBytes} bytes.`);
      await ensureDir(path.dirname(target));
      const existing = await lstat(target).catch(() => null);
      if (existing && !existing.isFile()) {
        skip(entry);
        continue;
      }
      const out = await open(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW, FILE_MODE);
      try {
        let written = 0;
        for await (const chunk of entry.body) {
          throwIfAborted(signal);
          if (summary.bytes + written + chunk.length > maxTotalBytes) throw invalid(`The ${what} holds more than ${maxTotalBytes} bytes.`);
          written += await writeFully(out, chunk);
        }
        // The archive's header says how long the file is; anything else is a truncated copy.
        const onDisk = (await out.stat()).size;
        if (written !== entry.size || onDisk !== entry.size) {
          throw diskWriteFailed(`The lab wrote ${onDisk} of ${entry.size} bytes of a ${what} file, so the extracted copy is not used.`);
        }
        summary.bytes += written;
        await out.chmod(mayRun(parts.join('/'), ((entry.mode ?? 0) & 0o111) !== 0) ? PROGRAM_MODE : FILE_MODE);
      } finally {
        await out.close();
      }
      summary.files++;
    }
  } catch (err) {
    if (err instanceof JobFailure) throw err;
    if (signal?.aborted) throw abortReason(signal);
    throw invalid(`The ${what} could not be read as a tar archive.`, err);
  } finally {
    input.destroy();
  }
  for (const link of links) {
    throwIfAborted(signal);
    if (await leadsToFile(base, link.omitted.path, link.target)) link.omitted.reason = LINK_TO_FILE;
  }
  // Explicit modes, so the umask cannot hide the tree from the unprivileged container user.
  for (const dir of madeDirs) {
    throwIfAborted(signal);
    await chmod(dir, DIR_MODE);
  }
  return summary;
}

/**
 * Verifies and extracts `<snapshotDir>/<snapshotId>.tar.gz` into `destDir` (created if
 * missing; it must be empty). Only regular files and directories are written. Rejects as soon
 * as `options.signal` aborts.
 */
export function extractSnapshot(options: ExtractOptions): Promise<ExtractSummary> {
  return untilAborted(() => extractSnapshotUnguarded(options), options.signal);
}

async function extractSnapshotUnguarded(options: ExtractOptions): Promise<ExtractSummary> {
  const { snapshotDir, snapshotId, destDir, signal } = options;
  const maxEntries = options.limits?.maxEntries ?? 20_000;
  const maxTotalBytes = options.limits?.maxTotalBytes ?? 200 * 1024 * 1024;
  if (!SNAPSHOT_ID.test(snapshotId)) throw invalid('The snapshot id is not a sha256 digest.');

  const archive = path.join(snapshotDir, `${snapshotId}.tar.gz`);
  let handle;
  try {
    handle = await open(archive, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new JobFailure('snapshot_missing', 'The snapshot for this commit is not in the lab snapshot directory.');
    throw invalid('The snapshot file could not be opened.', err);
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw invalid('The snapshot is not a regular file.');

    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) {
      throwIfAborted(signal);
      hash.update(chunk as Buffer);
    }
    throwIfAborted(signal);
    if (hash.digest('hex') !== snapshotId) throw invalid('The snapshot file does not match its sha256 id.');

    await mkdir(destDir, { recursive: true, mode: DIR_MODE });
    const root = await realpath(destDir);
    if ((await readdir(root)).length > 0) throw new Error('extraction directory is not empty');
    return await extractArchive(handle.createReadStream({ start: 0, autoClose: false }), root, { maxEntries, maxTotalBytes, signal, what: 'snapshot' });
  } finally {
    await handle.close();
  }
}
