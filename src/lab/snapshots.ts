import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { entries } from 'tar';
import { JobFailure } from './ports.ts';
import type { SourceFile } from './ports.ts';

// ---------------------------------------------------------------------------------------
// Reading source files
// ---------------------------------------------------------------------------------------

export interface SourceReadLimits {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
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
const BINARY_SNIFF_BYTES = 8 * 1024;

function isLockFile(name: string): boolean {
  const lower = name.toLowerCase();
  return LOCK_FILES.has(lower) || lower.endsWith('.lock');
}

/**
 * Reads the text files of a directory for source checks. Symbolic links are never
 * followed. Returns paths relative to `dir`, with forward slashes, sorted.
 */
export async function readSourceFiles(dir: string, limits: SourceReadLimits = {}): Promise<SourceReadResult> {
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
      const rel = relDir ? `${relDir}/${name}` : name;
      const abs = path.join(absDir, name);
      const info = await lstat(abs);
      if (info.isSymbolicLink()) {
        omitted.push({ path: rel, reason: 'symbolic link (not followed)' });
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
        omitted.push({ path: rel, reason: 'not a regular file' });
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
      files.push({ path: rel, content: bytes.toString('utf8') });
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
}

export interface ExtractSummary {
  entries: number;
  files: number;
  directories: number;
  skipped: number;
  bytes: number;
}

const SNAPSHOT_ID = /^[0-9a-f]{64}$/;
const FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);
const FILE_MODE = 0o644;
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

/**
 * Verifies and extracts `<snapshotDir>/<snapshotId>.tar.gz` into `destDir` (created if
 * missing; it must be empty). Only regular files and directories are written.
 */
export async function extractSnapshot(options: ExtractOptions): Promise<ExtractSummary> {
  const { snapshotDir, snapshotId, destDir } = options;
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
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) hash.update(chunk as Buffer);
    if (hash.digest('hex') !== snapshotId) throw invalid('The snapshot file does not match its sha256 id.');

    await mkdir(destDir, { recursive: true, mode: DIR_MODE });
    const root = await realpath(destDir);
    if ((await readdir(root)).length > 0) throw new Error('extraction directory is not empty');

    const summary: ExtractSummary = { entries: 0, files: 0, directories: 0, skipped: 0, bytes: 0 };
    const madeDirs = new Set<string>([root]);
    const ensureDir = async (dir: string) => {
      await mkdir(dir, { recursive: true, mode: DIR_MODE });
      for (let d = dir; d.startsWith(root + path.sep) && !madeDirs.has(d); d = path.dirname(d)) madeDirs.add(d);
    };
    const input = handle.createReadStream({ start: 0, autoClose: false });
    try {
      for await (const entry of entries(input, { strict: true })) {
        summary.entries++;
        if (summary.entries > maxEntries) throw invalid(`The snapshot has more than ${maxEntries} entries.`);
        const isFile = FILE_TYPES.has(entry.type);
        const isDir = entry.type === 'Directory';
        const parts = isFile || isDir ? safeParts(entry.path) : null;
        if (!parts) {
          summary.skipped++;
          continue;
        }
        const target = path.join(root, ...parts);
        if (!target.startsWith(root + path.sep)) {
          summary.skipped++;
          continue;
        }
        if (isDir) {
          await ensureDir(target);
          summary.directories++;
          continue;
        }
        if (summary.bytes + entry.size > maxTotalBytes) throw invalid(`The snapshot holds more than ${maxTotalBytes} bytes.`);
        await ensureDir(path.dirname(target));
        const existing = await lstat(target).catch(() => null);
        if (existing && !existing.isFile()) {
          summary.skipped++;
          continue;
        }
        const out = await open(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW, FILE_MODE);
        try {
          let written = 0;
          for await (const chunk of entry.body) {
            written += chunk.length;
            if (summary.bytes + written > maxTotalBytes) throw invalid(`The snapshot holds more than ${maxTotalBytes} bytes.`);
            await out.write(chunk);
          }
          summary.bytes += written;
          await out.chmod(FILE_MODE);
        } finally {
          await out.close();
        }
        summary.files++;
      }
    } catch (err) {
      if (err instanceof JobFailure) throw err;
      throw invalid('The snapshot could not be read as a tar archive.', err);
    } finally {
      input.destroy();
    }
    // Explicit modes, so the umask cannot hide the tree from the unprivileged container user.
    for (const dir of madeDirs) await chmod(dir, DIR_MODE);
    return summary;
  } finally {
    await handle.close();
  }
}
