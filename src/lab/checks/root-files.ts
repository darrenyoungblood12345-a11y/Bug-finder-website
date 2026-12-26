import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';

/**
 * The files at the root of a repository that decide whether a check can run on it. The lab reads
 * them from an extracted snapshot, and the website from GitHub before a review starts, so that both
 * go by the same rules.
 */
export interface RootFiles {
  /** Null when there is nothing of this name. A link, a directory or a submodule is not a regular file. */
  stat(name: string): Promise<{ regular: boolean; size: number } | null>;
  /** The text of a regular file. Rejects when it cannot be read. */
  read(name: string): Promise<string>;
}

/** The root files in `dir`. Links are never followed. */
export function rootFilesIn(dir: string): RootFiles {
  return {
    async stat(name) {
      const info = await lstat(path.join(dir, name)).catch(() => null);
      return info && { regular: info.isFile(), size: info.size };
    },
    async read(name) {
      const handle = await open(path.join(dir, name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        return await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    },
  };
}
