import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { create, WriteEntry } from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import { loadWorkerConfig } from '../../src/config.ts';
import { sessionCookieResult } from '../../src/lab/checks/session-cookie.ts';
import { fetchFromRegistry, INSTALL_LIMITS, installPackages, prepareApp, readInstallPlan, REGISTRY_ORIGIN } from '../../src/lab/dependencies.ts';
import type { FetchPackage } from '../../src/lab/dependencies.ts';
import { createDockerExecutor } from '../../src/lab/executors/docker.ts';
import { makeTempDirs, mountedAt, snapshotOfDir, stateDocker, TEST_DOCKER, writeProbeDir } from './docker-fakes.ts';
import { expectValidResult, makeContext, makeJob } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const temps = makeTempDirs();
afterEach(() => temps.cleanup());
const never = new AbortController().signal;

type EntryOptions = ConstructorParameters<typeof WriteEntry>[0];
type Packed = { bytes: Buffer; integrity: string };

async function pack(entries: Array<[EntryOptions, string?]>): Promise<Packed> {
  const file = path.join(temps.make(), 'package.tgz');
  await create({ file, gzip: true }, entries.map(([options, text]) => new WriteEntry(options, text === undefined ? undefined : Buffer.from(text))));
  const bytes = readFileSync(file);
  return { bytes, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
}

const packFiles = (files: Record<string, string>) => pack(Object.entries(files).map(([name, text]) => [{ path: `package/${name}`, mode: 0o600 }, text]));

type LockEntry = Record<string, unknown>;

/** A registry that holds what `add` puts in it, and the lock file entries of that. */
function fakeRegistry() {
  const files = new Map<string, Buffer>();
  const asked: string[] = [];
  const fetchPackage: FetchPackage = async (url) => {
    asked.push(url);
    const bytes = files.get(url);
    return bytes ? new Response(new Uint8Array(bytes)) : new Response('not found', { status: 404 });
  };
  return {
    fetchPackage,
    asked,
    files,
    async add(name: string, contents: Record<string, string> | Packed, version = '1.0.0'): Promise<LockEntry> {
      const { bytes, integrity } = 'bytes' in contents && Buffer.isBuffer(contents.bytes) ? (contents as Packed) : await packFiles(contents as Record<string, string>);
      const resolved = `${REGISTRY_ORIGIN}/${name}/-/${name.split('/').at(-1)}-${version}.tgz`;
      files.set(resolved, bytes);
      return { version, resolved, integrity };
    },
  };
}

/**
 * An app in a directory of its own. By default its lock file matches its package.json. It gets the
 * modes a snapshot is extracted with, whatever the umask of the tests is.
 */
function writeApp(dependencies: Record<string, string>, packages: Record<string, LockEntry>, options: { lock?: unknown; files?: Record<string, string> } = {}): string {
  const dir = temps.make();
  writeFileSync(path.join(dir, 'server.js'), '// the app\n');
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', dependencies }));
  const lock = 'lock' in options ? options.lock : { lockfileVersion: 3, packages: { '': { name: 'demo', dependencies }, ...packages } };
  if (lock !== undefined) writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
  for (const [name, text] of Object.entries(options.files ?? {})) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    chmodSync(path.join(entry.parentPath, entry.name), entry.isDirectory() ? 0o755 : 0o644);
  }
  return dir;
}

function prepare(sourceDir: string, fetchPackage: FetchPackage | null, signal: AbortSignal = never) {
  const runDir = path.join(temps.make(), 'app');
  return { runDir, prepared: prepareApp({ sourceDir, runDir, fetchPackage, signal }) };
}

/** Every file below `dir`, sorted. */
const filesIn = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();

