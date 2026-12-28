/**
 * An Express app with its packages from the real npm registry, in real containers. Needs Docker,
 * npm and the network, so it only runs when asked to:
 *   REAL_LAB_IMAGE=node:22-slim npx vitest run tests/lab-checks/real-dependencies.test.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import { fetchFromRegistry } from '../../src/lab/dependencies.ts';
import { createDockerExecutor } from '../../src/lab/executors/docker.ts';
import { makeTempDirs, snapshotOfDir, TEST_DOCKER } from './docker-fakes.ts';
import { expectValidResult, makeContext, makeJob } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const image = process.env.REAL_LAB_IMAGE;
const temps = makeTempDirs();
afterEach(() => temps.cleanup());

interface AppOptions {
  httpOnly: boolean;
  logsBodies: boolean;
  /** More of server.js, before the app listens. */
  more?: string;
  packages?: string[];
  /** A file that makes the source too large to copy. */
  largeFile?: boolean;
}

function writeApp(dir: string, { httpOnly, logsBodies, more = '', packages = [], largeFile = false }: AppOptions): void {
  if (largeFile) writeFileSync(path.join(dir, 'large.bin'), Buffer.alloc(33 * 1024 * 1024));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo-express', version: '1.0.0', private: true, scripts: { preinstall: 'exit 1', postinstall: 'exit 1' } }));
  writeFileSync(
    path.join(dir, 'server.js'),
    `
const express = require('express');
const session = require('express-session');
const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(session({ secret: 'demo', resave: false, saveUninitialized: false, cookie: { httpOnly: ${httpOnly} } }));
${logsBodies ? 'app.use((req, res, next) => { console.log(req.method, req.url, req.body); next(); });' : ''}
app.post('/login', (req, res) => {
  const { username, password } = req.body;
  if (username !== process.env.LAB_SYNTHETIC_USER || password !== process.env.LAB_SYNTHETIC_PASSWORD) return res.status(401).send('no');
  req.session.regenerate(() => { req.session.user = username; res.redirect('/notes'); });
});
app.use((req, res, next) => (req.session.user ? next() : res.redirect('/login')));
app.get('/notes', (req, res) => res.send('notes'));
app.post('/notes', (req, res) => res.redirect(303, '/notes'));
${more}
app.listen(process.env.PORT);
`,
  );
  writeFileSync(
    path.join(dir, 'bugfinder.json'),
    JSON.stringify({
      version: 1,
      signIn: { path: '/login', usernameField: 'username', passwordField: 'password' },
      inputs: [{ path: '/notes', fields: ['title'], accepted: { status: 303, location: '/notes' } }],
    }),
  );
  // --ignore-scripts, so that the scripts above fail nowhere but where the lab would run them.
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', 'express', 'express-session', ...packages], { cwd: dir, stdio: 'ignore' });
}

async function review(options: AppOptions) {
  const dir = temps.make();
  writeApp(dir, options);
  const snapshotDir = temps.make();
  const snapshotId = await snapshotOfDir(snapshotDir, dir);
  const workDir = path.join(temps.make(), 'work');
  mkdirSync(workDir);
  const executor = createDockerExecutor({
    docker: { ...TEST_DOCKER, runtimeImage: image!, startupTimeoutMs: 20_000 },
    snapshotDir,
    workDir,
    sourceReviewer: null,
    trafficWriters: fakeWriters(['m'], () => 'a few ordinary words here').writers,
    fetchPackage: fetchFromRegistry,
  });
  const job = makeJob({ repository: 'example-org/demo-express', commitSha: 'a'.repeat(40), snapshotId, checks: [CHECK_SESSION_COOKIE_HTTPONLY, CHECK_INPUT_NOT_LOGGED] });
  job.mode = 'live';
  try {
    const results = await executor.execute(job, makeContext().ctx);
    results.forEach(expectValidResult);
    return results;
  } finally {
    executor.close();
  }
}

