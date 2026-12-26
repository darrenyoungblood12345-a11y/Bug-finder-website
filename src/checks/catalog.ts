/**
 * Operator-approved checks. A new review can only request checks listed in CHECK_CATALOG, and
 * the lab keeps its own allowlist as well. Adding a check is a code change, not a user action.
 * Runs outlive the version they asked for: KNOWN_CHECKS also holds every earlier version, so
 * that stored runs, and jobs still in the lab during an upgrade, can be read.
 */
import type { CheckRef } from '../lab/contract.ts';
import type { CatalogEntry } from '../core/ports.ts';

export const CHECK_SESSION_COOKIE_HTTPONLY: CheckRef = { id: 'session-cookie-httponly', version: '1' };
export const CHECK_COOKIE_FLAGS_SOURCE: CheckRef = { id: 'cookie-flags-source', version: '1' };
export const CHECK_COMMITTED_SECRETS: CheckRef = { id: 'committed-secrets', version: '1' };
export const CHECK_MODEL_SOURCE_REVIEW: CheckRef = { id: 'model-source-review', version: '1' };
export const CHECK_INPUT_NOT_LOGGED: CheckRef = { id: 'input-not-logged', version: '4' };

/** Whether the result is of a version that could pass without the app having processed the input. Every such version is retired. */
export function isLegacyInputResult(result: { checkId: string; checkVersion: string }): boolean {
  return result.checkId === CHECK_INPUT_NOT_LOGGED.id && ['1', '2', '3'].includes(result.checkVersion);
}

/** A stored pass is retained for history, but these versions could pass without exercising input. */
export function isUnreliableLegacyInputPass(result: { checkId: string; checkVersion: string; outcome: string }): boolean {
  return isLegacyInputResult(result) && result.outcome === 'pass';
}

/** Versions 1 and 2 share one weakness; version 3 has another, and its sign-in was confirmed. */
export function legacyInputPassWarning(checkVersion: string): string {
  return checkVersion === '3'
    ? 'This is an unreliable historical pass: this check version could count an entry that the app had rejected, for example with the form shown again, so a pass is not evidence that the app processed the generated input, nor that it keeps input it processes out of the captured output.'
    : 'This is an unreliable historical pass: this check version could proceed after an unprocessed sign-in redirect, so a pass is not evidence that generated input was submitted or absent from captured output.';
}

/** The scenario the session-cookie check runs. Shown in reports as the location of the observation. */
export const SCENARIO_SYNTHETIC_SIGN_IN = 'synthetic-sign-in@1';

/** The scenario the input-logging check runs: the routes the repository declares in bugfinder.json. */
export const SCENARIO_DECLARED_INPUT = 'declared-input@1';

/** The only application stack version 1 of the lab will start. */
export const SUPPORTED_STACK = 'node-server-js@1';