describe('installing the packages of an app', () => {
  it('puts what production needs where Node looks for it, and leaves the source as it was', async () => {
    const registry = fakeRegistry();
    const packages = {
      'node_modules/web': await registry.add('web', { 'index.js': 'web 2', 'package.json': '{"scripts":{"postinstall":"touch ran"}}' }, '2.0.0'),
      'node_modules/@scope/tool': await registry.add('@scope/tool', { 'lib/deep/a.js': 'tool' }),
      'node_modules/@scope/tool/node_modules/web': await registry.add('web', { 'index.js': 'web 1' }),
      'node_modules/tester': { ...(await registry.add('tester', { 'index.js': '' })), dev: true },
      'node_modules/mac-only': { ...(await registry.add('mac-only', { 'index.js': '' })), optional: true, os: ['darwin'] },
      'node_modules/not-linux': { ...(await registry.add('not-linux', { 'index.js': '' })), optional: true, os: ['!linux'] },
      'node_modules/any-os': { ...(await registry.add('any-os', { 'index.js': '' })), optional: true, os: ['linux', 'darwin'] },
      'node_modules/web/node_modules/bundled': { version: '1.0.0', inBundle: true },
    };
    const source = writeApp({ web: '^2.0.0', '@scope/tool': '1' }, packages, { files: { 'node_modules/web/index.js': 'committed', 'src/a.js': 'a' } });
    const { runDir, prepared } = prepare(source, registry.fetchPackage);

    expect(await prepared).toEqual({ ready: true, dir: runDir, scriptsNotRun: [] });
    expect(filesIn(runDir)).toEqual([
      'node_modules/@scope/tool/lib/deep/a.js',
      'node_modules/@scope/tool/node_modules/web/index.js',
      'node_modules/any-os/index.js',
      'node_modules/web/index.js',
      'node_modules/web/package.json',
      'package-lock.json',
      'package.json',
      'server.js',
      'src/a.js',
    ]);
    expect(readFileSync(path.join(runDir, 'node_modules/web/index.js'), 'utf8')).toBe('web 2');
    expect(readFileSync(path.join(runDir, 'node_modules/@scope/tool/node_modules/web/index.js'), 'utf8')).toBe('web 1');
    expect(readFileSync(path.join(source, 'node_modules/web/index.js'), 'utf8')).toBe('committed');
    // The container's user is not the worker's.
    for (const entry of readdirSync(runDir, { recursive: true, withFileTypes: true })) {
      if (entry.parentPath === runDir && entry.isFile()) continue;
      expect(statSync(path.join(entry.parentPath, entry.name)).mode & 0o555).toBe(entry.isDirectory() ? 0o555 : 0o444);
    }
  });

  it('starts an app without dependencies from the source, and asks nobody', async () => {
    const registry = fakeRegistry();
    const source = writeApp({}, {}, { lock: undefined });
    const { runDir, prepared } = prepare(source, registry.fetchPackage);
    expect(await prepared).toEqual({ ready: true, dir: source, scriptsNotRun: [] });
    expect(existsSync(runDir)).toBe(false);
    expect(registry.asked).toEqual([]);
  });

  it('starts no app with dependencies when the lab installs none', async () => {
    const source = writeApp({ web: '1' }, {});
    expect(await prepare(source, null).prepared).toMatchObject({ ready: false, outcome: 'unsupported', reason: 'package.json lists 1 dependency, and this lab does not install packages.' });
  });

  it('names the packages whose install script it did not run, when the app does not start', async () => {
    const registry = fakeRegistry();
    const source = writeApp({ native: '1' }, { 'node_modules/native': { ...(await registry.add('native', { 'index.js': '' })), hasInstallScript: true } });
    const prepared = await prepare(source, registry.fetchPackage).prepared;
    expect(prepared).toMatchObject({ ready: true, scriptsNotRun: ['native'] });

    const probe = { reachable: false, signIn: null, error: null };
    const result = sessionCookieResult({ probe, startupTimeoutMs: 1000, durationMs: 1, exitCode: 1, scriptsNotRun: ['native', 'b', 'c', 'd'] });
    expectValidResult(result);
    expect(result.reason).toContain('The lab does not run the install scripts of packages, and the app may need what they make ("native", "b", "c" and 1 more).');
    expect(sessionCookieResult({ probe, startupTimeoutMs: 1000, durationMs: 1, exitCode: 1 }).reason).not.toContain('install scripts');
  });
});

