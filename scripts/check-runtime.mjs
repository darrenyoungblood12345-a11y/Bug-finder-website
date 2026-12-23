import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--no-sqlite')) {
  console.error('Runtime check: unknown argument. Supported option: --no-sqlite.');
  process.exit(1);
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error('Runtime check: Node.js 22.18 or newer is required.');
  process.exit(1);
}

// Execute a real TypeScript file with the same executable and inherited options.
// Never print child output: options or preload scripts may contain credentials.
const probe = spawnSync(process.execPath, [fileURLToPath(new URL('./type-strip-probe.ts', import.meta.url))], {
  stdio: 'ignore',
  timeout: 5000,
  killSignal: 'SIGKILL',
});
if (probe.error || probe.status !== 0) {
  console.error('Runtime check: this Node.js configuration cannot execute TypeScript. Enable Node type stripping or use a Node.js build with TypeScript support; see the README.');
  process.exit(1);
}

if (!args.includes('--no-sqlite')) {
  try {
    const require = createRequire(import.meta.url);
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    db.close();
  } catch {
    console.error('Runtime check: SQLite failed to load. Reinstall dependencies or rebuild better-sqlite3 for this Node.js runtime.');
    process.exit(1);
  }
}

console.log('Runtime check passed.');
