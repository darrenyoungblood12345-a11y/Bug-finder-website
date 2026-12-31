import fs from 'node:fs';

/** Errors from fsync on a directory that mean the file system cannot sync directories at all. */
const DIRECTORY_SYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']);

/**
 * Makes what was created, renamed or removed in `dir` durable: the sync of a file covers its content,
 * and not the name it is found by. Returns false when this platform or file system cannot sync
 * a directory at all (Windows cannot open one; some file systems refuse fsync on one): the
 * file itself was fsynced, which is all such a platform offers. Any other failure is a real
 * I/O error and is thrown.
 */
export function syncDirectory(dir: string): boolean {
  if (process.platform === 'win32') return false;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
    return true;
  } catch (err) {
    if (DIRECTORY_SYNC_UNSUPPORTED.has((err as NodeJS.ErrnoException).code ?? '')) return false;
    throw err;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // The sync result above is what matters.
    }
  }
}