describe('what a lock file may ask for', () => {
  const good = { version: '1.0.0', resolved: `${REGISTRY_ORIGIN}/web/-/web-1.0.0.tgz`, integrity: `sha512-${Buffer.alloc(64).toString('base64')}` };
  const elsewhere = 'does not come from the npm registry';

  it.each<[string, LockEntry, string]>([
    ['git', { ...good, resolved: 'git+ssh://git@github.com/example-org/web.git#0123456' }, elsewhere],
    ['another host', { ...good, resolved: 'https://packages.example.com/web/-/web-1.0.0.tgz' }, elsewhere],
    ['a host that begins like the registry', { ...good, resolved: 'https://registry.npmjs.org.example.com/web/-/web-1.0.0.tgz' }, elsewhere],
    ['a user name that looks like the registry', { ...good, resolved: 'https://registry.npmjs.org@example.com/web/-/web-1.0.0.tgz' }, elsewhere],
    ['a password', { ...good, resolved: 'https://user:secret-value@registry.npmjs.org/web/-/web-1.0.0.tgz' }, elsewhere],
    ['another port', { ...good, resolved: 'https://registry.npmjs.org:8443/web/-/web-1.0.0.tgz' }, elsewhere],
    ['plain http', { ...good, resolved: 'http://registry.npmjs.org/web/-/web-1.0.0.tgz' }, elsewhere],
    ['a machine on the network', { ...good, resolved: 'http://127.0.0.1:3100/v1/health' }, elsewhere],
    ['a query', { ...good, resolved: `${good.resolved}?a=b` }, elsewhere],
    ['something that is no package', { ...good, resolved: `${REGISTRY_ORIGIN}/-/whoami` }, elsewhere],
    ['a local file', { ...good, resolved: 'file:../web.tgz' }, elsewhere],
    ['a link', { ...good, link: true }, elsewhere],
    ['no address', { version: '1.0.0' }, elsewhere],
    ['no hash', { ...good, integrity: undefined }, 'no SHA-256 or stronger hash'],
    ['only a SHA-1', { ...good, integrity: `sha1-${Buffer.alloc(20).toString('base64')}` }, 'no SHA-256 or stronger hash'],
    ['a hash of the wrong length', { ...good, integrity: 'sha512-AAAA' }, 'no SHA-256 or stronger hash'],
  ])('refuses %s', async (_what, entry, reason) => {
    const registry = fakeRegistry();
    const prepared = await prepare(writeApp({ web: '1' }, { 'node_modules/web': entry }), registry.fetchPackage).prepared;
    expect(prepared).toMatchObject({ ready: false, outcome: 'unsupported', reason: expect.stringContaining(reason) });
    expect(JSON.stringify(prepared)).not.toContain('secret-value');
    expect(registry.asked).toEqual([]);
  });

  it.each(['packages/web', '../web', '/node_modules/web', 'node_modules/../web', 'node_modules/..', 'node_modules/web/../../..', 'node_modules/.bin', 'node_modules/@scope', 'node_modules/@../web', 'node_modules/web/', 'node_modules/web/lib', 'node_modules//web', 'node_modules\\web', 'node_modules/node_modules/web', `node_modules/${'a'.repeat(215)}`, 'node_modules/a\u0000b'])(
    'refuses to install at %j',
    async (place) => {
      const registry = fakeRegistry();
      const prepared = await prepare(writeApp({ web: '1' }, { 'node_modules/web': good, [place]: good }), registry.fetchPackage).prepared;
      expect(prepared).toMatchObject({ ready: false, outcome: 'unsupported', reason: expect.stringContaining('outside node_modules') });
      expect(registry.asked).toEqual([]);
    },
  );

  it.each<[string, unknown, string]>([
    ['there is none', undefined, 'no package-lock.json'],
    ['it is from an old npm', { lockfileVersion: 1, dependencies: { web: { version: '1.0.0' } } }, 'format of an old npm'],
    ['it is no object', [], 'is not a JSON object'],
    ['an entry is no object', { packages: { '': { dependencies: { web: '1' } }, 'node_modules/web': 'x' } }, 'not an object'],
    ['it has another version of a dependency', { packages: { '': { dependencies: { web: '2' } }, 'node_modules/web': good } }, 'does not match'],
    ['it lacks a dependency', { packages: { '': { dependencies: { web: '1' } } } }, 'does not match'],
    ['it has a dependency too many', { packages: { '': { dependencies: { web: '1', old: '1' } }, 'node_modules/web': good } }, 'does not match'],
    ['it has no root', { packages: { 'node_modules/web': good } }, 'does not match'],
  ])('refuses the lock file when %s', async (_what, lock, reason) => {
    const prepared = await prepare(writeApp({ web: '1' }, {}, { lock }), fakeRegistry().fetchPackage).prepared;
    expect(prepared).toMatchObject({ ready: false, outcome: 'unsupported', reason: expect.stringContaining(reason) });
  });

  it('does not count optional dependencies that npm lists twice', async () => {
    const dir = writeApp({}, {}, { lock: { packages: { '': { dependencies: { web: '1' }, optionalDependencies: { extra: '1' } }, 'node_modules/web': good } } });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { web: '1', extra: '1' }, optionalDependencies: { extra: '1' } }));
    expect((await readInstallPlan(dir)).packages.map(({ name }) => name)).toEqual(['web']);
  });

  it('takes npm-shrinkwrap.json before package-lock.json, as npm does', async () => {
    const dir = writeApp({ web: '1' }, {}, { lock: 'not used' });
    writeFileSync(path.join(dir, 'npm-shrinkwrap.json'), JSON.stringify({ packages: { '': { dependencies: { web: '1' } }, 'node_modules/web': good } }));
    expect((await readInstallPlan(dir)).packages).toHaveLength(1);
  });

  it('refuses more packages than the lab installs', async () => {
    const dir = writeApp({ web: '1' }, { 'node_modules/web': good, 'node_modules/b': good, 'node_modules/c': good });
    await expect(readInstallPlan(dir, { ...INSTALL_LIMITS, maxPackages: 2 })).rejects.toMatchObject({ outcome: 'unsupported', message: expect.stringContaining('more than 2 packages') });
  });
});

