/**
 * What is known before a review starts: which checks can run on a commit, and whether the models
 * they need are there. The rules about the commit are the lab's own (src/lab/checks), read here from
 * GitHub instead of from a snapshot, so that the page and the report cannot disagree. A forecast is
 * advice: it decides nothing about a review, and the lab judges the snapshot for itself.
 */
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../checks/catalog.ts';
import type { CatalogEntry, CheckForecast, CommitContents, CommitForecast, ModelForecast } from '../core/ports.ts';
import { isSourceCodePath } from '../lab/checks/cookie-flags-source.ts';
import { INPUT_MANIFEST_FILE, readInputManifest } from '../lab/checks/input-manifest.ts';
import type { RootFiles } from '../lab/checks/root-files.ts';
import { detectStack } from '../lab/checks/stack.ts';
import { checkRefKey } from '../lab/contract.ts';
import type { LabModelsV1 } from '../lab/contract.ts';
import { DependencyError, LOCK_FILES, installsNothing, readInstallPlan } from '../lab/dependencies.ts';

/** The files at the root whose content the rules look at. */
export const PREVIEW_FILES: readonly string[] = ['package.json', INPUT_MANIFEST_FILE, ...LOCK_FILES];

/** What the rules only look for at the root. */
export const PREVIEW_NAMES: readonly string[] = ['server.js'];

type CommitRule = (contents: CommitContents) => Promise<CommitForecast>;

const READY: CommitForecast = { state: 'ready', note: null };

/** Thrown when a rule asks for a file about which nothing certain can be said beforehand. */
class NotKnown extends Error {}

function rootFilesOf(contents: CommitContents): RootFiles {
  return {
    async stat(name) {
      if (!PREVIEW_FILES.includes(name) && !PREVIEW_NAMES.includes(name)) throw new Error(`${name} is not among the files that are looked for`);
      const file = contents.root.get(name);
      if (file?.mayBeLeftOut) throw new NotKnown(`.gitattributes may keep ${name} out of what a review reads.`);
      return file ?? null;
    },
    async read(name) {
      if (!PREVIEW_FILES.includes(name)) throw new Error(`${name} is not among the files that are read`);
      const text = contents.root.get(name)?.text;
      if (text === undefined) throw new NotKnown(`${name} is too large to look at before a review.`);
      return text;
    },
  };
}

const appStarts: CommitRule = async (contents) => {
  const files = rootFilesOf(contents);
  const stack = await detectStack(files);
  if (!stack.supported) return { state: 'blocked', note: stack.detail };
  if (stack.dependencies === 0) return READY;
  const { dependencies } = stack;
  try {
    await readInstallPlan(files);
    return { ...READY, dependencies };
  } catch (err) {
    if (err instanceof NotKnown) return { state: 'unknown', note: err.message, dependencies };
    if (err instanceof DependencyError) return { state: 'blocked', note: err.message, dependencies };
    throw err;
  }
};

/** In the order in which the check looks: the kind of app, bugfinder.json, the dependencies. */
const inputsDeclared: CommitRule = async (contents) => {
  const files = rootFilesOf(contents);
  const stack = await detectStack(files);
  if (!stack.supported) return { state: 'blocked', note: stack.detail };
  const reading = await readInputManifest(files);
  if (!reading.ok) return { state: 'blocked', note: reading.detail };
  const app = await appStarts(contents);
  if (app.state !== 'ready') return app;
  const open = reading.manifest.inputs.filter((input) => !input.accepted).map((input) => input.path);
  if (open.length === 0) return app;
  return { ...app, note: `${INPUT_MANIFEST_FILE} does not say what the app answers when it takes an entry ("accepted") for ${[...new Set(open)].join(', ')}. The check can still find input in the output there, but it cannot pass.` };
};

/** Directories the lab never reads, wherever they are. */
const SKIPPED = /(?:^|\/)(?:\.git|node_modules)\//;

const hasCookieSource: CommitRule = async ({ files, complete }) => {
  if (files.some((file) => isSourceCodePath(file) && !SKIPPED.test(file))) return READY;
  return complete ? { state: 'blocked', note: 'This commit has no JavaScript or TypeScript files.' } : { state: 'unknown', note: 'The repository is too large for GitHub to list all of its files.' };
};

/** What a check needs of the commit. A check that is not here reads any source, so every commit has what it needs. */
const COMMIT_RULES: ReadonlyMap<string, CommitRule> = new Map([
  [CHECK_SESSION_COOKIE_HTTPONLY.id, appStarts],
  [CHECK_INPUT_NOT_LOGGED.id, inputsDeclared],
  [CHECK_COOKIE_FLAGS_SOURCE.id, hasCookieSource],
]);

/** What the commit means for each check, by check id. */
export type CommitForecasts = ReadonlyMap<string, CommitForecast>;

export async function forecastCommit(checks: readonly CatalogEntry[], contents: CommitContents): Promise<CommitForecasts> {
  const forecast = async (id: string): Promise<CommitForecast> => {
    try {
      return (await COMMIT_RULES.get(id)?.(contents)) ?? READY;
    } catch (err) {
      if (err instanceof NotKnown) return { state: 'unknown', note: err.message };
      throw err;
    }
  };
  return new Map(await Promise.all(checks.map(async ({ ref }) => [ref.id, await forecast(ref.id)] as const)));
}

/** Whether the lab installs packages counts for an app that needs some, and comes before what its lock file says. */
function withLab(commit: CommitForecast, installs: boolean | undefined): CommitForecast {
  const { dependencies } = commit;
  if (dependencies === undefined || installs === true) return commit;
  if (installs === false) return { ...commit, state: 'blocked', note: installsNothing(dependencies) };
  if (commit.state !== 'ready') return commit;
  return { ...commit, state: 'unknown', note: 'The app has dependencies, and the lab did not say whether it installs packages.' };
}

/** Puts together what the commit and what the lab has mean for each check. Null for either: it is not known. */
export function forecastChecks(checks: readonly CatalogEntry[], commit: CommitForecasts | null, lab: LabModelsV1 | null): CheckForecast[] {
  const states = new Map(lab?.checks.map(({ check, state }) => [checkRefKey(check), state]));
  return checks.map(({ ref, needsModel }) => {
    const model: ModelForecast = needsModel ? (states.get(checkRefKey(ref)) ?? 'unknown') : 'not_needed';
    return { check: ref, commit: withLab(commit?.get(ref.id) ?? { state: 'unknown', note: null }, lab?.installs_packages), model };
  });
}

/** Whether a check can give a verdict, as far as that can be told beforehand. */
export function canRun({ commit, model }: CheckForecast): 'yes' | 'no' | 'unknown' {
  if (commit.state === 'blocked' || model === 'unavailable' || model === 'not_configured') return 'no';
  return commit.state === 'unknown' || model === 'unknown' ? 'unknown' : 'yes';
}
