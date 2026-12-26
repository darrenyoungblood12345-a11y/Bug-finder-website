import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { SUPPORTED_STACK } from '../../checks/catalog.ts';

export type StackDetection = { supported: true; stack: typeof SUPPORTED_STACK; /** How many packages package.json lists as needed to run. */ dependencies: number } | { supported: false; reason: string };

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

function unsupported(detail: string): StackDetection {
  return {
    supported: false,
    reason: `The lab only starts apps of the ${SUPPORTED_STACK} stack (a server.js at the repository root). ${detail}`,
  };
}

/**
 * Decides whether the app in `dir` is of the kind the lab can start. Nothing is installed or run:
 * whether its dependencies can be installed is for prepareApp in ../dependencies.ts.
 */
export async function detectStack(dir: string): Promise<StackDetection> {
  const server = await lstat(path.join(dir, 'server.js')).catch(() => null);
  if (!server) return unsupported('There is no server.js at the repository root.');
  if (!server.isFile()) return unsupported('server.js at the repository root is not a regular file.');

  const pkgPath = path.join(dir, 'package.json');
  const pkg = await lstat(pkgPath).catch(() => null);
  if (!pkg) return { supported: true, stack: SUPPORTED_STACK, dependencies: 0 };
  if (!pkg.isFile()) return unsupported('package.json is not a regular file.');
  if (pkg.size > MAX_PACKAGE_JSON_BYTES) return unsupported('package.json is too large to read.');

  let parsed: unknown;
  try {
    const handle = await open(pkgPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      parsed = JSON.parse(await handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
  } catch {
    return unsupported('package.json could not be read as JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unsupported('package.json is not a JSON object.');
  const deps = (parsed as Record<string, unknown>).dependencies;
  if (deps === undefined || deps === null) return { supported: true, stack: SUPPORTED_STACK, dependencies: 0 };
  if (typeof deps !== 'object' || Array.isArray(deps)) return unsupported('package.json has a "dependencies" field that is not an object.');
  return { supported: true, stack: SUPPORTED_STACK, dependencies: Object.keys(deps).length };
}