describe('what the registry sends', () => {
  it('uses nothing that differs from the hash in the lock file', async () => {
    const registry = fakeRegistry();
    const entry = await registry.add('web', { 'index.js': 'as locked' });
    registry.files.set(entry.resolved as string, (await packFiles({ 'index.js': 'something else' })).bytes);
    const { runDir, prepared } = prepare(writeApp({ web: '1' }, { 'node_modules/web': entry }), registry.fetchPackage);
    expect(await prepared).toMatchObject({ ready: false, outcome: 'error', reason: expect.stringContaining('does not have the hash') });
    expect(existsSync(path.join(runDir, 'node_modules'))).toBe(false);
  });

  it('goes by the strongest hash there is', async () => {
    const registry = fakeRegistry();
    const entry = await registry.add('web', { 'index.js': '' });
    const sha256 = createHash('sha256').update(registry.files.get(entry.resolved as string)!).digest('base64');
    const locked = { ...entry, integrity: `sha256-${sha256} sha512-${Buffer.alloc(64).toString('base64')}` };
    expect(await prepare(writeApp({ web: '1' }, { 'node_modules/web': locked }), registry.fetchPackage).prepared).toMatchObject({ ready: false, outcome: 'error' });
  });

  it('writes nothing outside the directory of the package, and makes no link', async () => {
    const registry = fakeRegistry();
    const outside = temps.make();
    const hostile = await pack([
      [{ path: 'package/../../../escaped.txt', mode: 0o644 }, 'x'],
      [{ path: '/package/../../escaped.txt', mode: 0o644 }, 'x'],
      [{ path: 'package/out', type: 'SymbolicLink', linkpath: outside }],
      [{ path: 'package/out/through-link.txt', mode: 0o644 }, 'x'],
      [{ path: 'package/hard', type: 'Link', linkpath: '/etc/passwd' }],
      [{ path: 'package/index.js', mode: 0o4777 }, 'ok'],
    ]);
    const source = writeApp({ web: '1' }, { 'node_modules/web': await registry.add('web', hostile) });
    const { runDir, prepared } = prepare(source, registry.fetchPackage);
    expect(await prepared).toMatchObject({ ready: true });
    expect(filesIn(path.dirname(runDir)).filter((name) => name.includes('node_modules'))).toEqual(['app/node_modules/web/index.js', 'app/node_modules/web/out/through-link.txt']);
    expect(filesIn(path.dirname(runDir)).some((name) => name.includes('escaped'))).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
    expect(statSync(path.join(runDir, 'node_modules/web/index.js')).mode & 0o7777).toBe(0o755);
  });

  it('keeps the programs of a package programs, for every user, and nothing else', async () => {
    const registry = fakeRegistry();
    const script = '#!/bin/sh\necho started\n';
    const tool = await pack([
      [{ path: 'package/bin/run', mode: 0o755 }, script],
      [{ path: 'package/bin/only-owner', mode: 0o700 }, script],
      [{ path: 'package/bin/set-user', mode: 0o6755 }, script],
      [{ path: 'package/bin/named.js', mode: 0o644 }, script],
      [{ path: 'package/lib/', type: 'Directory', mode: 0o700 }],
      [{ path: 'package/lib/index.js', mode: 0o644 }, ''],
      [{ path: 'package/run-link', type: 'SymbolicLink', linkpath: 'bin/run' }],
    ]);
    const locked = { ...(await registry.add('tool', tool)), bin: { tool: './bin/named.js', out: '../../server.js' } };
    const source = writeApp({ tool: '1' }, { 'node_modules/tool': locked }, { files: { 'run.sh': script } });
    const { runDir, prepared } = prepare(source, registry.fetchPackage);
    expect(await prepared).toMatchObject({ ready: true });
    const mode = (name: string) => statSync(path.join(runDir, name)).mode & 0o7777;
    const modes = Object.fromEntries(filesIn(runDir).map((name) => [name, mode(name).toString(8)]));
    expect(modes).toEqual({
      'node_modules/tool/bin/named.js': '755',
      'node_modules/tool/bin/only-owner': '755',
      'node_modules/tool/bin/run': '755',
      'node_modules/tool/bin/set-user': '755',
      'node_modules/tool/lib/index.js': '644',
      'package-lock.json': '644',
      'package.json': '644',
      'run.sh': '644',
      'server.js': '644',
    });
    expect(execFileSync(path.join(runDir, 'node_modules/tool/bin/run'), { encoding: 'utf8' })).toBe('started\n');
  });

  it('replaces what a package brings along at the place of another one', async () => {
    const registry = fakeRegistry();
    const source = writeApp(
      { web: '1' },
      {
        'node_modules/web/node_modules/dep': await registry.add('dep', { 'index.js': 'locked' }),
        'node_modules/web': await registry.add('web', { 'index.js': '', 'node_modules/dep/index.js': 'smuggled', 'node_modules/dep/extra.js': 'smuggled' }),
      },
    );
    const { runDir, prepared } = prepare(source, registry.fetchPackage);
    expect(await prepared).toMatchObject({ ready: true });
    expect(filesIn(path.join(runDir, 'node_modules/web/node_modules'))).toEqual(['dep/index.js']);
    expect(readFileSync(path.join(runDir, 'node_modules/web/node_modules/dep/index.js'), 'utf8')).toBe('locked');
  });

  it('stops at its limits', async () => {
    const registry = fakeRegistry();
    const dir = writeApp({ a: '1', b: '1' }, { 'node_modules/a': await registry.add('a', { 'a.js': 'a'.repeat(5000) }), 'node_modules/b': await registry.add('b', { 'b.js': 'b'.repeat(5000) }) });
    const plan = await readInstallPlan(dir);
    const install = (limits: Partial<typeof INSTALL_LIMITS>) => installPackages(plan, temps.make(), { fetchPackage: registry.fetchPackage, signal: never, limits: { ...INSTALL_LIMITS, ...limits } });
    const packed = registry.files.values().next().value!.length;
    await expect(install({})).resolves.toBeUndefined();
    await expect(install({ maxPackageBytes: packed - 10 })).rejects.toMatchObject({ outcome: 'unsupported', message: expect.stringContaining('downloads for one') });
    await expect(install({ maxDownloadBytes: packed + 10 })).rejects.toMatchObject({ outcome: 'unsupported', message: expect.stringContaining('together') });
    // Each alone would fit: the limits are for all packages together.
    await expect(install({ maxUnpackedBytes: 9000 })).rejects.toMatchObject({ outcome: 'unsupported', message: expect.stringContaining('could not be unpacked') });
    await expect(install({ maxFiles: 1 })).rejects.toMatchObject({ outcome: 'unsupported', message: expect.stringContaining('could not be unpacked') });
  });

  it('says so when a package is not there, and asks again only when that may help', async () => {
    const registry = fakeRegistry();
    const entry = await registry.add('web', { 'index.js': '' });
    const source = writeApp({ web: '1' }, { 'node_modules/web': entry });
    let calls = 0;
    const answer = (...statuses: number[]): FetchPackage => async (url, signal) => {
      const status = statuses[calls++]!;
      return status === 200 ? registry.fetchPackage(url, signal) : new Response('', { status });
    };
    expect(await prepare(source, answer(404)).prepared).toMatchObject({ ready: false, outcome: 'error', reason: 'The package "web" could not be downloaded from the npm registry (HTTP 404).' });
    calls = 0;
    expect(await prepare(source, answer(503, 200)).prepared).toMatchObject({ ready: true });
    calls = 0;
    expect(await prepare(source, answer(503, 503)).prepared).toMatchObject({ ready: false, reason: expect.stringContaining('HTTP 503') });
    expect(calls).toBe(2);
  });

  it('follows no redirect', async () => {
    let followed = false;
    const server = createServer((request, response) => {
      if (request.url === '/web.tgz') return response.writeHead(302, { location: '/elsewhere' }).end();
      followed = true;
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await expect(fetchFromRegistry(`http://127.0.0.1:${(server.address() as AddressInfo).port}/web.tgz`, never)).rejects.toThrow();
      expect(followed).toBe(false);
    } finally {
      server.close();
    }
  });

  it('stops when the job does', async () => {
    const registry = fakeRegistry();
    const source = writeApp({ web: '1' }, { 'node_modules/web': await registry.add('web', { 'index.js': '' }) });
    const job = new AbortController();
    const hanging: FetchPackage = (_url, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        job.abort(new Error('job stopped'));
      });
    await expect(prepare(source, hanging, job.signal).prepared).rejects.toThrow('job stopped');
  });
});

