import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = join(root, 'scripts/check-runtime.mjs');
const paths: string[] = [];
const secret = 'SECRET_RUNTIME_TEST_84a19';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'runtime test-'));
  paths.push(dir);
  mkdirSync(join(dir, 'scripts'));
  for (const file of ['check-runtime.mjs', 'type-strip-probe.ts']) {
    copyFileSync(join(root, 'scripts', file), join(dir, 'scripts', file));
  }
  return dir;
}

function run(file: string, args: string[] = [], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return spawnSync(process.execPath, [file, ...args], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
    timeout: 12000,
  });
}

const commands = ['check:runtime', 'start', 'dev', 'start:worker', 'start:agents', 'agents:move', 'check:traffic-models'] as const;
type Command = typeof commands[number];

function npm(dir: string, command: Command, env: NodeJS.ProcessEnv = {}) {
  const options = { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' as const, timeout: 12000 };
  const executableDir = dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath,
    join(executableDir, 'node_modules/npm/bin/npm-cli.js'),
    join(executableDir, '../lib/node_modules/npm/bin/npm-cli.js'),
    ...(process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').map((dir) => join(dir, 'node_modules/npm/bin/npm-cli.js')),
  ];
  const npmCli = candidates.find((path) => path && /(?:^|[\\/])npm-cli\.js$/.test(path) && existsSync(path));
  if (npmCli) return spawnSync(process.execPath, [npmCli, 'run', command], options);
  if (process.platform !== 'win32') return spawnSync('npm', ['run', command], options);
  // cmd.exe is needed for .cmd files. Only fixed, allowlisted commands reach it.
  const windowsCommands: Record<Command, string> = {
    'check:runtime': 'npm.cmd run check:runtime',
    start: 'npm.cmd run start',
    dev: 'npm.cmd run dev',
    'start:worker': 'npm.cmd run start:worker',
    'start:agents': 'npm.cmd run start:agents',
    'agents:move': 'npm.cmd run agents:move',
    'check:traffic-models': 'npm.cmd run check:traffic-models',
  };
  return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', windowsCommands[command]], options);
}

function failingSqlite(dir: string) {
  const location = join(dir, 'node_modules/better-sqlite3');
  mkdirSync(location, { recursive: true });
  writeFileSync(join(location, 'index.js'), `throw new Error('${secret}');`);
}

afterEach(() => {
  for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('runtime diagnostic', () => {
  it('accepts a runtime that executes TypeScript without SQLite from another cwd', () => {
    const result = run(script, ['--no-sqlite'], { cwd: tmpdir() });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/runtime/i);
  });

  it('rejects a Node version below 22.18', () => {
    const dir = fixture();
    const preload = join(dir, 'old.cjs');
    writeFileSync(preload, "Object.defineProperty(process.versions, 'node', {value: '22.17.9'});");
    const result = run(join(dir, 'scripts/check-runtime.mjs'), ['--no-sqlite'], { env: { NODE_OPTIONS: `--require="${preload}"` } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/22\.18/);
  });

  it('rejects a runtime with type stripping disabled', () => {
    const result = run(script, ['--no-sqlite'], { env: { NODE_OPTIONS: '--no-experimental-strip-types' } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/TypeScript/i);
    expect(result.stderr).toMatch(/build with TypeScript support/);
    expect(result.stderr).toMatch(/README/);
  });

  it('checks actual SQLite loading and does not print module errors or environment', () => {
    const dir = fixture();
    failingSqlite(dir);
    const result = run(join(dir, 'scripts/check-runtime.mjs'), [], { env: { TEST_SECRET: secret } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/SQLite/i);
    expect(result.stdout + result.stderr).not.toContain(secret);
  });

  it('loads the installed SQLite binding in memory', () => {
    const result = run(script);
    expect(result.status, result.stderr).toBe(0);
  });

  it('does not load SQLite when explicitly skipped', () => {
    const dir = fixture();
    failingSqlite(dir);
    const result = run(join(dir, 'scripts/check-runtime.mjs'), ['--no-sqlite']);
    expect(result.status, result.stderr).toBe(0);
  });

  it('rejects unknown arguments without echoing them', () => {
    const result = run(script, [secret]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/unknown/i);
    expect(result.stdout + result.stderr).not.toContain(secret);
  });

  it('suppresses probe output and times out a stuck probe', () => {
    const dir = fixture();
    const preload = join(dir, 'hang.cjs');
    writeFileSync(preload, `if (process.argv[1]?.endsWith('type-strip-probe.ts')) { console.error('${secret}'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }`);
    const result = run(join(dir, 'scripts/check-runtime.mjs'), ['--no-sqlite'], { env: { NODE_OPTIONS: `--require="${preload}"` } });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/TypeScript/i);
    expect(result.stdout + result.stderr).not.toContain(secret);
  }, 15000);

  it('blocks every entrypoint when .env disables type stripping without exposing secrets', () => {
    const dir = fixture();
    const location = join(dir, 'node_modules/better-sqlite3');
    mkdirSync(location, { recursive: true });
    writeFileSync(join(location, 'index.js'), 'module.exports = class { close() {} };');
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const scripts: Record<string, string> = { 'check:runtime': manifest.scripts['check:runtime']! };
    for (const command of commands.slice(1)) {
      scripts[`pre${command}`] = manifest.scripts[`pre${command}`]!;
      scripts[command] = `node -e "console.log('APPLICATION_RAN')"`;
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, scripts }));
    writeFileSync(join(dir, '.env'), `NODE_OPTIONS=--no-experimental-strip-types\nTEST_SECRET=${secret}\n`);
    for (const command of commands) {
      const result = npm(dir, command, { NODE_OPTIONS: undefined });
      expect(result.error, command).toBeUndefined();
      expect(result.status, command).not.toBe(0);
      expect(result.stderr, command).toMatch(/TypeScript/i);
      expect(result.stdout, command).not.toContain('APPLICATION_RAN');
      expect(result.stdout + result.stderr, command).not.toContain(secret);
    }
  }, 30000);

  it('uses the real npm lifecycle scripts and blocks only SQLite-dependent commands on SQLite failure', () => {
    const dir = fixture();
    failingSqlite(dir);
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const scripts: Record<string, string> = {};
    for (const command of commands.slice(1)) {
      scripts[`pre${command}`] = manifest.scripts[`pre${command}`]!;
      scripts[command] = `node -e "console.log('APPLICATION_RAN')"`;
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, scripts }));
    for (const command of commands.slice(1)) {
      const result = npm(dir, command, { TEST_SECRET: secret });
      expect(result.error, command).toBeUndefined();
      const shouldPass = !['start', 'dev', 'agents:move'].includes(command);
      expect(result.status, `${command}: ${result.stderr}`).toBe(shouldPass ? 0 : 1);
      expect(result.stdout.includes('APPLICATION_RAN')).toBe(shouldPass);
      expect(result.stdout + result.stderr).not.toContain(secret);
    }
    const unsupported = npm(dir, 'start:worker', { NODE_OPTIONS: '--no-experimental-strip-types', TEST_SECRET: secret });
    expect(unsupported.error).toBeUndefined();
    expect(unsupported.status).not.toBe(0);
    expect(unsupported.stdout).not.toContain('APPLICATION_RAN');
    expect(unsupported.stderr).toMatch(/TypeScript/i);
    expect(unsupported.stdout + unsupported.stderr).not.toContain(secret);
  }, 30000);
});
