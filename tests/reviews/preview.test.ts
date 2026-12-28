import { describe, expect, it } from 'vitest';
import { FIXTURE_REPOS, FIXTURE_REPOS_DIR } from '../../fixtures/manifest.ts';
import { CHECK_CATALOG, CHECK_COMMITTED_SECRETS, CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import type { CommitContents } from '../../src/core/ports.ts';
import { createFixtureGitHubProvider } from '../../src/github/fixture.ts';
import { readInputManifest } from '../../src/lab/checks/input-manifest.ts';
import { detectStack } from '../../src/lab/checks/stack.ts';
import { REGISTRY_ORIGIN } from '../../src/lab/dependencies.ts';
import type { LabModelsV1, ModelState } from '../../src/lab/contract.ts';
import { PREVIEW_FILES, PREVIEW_NAMES, canRun, forecastChecks, forecastCommit } from '../../src/reviews/preview.ts';

type Entry = string | { regular?: boolean; size?: number; mayBeLeftOut?: true };

/** A commit with these files at its root, and more paths below it. */
function commit(root: Record<string, Entry>, options: { files?: string[]; complete?: boolean } = {}): CommitContents {
  const entries = Object.entries(root).map(([name, value]) => [name, typeof value === 'string' ? { regular: true, size: value.length, text: value } : { regular: true, size: 1, ...value }] as const);
  return { files: [...entries.filter(([, e]) => e.regular).map(([name]) => name), ...(options.files ?? [])], complete: options.complete ?? true, root: new Map(entries) };
}

const SESSION = CHECK_SESSION_COOKIE_HTTPONLY.id;
const INPUT = CHECK_INPUT_NOT_LOGGED.id;
const COOKIES = CHECK_COOKIE_FLAGS_SOURCE.id;
const SECRETS = CHECK_COMMITTED_SECRETS.id;
const MODEL = CHECK_MODEL_SOURCE_REVIEW.id;
const forecast = async (contents: CommitContents) => Object.fromEntries(await forecastCommit(CHECK_CATALOG, contents));
const READY = { state: 'ready', note: null };
const manifest = (accepted?: object) => JSON.stringify({ version: 1, signIn: null, inputs: [{ path: '/notes', fields: ['body'], ...(accepted ? { accepted } : {}) }] });

const express = { 'server.js': '', 'package.json': '{"dependencies":{"express":"^5.0.0"}}' };
const lockFile = (resolved = `${REGISTRY_ORIGIN}/express/-/express-5.0.0.tgz`) =>
  JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { express: '^5.0.0' } }, 'node_modules/express': { version: '5.0.0', resolved, integrity: `sha512-${Buffer.alloc(64).toString('base64')}` } } });