const outcomes = (results: Awaited<ReturnType<typeof review>>) => results.map((result) => `${result.outcome}${result.reason ? `: ${result.reason}` : ''}`);

describe.skipIf(!image)('an Express app in real containers', { timeout: 120_000 }, () => {
  it('fails both checks for an app with both problems', async () => {
    expect(outcomes(await review({ httpOnly: false, logsBodies: true }))).toEqual(['fail', 'fail']);
  });

  it('passes both checks for an app without them', async () => {
    expect(outcomes(await review({ httpOnly: true, logsBodies: false }))).toEqual(['pass', 'pass']);
  });

  it('gives the app and its packages no way out, and no way to change the packages', async () => {
    const more = `
const attempts = [
  () => fetch('https://registry.npmjs.org/', { signal: AbortSignal.timeout(3000) }),
  () => fetch('http://172.17.0.1:2375/', { signal: AbortSignal.timeout(3000) }),
  () => require('node:fs').promises.writeFile(require.resolve('express'), 'changed'),
  () => require('node:fs').promises.writeFile('/src/server.js', 'changed'),
  () => require('node:fs').promises.writeFile('/app/node_modules/new', 'new'),
  () => require('node:fs').promises.writeFile('/new', 'new'),
];
Promise.allSettled(attempts.map((attempt) => attempt())).then((all) => {
  if (all.some((one) => one.status === 'fulfilled')) process.exit(3);
});`;
    expect(outcomes(await review({ httpOnly: true, logsBodies: false, more }))[0]).toBe('pass');
  });

  it('lets the app keep a database in its own folder, and gives every check a fresh one', async () => {
    const more = `
const { mkdirSync, existsSync, writeFileSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const dir = require('node:path').join(__dirname, 'data');
if (existsSync(dir)) process.exit(3);
mkdirSync(dir);
const db = new DatabaseSync(dir + '/app.db');
db.exec('CREATE TABLE notes (id INTEGER); INSERT INTO notes VALUES (1)');
if (db.prepare('SELECT count(*) AS n FROM notes').get().n !== 1) process.exit(4);
writeFileSync('server.js', 'changed');`;
    expect(outcomes(await review({ httpOnly: true, logsBodies: false, more }))).toEqual(['pass', 'pass']);
  });

  it('starts an app from its read-only source when that is too large to copy', async () => {
    const more = `
if (require('node:fs').statSync('large.bin').size !== ${33 * 1024 * 1024}) process.exit(3);
try { require('node:fs').writeFileSync('/app/new', 'new'); } catch { module.exports = 'read-only'; }
if (module.exports !== 'read-only') process.exit(4);`;
    expect(outcomes(await review({ httpOnly: true, logsBodies: false, more, largeFile: true }))[0]).toBe('pass');
  });

  it('lets a package start a program of its own', async () => {
    const more = `
const { execFileSync } = require('node:child_process');
const { statSync } = require('node:fs');
const esbuild = require('node:path').join(require.resolve('@esbuild/linux-' + process.arch + '/package.json'), '../bin/esbuild');
if ((statSync(esbuild).mode & 0o7777) !== 0o755) process.exit(3);
if (!/^\\d/.test(execFileSync(esbuild, ['--version'], { encoding: 'utf8' }))) process.exit(4);
if (!require('esbuild').transformSync('const a: number = 1', { loader: 'ts' }).code.includes('const a = 1')) process.exit(5);`;
    expect(outcomes(await review({ httpOnly: true, logsBodies: false, more, packages: ['esbuild'] }))[0]).toBe('pass');
  });

  it('loads a package with a native part that the package brings along', async () => {
    const more = `if (!require('bcryptjs').compareSync('x', require('bcryptjs').hashSync('x', 4))) process.exit(3);
const { hashSync, compareSync } = require('bcrypt');
if (!compareSync('x', hashSync('x', 4))) process.exit(3);`;
    expect(outcomes(await review({ httpOnly: true, logsBodies: false, more, packages: ['bcrypt', 'bcryptjs'] }))[0]).toBe('pass');
  });
});
