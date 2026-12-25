import { describe, expect, it } from 'vitest';
import { FIXTURE_REPOS, FIXTURE_REPOS_DIR } from '../../fixtures/manifest.ts';
import { CHECK_CATALOG, CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import type { CommitContents } from '../../src/core/ports.ts';
import { createFixtureGitHubProvider } from '../../src/github/fixture.ts';
import { readInputManifest } from '../../src/lab/checks/input-manifest.ts';
import { detectStack } from '../../src/lab/checks/stack.ts';
import type { LabModelsV1, ModelState } from '../../src/lab/contract.ts';
import { PREVIEW_FILES, canRun, forecastChecks, forecastCommit } from '../../src/reviews/preview.ts';

type Entry = string | { regular?: boolean; size?: number; mayBeLeftOut?: true };

/** A commit with these files at its root, and more paths below it. */
function commit(root: Record<string, Entry>, options: { files?: string[]; complete?: boolean } = {}): CommitContents {
  const entries = Object.entries(root).map(([name, value]) => [name, typeof value === 'string' ? { regular: true, size: value.length, text: value } : { regular: true, size: 1, ...value }] as const);
  return { files: [...entries.filter(([, e]) => e.regular).map(([name]) => name), ...(options.files ?? [])], complete: options.complete ?? true, root: new Map(entries) };
}

const SESSION = CHECK_SESSION_COOKIE_HTTPONLY.id;
const INPUT = CHECK_INPUT_NOT_LOGGED.id;
const COOKIES = CHECK_COOKIE_FLAGS_SOURCE.id;
const MODEL = CHECK_MODEL_SOURCE_REVIEW.id;
const forecast = async (contents: CommitContents) => Object.fromEntries(await forecastCommit(CHECK_CATALOG, contents));
const READY = { state: 'ready', note: null };
const manifest = (accepted?: object) => JSON.stringify({ version: 1, signIn: null, inputs: [{ path: '/notes', fields: ['body'], ...(accepted ? { accepted } : {}) }] });

describe('what a commit means for each check', () => {
  it('has nothing against a commit that holds all a check needs', async () => {
    const all = await forecast(commit({ 'server.js': '', 'package.json': '{}', 'bugfinder.json': manifest({ status: 303, location: '/notes' }) }));
    expect(all).toEqual({ [SESSION]: READY, [INPUT]: READY, [COOKIES]: READY, [MODEL]: READY });
  });

  it('names the dependencies that keep the app from starting, for both checks that start it', async () => {
    const all = await forecast(commit({ 'server.js': '', 'package.json': '{"dependencies":{"express":"5"}}', 'bugfinder.json': manifest() }));
    const blocked = { state: 'blocked', note: 'package.json lists 1 dependency, and the lab never installs packages.' };
    expect(all).toEqual({ [SESSION]: blocked, [INPUT]: blocked, [COOKIES]: READY, [MODEL]: READY });
  });

  it('says what is missing in a repository of another language, which the model can still read', async () => {
    const all = await forecast(commit({ 'app.py': '' }, { files: ['node_modules/left-pad/index.js'] }));
    expect(all[SESSION]).toEqual({ state: 'blocked', note: 'There is no server.js at the repository root.' });
    expect(all[COOKIES]).toEqual({ state: 'blocked', note: 'This commit has no JavaScript or TypeScript files.' });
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
        const all = await forecast(await github.commitContents!('usr_anyone00', ref, sha, PREVIEW_FILES));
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

  it('is not known without word of the lab or of GitHub, but a certain obstacle still counts', async () => {
    expect(await answers(commit({ 'server.js': '' }), null)).toEqual({ [SESSION]: 'yes', [INPUT]: 'no', [COOKIES]: 'yes', [MODEL]: 'unknown' });
    expect(await answers(null, lab('unavailable'))).toEqual({ [SESSION]: 'unknown', [INPUT]: 'unknown', [COOKIES]: 'unknown', [MODEL]: 'no' });
  });
});