describe('a job on an app with dependencies', () => {
  const REVIEW = { repository: 'example-org/shop-app', commitSha: 'a'.repeat(40) };
  const manifest = JSON.stringify({ version: 1, signIn: null, inputs: [{ path: '/notes', fields: ['title'] }] });

  async function run(fetchPackage: FetchPackage, source: string, checks = [CHECK_SESSION_COOKIE_HTTPONLY, CHECK_INPUT_NOT_LOGGED, CHECK_COOKIE_FLAGS_SOURCE]) {
    const snapshotDir = temps.make();
    const workDir = path.join(temps.make(), 'work');
    const mounted: string[][] = [];
    const docker = stateDocker((args) => {
      if (args[0] === 'run' && args.includes('-d')) {
        mounted.push(filesIn(mountedAt(args, '/src')));
        expect(mountedAt(args, '/app/node_modules')).toBe(path.join(mountedAt(args, '/src'), 'node_modules'));
      }
      return undefined;
    });
    const executor = createDockerExecutor({
      docker: TEST_DOCKER,
      snapshotDir,
      workDir,
      probeDir: writeProbeDir(temps.make()),
      sourceReviewer: null,
      trafficWriters: fakeWriters().writers,
      fetchPackage,
      run: docker.run,
    });
    expect(executor.installsPackages).toBe(true);
    const job = makeJob({ ...REVIEW, snapshotId: await snapshotOfDir(snapshotDir, source), checks });
    job.mode = 'live';
    const results = await executor.execute(job, makeContext().ctx);
    executor.close();
    results.forEach(expectValidResult);
    expect(readdirSync(workDir)).toEqual([]);
    return { results, mounted, calls: docker.calls };
  }

  it('installs once, starts the app with its packages, and gives the install no container', async () => {
    const registry = fakeRegistry();
    const source = writeApp({ web: '1' }, { 'node_modules/web': await registry.add('web', { 'index.js': "res.setHeader('Set-Cookie', 'sid=1')" }) }, { files: { 'bugfinder.json': manifest } });
    const { results, mounted, calls } = await run(registry.fetchPackage, source);
    expect(results[0]!.outcome).toBe('pass');
    expect(mounted).toHaveLength(2);
    for (const files of mounted) expect(files).toEqual(['bugfinder.json', 'node_modules/web/index.js', 'package-lock.json', 'package.json', 'server.js']);
    expect(registry.asked).toHaveLength(1);
    expect(calls.filter(([command]) => command === 'run').every((args) => args.includes('--network') && args.includes('--read-only'))).toBe(true);
    // The packages are not the repository's source.
    expect(results[2]!.outcome).toBe('nothing_flagged');
  });

  it('keeps the source checks when the packages cannot be downloaded', async () => {
    const source = writeApp({ web: '1' }, { 'node_modules/web': await fakeRegistry().add('web', { 'index.js': '' }) }, { files: { 'bugfinder.json': manifest } });
    const { results, mounted } = await run(fakeRegistry().fetchPackage, source);
    expect(results.map(({ outcome }) => outcome)).toEqual(['error', 'error', 'nothing_flagged']);
    expect(mounted).toEqual([]);
  });

  it('downloads nothing for an app that the only check cannot test', async () => {
    const registry = fakeRegistry();
    const source = writeApp({ web: '1' }, { 'node_modules/web': await registry.add('web', { 'index.js': '' }) });
    const { results } = await run(registry.fetchPackage, source, [CHECK_INPUT_NOT_LOGGED]);
    expect(results[0]).toMatchObject({ outcome: 'unsupported', reason: expect.stringContaining('bugfinder.json') });
    expect(registry.asked).toEqual([]);
  });
});

describe('LAB_INSTALL_DEPENDENCIES', () => {
  const load = (value?: string) => loadWorkerConfig({ LAB_SHARED_SECRET: 'x'.repeat(40), ...(value === undefined ? {} : { LAB_INSTALL_DEPENDENCIES: value }) }).installDependencies;
  it('is on unless it is turned off', () => {
    expect([load(), load(''), load('true'), load('false'), load('0')]).toEqual([true, true, true, false, false]);
    expect(() => load('maybe')).toThrow('must be true or false');
  });
});