export const CHECK_CATALOG: readonly CatalogEntry[] = [
  {
    ref: CHECK_SESSION_COOKIE_HTTPONLY,
    title: 'Session cookie is HttpOnly',
    kind: 'assertion',
    description:
      'Starts the app from the selected commit in a throwaway lab, signs in with a synthetic account, and checks that every cookie set by the sign-in response carries the HttpOnly attribute. The cookie value is never stored.',
    notTested:
      'Only the sign-in response is examined. Other cookies, the Secure and SameSite attributes, and how the session is used afterwards are not covered. A pass does not mean the app is secure.',
    supportedStacks: 'Node apps with a server.js at the repository root. Dependencies must come from the npm registry and be locked in package-lock.json.',
    needsModel: false,
  },
  {
    ref: CHECK_INPUT_NOT_LOGGED,
    title: 'Generated input not in captured output',
    kind: 'assertion',
    description:
      'Local models play four kinds of users (new, power user, messy paste, other language) and write text for every form field the repository declares in bugfinder.json. The lab starts the app, signs in with a synthetic account, submits that text with a unique marker in each entry, and then reads everything the app printed. A marker or the sign-in password found in that output fails the check; the text of an entry found without its marker leaves it without a verdict. So does an entry that the app did not answer the way bugfinder.json declares for one it takes.',
    notTested:
      'Only the routes and fields listed in bugfinder.json are submitted, once per kind of user. Fields it gives a fixed value are sent along and not looked for. Whether the app took an entry is told by the answer the repository declares for that: an app that answers a rejected entry in the same way cannot be told apart. Log files the app writes to disk, logs sent to other services, and what the app stores are not examined. A pass means that neither the markers nor the text of these generated entries were found in the captured output of this commit. A short text, or one of symbols, is searched for as it is, so an app that prints the same by itself gets no verdict. It is evidence about these entries, not proof about all user input: content the app logs shortened or changed, or keeps in memory to print once enough has come together, can be missed.',
    supportedStacks: 'Node apps with a server.js and a bugfinder.json at the repository root. Dependencies must come from the npm registry and be locked in package-lock.json.',
    needsModel: true,
  },
  {
    ref: CHECK_COOKIE_FLAGS_SOURCE,
    title: 'Cookie settings in source',
    kind: 'source_review',
    description:
      'Reads JavaScript and TypeScript files at the selected commit and flags places where a cookie is set without HttpOnly. Rule based and repeatable. It reads the code and does not run it.',
    notTested:
      'A flag is a suspicion from reading source, not an observed failure. Cookies built in unusual ways, or set by a framework default, can be missed.',
    supportedStacks: 'JavaScript and TypeScript source files.',
    needsModel: false,
  },
  {
    ref: CHECK_COMMITTED_SECRETS,
    title: 'Committed secrets',
    kind: 'source_review',
    description:
      'Reads every text file at the selected commit, in any language, and flags passwords, keys and tokens that are written into it: keys in the format of a known service, private keys, and values given to names such as DB_PASSWORD or jwtSecret. Rule based and repeatable. The value itself is never stored, shown or tried.',
    notTested:
      'Only the files of this commit are read, not the history of the repository: a secret that was taken out earlier is still in it, and works until it is revoked. Lock files, binary files and files over 256 KB are not read. A secret in an unknown format under an ordinary name, or one that looks like a placeholder, can be missed. In tests, examples and documents only keys in a known format are flagged. A flag is a suspicion: whether the value works is not known.',
    supportedStacks: 'Text files in any language.',
    needsModel: false,
  },
  {
    ref: CHECK_MODEL_SOURCE_REVIEW,
    title: 'Model source review',
    kind: 'source_review',
    description:
      'Sends the source at the selected commit to the local model and asks for security concerns, each tied to a file and line that is checked against the real file. Runs on local hardware only.',
    notTested:
      'Everything it reports is a suspicion to confirm, and it can miss real problems. "Nothing flagged" is not a clean bill of health. It cannot declare a pass. A finding stays open while its line is still in the source, unless the model is asked about it and points to the code that takes care of it.',
    supportedStacks: 'Any text source that fits in the model context.',
    needsModel: true,
  },
];

/**
 * Versions that were in the catalog once and can no longer be selected. When a check gets a new
 * version, add the replaced one here with the kind and wording it had; never remove an entry.
 */
