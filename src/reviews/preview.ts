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

/** The files at the root whose content the rules look at. */
export const PREVIEW_FILES: readonly string[] = ['package.json', INPUT_MANIFEST_FILE];

type CommitRule = (contents: CommitContents) => Promise<CommitForecast>;

const READY: CommitForecast = { state: 'ready', note: null };

/** Thrown when a rule asks for a file that a review may not get to see. */
class MayBeLeftOut extends Error {}

function rootFilesOf(contents: CommitContents): RootFiles {
  return {
    async stat(name) {
      const file = contents.root.get(name);
      if (file?.mayBeLeftOut) throw new MayBeLeftOut(`.gitattributes may keep ${name} out of what a review reads.`);
      return file ?? null;
    },
    async read(name) {
      const text = contents.root.get(name)?.text;
      if (typeof text !== 'string') throw new Error(`${name} was not read`);
      return text;
    },
  };
}

const appStarts: CommitRule = async (contents) => {
  const stack = await detectStack(rootFilesOf(contents));
  return stack.supported ? READY : { state: 'blocked', note: stack.detail };
};

const inputsDeclared: CommitRule = async (contents) => {
  const app = await appStarts(contents);
  if (app.state !== 'ready') return app;
  const reading = await readInputManifest(rootFilesOf(contents));
  if (!reading.ok) return { state: 'blocked', note: reading.detail };
  const open = reading.manifest.inputs.filter((input) => !input.accepted).map((input) => input.path);
  if (open.length === 0) return READY;
  return { state: 'ready', note: `${INPUT_MANIFEST_FILE} does not say what the app answers when it takes an entry ("accepted") for ${[...new Set(open)].join(', ')}. The check can still find input in the output there, but it cannot pass.` };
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
      if (err instanceof MayBeLeftOut) return { state: 'unknown', note: err.message };
      throw err;
    }
  };
  return new Map(await Promise.all(checks.map(async ({ ref }) => [ref.id, await forecast(ref.id)] as const)));
}

/** Puts together what the commit and the lab's models mean for each check. Null for either: it is not known. */
export function forecastChecks(checks: readonly CatalogEntry[], commit: CommitForecasts | null, models: LabModelsV1 | null): CheckForecast[] {
  const states = new Map(models?.checks.map(({ check, state }) => [checkRefKey(check), state]));
  return checks.map(({ ref, needsModel }) => {
    const model: ModelForecast = needsModel ? (states.get(checkRefKey(ref)) ?? 'unknown') : 'not_needed';
    return { check: ref, commit: commit?.get(ref.id) ?? { state: 'unknown', note: null }, model };
  });
}

/** Whether a check can give a verdict, as far as that can be told beforehand. */
export function canRun({ commit, model }: CheckForecast): 'yes' | 'no' | 'unknown' {
  if (commit.state === 'blocked' || model === 'unavailable' || model === 'not_configured') return 'no';
  return commit.state === 'unknown' || model === 'unknown' ? 'unknown' : 'yes';
}
