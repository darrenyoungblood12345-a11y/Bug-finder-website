import { SUPPORTED_STACK } from '../../checks/catalog.ts';
import { rootFilesIn } from './root-files.ts';
import type { RootFiles } from './root-files.ts';

/** `detail` is what is in the way in this repository; `reason` says what the lab starts as well. */
export type StackDetection =
  | { supported: true; stack: typeof SUPPORTED_STACK; /** How many packages package.json lists as needed to run. */ dependencies: number }
  | { supported: false; reason: string; detail: string };

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

function unsupported(detail: string): StackDetection {
  return {
    supported: false,
    detail,
    reason: `The lab only starts apps of the ${SUPPORTED_STACK} stack (a server.js at the repository root). ${detail}`,
  };
}

/**
 * Decides whether the app in a directory, or with these root files, is of the kind the lab can
 * start. Nothing is installed or run: whether its dependencies can be installed is for prepareApp
 * in ../dependencies.ts.
 */
export async function detectStack(source: string | RootFiles): Promise<StackDetection> {
  const files = typeof source === 'string' ? rootFilesIn(source) : source;
  const server = await files.stat('server.js');
  if (!server) return unsupported('There is no server.js at the repository root.');
  if (!server.regular) return unsupported('server.js at the repository root is not a regular file.');

  const pkg = await files.stat('package.json');
  if (!pkg) return { supported: true, stack: SUPPORTED_STACK, dependencies: 0 };
  if (!pkg.regular) return unsupported('package.json is not a regular file.');
  if (pkg.size > MAX_PACKAGE_JSON_BYTES) return unsupported('package.json is too large to read.');

  let parsed: unknown;
  try {
    parsed = JSON.parse(await files.read('package.json'));
  } catch {
    return unsupported('package.json could not be read as JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unsupported('package.json is not a JSON object.');
  const deps = (parsed as Record<string, unknown>).dependencies;
  if (deps === undefined || deps === null) return { supported: true, stack: SUPPORTED_STACK, dependencies: 0 };
  if (typeof deps !== 'object' || Array.isArray(deps)) return unsupported('package.json has a "dependencies" field that is not an object.');
  return { supported: true, stack: SUPPORTED_STACK, dependencies: Object.keys(deps).length };
}