const RETIRED_CHECKS: readonly CatalogEntry[] = [
  {
    ref: { id: CHECK_INPUT_NOT_LOGGED.id, version: '3' },
    title: 'Generated input not in captured output',
    kind: 'assertion',
    description:
      'Local models play four kinds of users (new, power user, messy paste, other language) and write text for every form field the repository declares in bugfinder.json. The lab starts the app, signs in with a synthetic account, submits that text with a unique marker in each entry, and then reads everything the app printed. A marker or the sign-in password found in that output fails the check; the text of an entry found without its marker leaves it without a verdict.',
    notTested:
      'Only the routes and fields listed in bugfinder.json are submitted, once per kind of user. Log files the app writes to disk, logs sent to other services, and what the app stores are not examined. A pass means that neither the markers nor the text of these generated entries were found in the captured output of this commit. A short text, or one of symbols, is searched for as it is, so an app that prints the same by itself gets no verdict. It is evidence about these entries, not proof about all user input: content the app logs shortened or changed, or keeps in memory to print once enough has come together, can be missed. Version 3 counted every success or redirect status, other than a redirect to the sign-in, as an entry the app took. An app that rejects an entry can answer like that too, so its passes and satisfied fields are not reliable evidence that input the app processes stays out of the output. What it says of the sign-in password does not depend on that.',
    supportedStacks: 'Node apps with a server.js at the repository root, no install step, and a bugfinder.json at the root.',
    needsModel: true,
  },
  {
    ref: { id: CHECK_INPUT_NOT_LOGGED.id, version: '2' },
    title: 'Generated input not in captured output',
    kind: 'assertion',
    description:
      'Local models play four kinds of users (new, power user, messy paste, other language) and write text for every form field the repository declares in bugfinder.json. The lab starts the app, signs in with a synthetic account, submits that text with a unique marker in each entry, and then reads everything the app printed. A marker or the sign-in password found in that output fails the check; the text of an entry found without its marker leaves it without a verdict.',
    notTested:
      'Only the routes and fields listed in bugfinder.json were intended to be submitted, once per kind of user. Log files the app writes to disk, logs sent to other services, and what the app stores are not examined. Texts that are too short to search for, or mostly symbols, are not looked for, only their markers. Content the app logs shortened or changed can be missed. Version 2 could proceed after an unprocessed sign-in redirect, so its passes and satisfied observations are not reliable evidence of absence.',
    supportedStacks: 'Node apps with a server.js at the repository root, no install step, and a bugfinder.json at the root.',
    needsModel: true,
  },
  {
    // Its evidence proves less than version 2's; the ledger decides what it may still show.
    ref: { id: CHECK_INPUT_NOT_LOGGED.id, version: '1' },
    // The title of version 2: both versions submit generated entries, and neither proves anything about all user input.
    title: 'Generated input not in captured output',
    kind: 'assertion',
    description:
      'Local models play four kinds of users (new, power user, messy paste, other language) and write text for every form field the repository declares in bugfinder.json. The lab starts the app, signs in with a synthetic account, submits that text with a unique marker in each entry, and then reads everything the app printed. A marker or the sign-in password found in that output fails the check.',
    notTested:
      'Only the routes and fields listed in bugfinder.json were intended to be submitted, once per kind of user. Log files the app writes to disk, logs sent to other services, and what the app stores are not examined. Version 1 could proceed after an unprocessed sign-in redirect, so its passes and satisfied observations are not reliable evidence that generated input was submitted or absent from captured output. This version did not look for the text of an entry without its marker, and is not proof about all user input.',
    supportedStacks: 'Node apps with a server.js at the repository root, no install step, and a bugfinder.json at the root.',
    needsModel: true,
  },
];

/** Every check version a stored run may have asked for. Not a list to choose from: that is CHECK_CATALOG. */
export const KNOWN_CHECKS: readonly CatalogEntry[] = [...CHECK_CATALOG, ...RETIRED_CHECKS];

function findIn(entries: readonly CatalogEntry[], ref: CheckRef): CatalogEntry | null {
  return entries.find((entry) => entry.ref.id === ref.id && entry.ref.version === ref.version) ?? null;
}

/** The entry of exactly this check version, whether or not it can still be selected. For reading runs. */
export function findCatalogEntry(ref: CheckRef): CatalogEntry | null {
  return findIn(KNOWN_CHECKS, ref);
}

/** The entry of a check version that a new review may ask for. */
export function findSelectableCheck(ref: CheckRef): CatalogEntry | null {
  return findIn(CHECK_CATALOG, ref);
}

export function catalogTitle(checkId: string): string {
  return CHECK_CATALOG.find((entry) => entry.ref.id === checkId)?.title ?? checkId;
}