describe('what a commit means for each check', () => {
  it('has nothing against a commit that holds all a check needs', async () => {
    const all = await forecast(commit({ 'server.js': '', 'package.json': '{}', 'bugfinder.json': manifest({ status: 303, location: '/notes' }) }));
    expect(all).toEqual({ [SESSION]: READY, [INPUT]: READY, [COOKIES]: READY, [SECRETS]: READY, [MODEL]: READY });
  });

  it('reads the lock file of an app with dependencies by the rules of the lab, for both checks that start it', async () => {
    const accepted = manifest({ status: 303, location: '/notes' });
    const needs = { state: 'ready', note: null, dependencies: 1 };
    for (const name of ['package-lock.json', 'npm-shrinkwrap.json']) {
      expect(await forecast(commit({ ...express, 'bugfinder.json': accepted, [name]: lockFile() }))).toEqual({ [SESSION]: needs, [INPUT]: needs, [COOKIES]: READY, [SECRETS]: READY, [MODEL]: READY });
    }
    const noLock = await forecast(commit({ ...express, 'bugfinder.json': accepted }));
    expect(noLock[SESSION]).toMatchObject({ state: 'blocked', note: expect.stringContaining('no package-lock.json at the repository root') });
    expect(noLock[INPUT]).toEqual(noLock[SESSION]);
    const elsewhere = await forecast(commit({ ...express, 'package-lock.json': lockFile('git+ssh://git@example.com/a/express.git') }));
    expect(elsewhere[SESSION]).toMatchObject({ state: 'blocked', note: expect.stringContaining('"express" does not come from the npm registry') });
  });

  it('does not guess about a lock file that was not read, but still sees that bugfinder.json is missing', async () => {
    const all = await forecast(commit({ ...express, 'package-lock.json': { size: 2 * 1024 * 1024 } }));
    expect(all[SESSION]).toEqual({ state: 'unknown', note: 'package-lock.json is too large to look at before a review.', dependencies: 1 });
    expect(all[INPUT]).toEqual({ state: 'blocked', note: 'There is no bugfinder.json at the repository root.' });
    expect((await forecast(commit({ ...express, 'package-lock.json': { mayBeLeftOut: true } })))[SESSION]).toMatchObject({ state: 'unknown' });
  });

  it('says what is missing in a repository of another language, which the model and the check for secrets can still read', async () => {
    const all = await forecast(commit({ 'app.py': '' }, { files: ['node_modules/left-pad/index.js'] }));
    expect(all[SESSION]).toEqual({ state: 'blocked', note: 'There is no server.js at the repository root.' });
    expect(all[COOKIES]).toEqual({ state: 'blocked', note: 'This commit has no JavaScript or TypeScript files.' });
    expect(all[SECRETS]).toEqual(READY);
    expect(all[MODEL]).toEqual(READY);
  });

  it('finds source files below the root, and does not call them missing in a list that was cut short', async () => {
    expect((await forecast(commit({}, { files: ['web/src/App.TSX'] })))[COOKIES]).toEqual(READY);
    expect((await forecast(commit({}, { complete: false })))[COOKIES]).toMatchObject({ state: 'unknown' });
  });

  it('looks at bugfinder.json only once the app can start, and warns when the check could not pass', async () => {
    const app = { 'server.js': '' };
    expect((await forecast(commit(app)))[INPUT]).toEqual({ state: 'blocked', note: 'There is no bugfinder.json at the repository root.' });
    expect((await forecast(commit({ ...app, 'bugfinder.json': '{' })))[INPUT]).toEqual({ state: 'blocked', note: 'bugfinder.json could not be read as JSON.' });
    const open = (await forecast(commit({ ...app, 'bugfinder.json': manifest() })))[INPUT]!;
    expect(open.state).toBe('ready');
    expect(open.note).toContain('("accepted") for /notes');
  });

  it('does not take a link for the file, and does not guess about a file that may be left out of the archive', async () => {
    expect((await forecast(commit({ 'server.js': { regular: false } })))[SESSION]).toEqual({ state: 'blocked', note: 'server.js at the repository root is not a regular file.' });
    const all = await forecast(commit({ 'server.js': { mayBeLeftOut: true } }));
    expect(all[SESSION]).toEqual({ state: 'unknown', note: '.gitattributes may keep server.js out of what a review reads.' });
    expect(all[MODEL]).toEqual(READY);
  });

  it('agrees with the lab on every demo commit', async () => {
    const github = createFixtureGitHubProvider();
    for (const repo of FIXTURE_REPOS) {
      const ref = (await github.checkRepoAccess('usr_anyone00', repo.id))!;
      for (const { sha, revisionDir } of repo.commits) {
        const all = await forecast(await github.commitContents!('usr_anyone00', ref, sha, PREVIEW_FILES, PREVIEW_NAMES));
        const dir = `${FIXTURE_REPOS_DIR}/${revisionDir}`;
        const stack = await detectStack(dir);
        const reading = await readInputManifest(dir);
        expect(all[SESSION], revisionDir).toEqual(stack.supported ? READY : { state: 'blocked', note: stack.detail });
        expect(all[INPUT]!.state, revisionDir).toBe(stack.supported && reading.ok ? 'ready' : 'blocked');
      }
    }
  });
});

describe('whether a check can run', () => {
  const lab = (state: ModelState): LabModelsV1 => ({ contract_version: '1', checks: [{ check: CHECK_MODEL_SOURCE_REVIEW, state }] });
  const answers = async (contents: CommitContents | null, models: LabModelsV1 | null) =>
    Object.fromEntries(forecastChecks(CHECK_CATALOG, contents && (await forecastCommit(CHECK_CATALOG, contents)), models).map((f) => [f.check.id, canRun(f)]));

  it.each([['available', 'yes'], ['busy', 'yes'], ['unavailable', 'no'], ['not_configured', 'no']] as const)('with a model that is %s: %s', async (state, answer) => {
    const all = await answers(commit({ 'server.js': '' }), lab(state));
    expect(all[MODEL]).toBe(answer);
    // The checks without a model do not care.
    expect(all[SESSION]).toBe('yes');
  });

  it('needs a lab that installs packages when the app has dependencies, and says so when it does not', async () => {
    const session = async (contents: CommitContents, installs?: boolean) => {
      const all = forecastChecks(CHECK_CATALOG, await forecastCommit(CHECK_CATALOG, contents), { ...lab('available'), ...(installs === undefined ? {} : { installs_packages: installs }) });
      const found = all.find((f) => f.check.id === SESSION)!;
      return [canRun(found), found.commit.note];
    };
    const app = commit({ ...express, 'package-lock.json': lockFile() });
    expect(await session(app, true)).toEqual(['yes', null]);
    expect(await session(app, false)).toEqual(['no', 'package.json lists 1 dependency, and this lab does not install packages.']);
    expect(await session(app)).toEqual(['unknown', 'The app has dependencies, and the lab did not say whether it installs packages.']);
    // A better lock file would not help there.
    expect((await session(commit(express), false))[1]).toBe('package.json lists 1 dependency, and this lab does not install packages.');
    expect((await session(commit(express)))[0]).toBe('no');
    // An app without any does not care.
    expect(await session(commit({ 'server.js': '' }), false)).toEqual(['yes', null]);
  });

  it('is not known without word of the lab or of GitHub, but a certain obstacle still counts', async () => {
    expect(await answers(commit({ 'server.js': '' }), null)).toEqual({ [SESSION]: 'yes', [INPUT]: 'no', [COOKIES]: 'yes', [SECRETS]: 'yes', [MODEL]: 'unknown' });
    expect(await answers(null, lab('unavailable'))).toEqual({ [SESSION]: 'unknown', [INPUT]: 'unknown', [COOKIES]: 'unknown', [SECRETS]: 'unknown', [MODEL]: 'no' });
  });
});
