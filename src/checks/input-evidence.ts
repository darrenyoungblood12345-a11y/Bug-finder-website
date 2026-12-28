import type { JsonValue } from '../lab/contract.ts';
import type { CheckResultWithObservations, EvidenceRecord, ObservationWithEvidence } from '../core/types.ts';
import { CHECK_INPUT_NOT_LOGGED } from './catalog.ts';

/**
 * What a stored result of the input-logging check shows, and the words for it. The lab submits
 * test entries, each a text between two markers, and looks for both in what the app prints. How
 * much of a text it looked for differs by entry and by lab version, so every sentence that says
 * an entry was not found goes by the notes stored with it, one per entry.
 */

/** The item of the check that is about the test sign-in: its password is always looked for whole. */
export const PASSWORD_ITEM = 'sign-in-password';

/**
 * How much of an entry's text was looked for, besides its markers:
 *  - `whole`: all of it;
 *  - `most`: all but runs of symbols in it;
 *  - `start`: its first OLDER_PIECE characters;
 *  - `none`: nothing of what the model wrote, because it was too short or mostly symbols. An
 *    earlier lab then added words of its own to the text, and what it looked for had those in it;
 *  - `unknown`: that is not on record.
 */
export type TextSearched = 'whole' | 'most' | 'start' | 'none' | 'unknown';

/** Lab versions that did not record how many characters they looked for took this many from the start of a longer text. */
const OLDER_PIECE = 24;
/** The part of a text that textSearched goes by: enough to tell whether there is more after that start. */
export const ENTRY_START = OLDER_PIECE + 1;

/** At least half of it letters or digits: those lab versions looked for no other start. */
function distinctive(text: string): boolean {
  return (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= OLDER_PIECE / 2;
}

/**
 * How much of an entry's text was looked for, by the data of its note and the version of the check
 * that stored it. The newest labs count the characters. Those before them only said whether they
 * looked for any, or not even that: under version 2 they looked for the start of a long text, but
 * under version 1 the first of them looked for the markers alone, and nothing on record tells which
 * of the two it was. Of a short text none of them looked for anything.
 */
export function textSearched(data: Record<string, JsonValue>, checkVersion: string): TextSearched {
  const { text, text_searched: searched, text_searched_chars: chars, text_chars: of, text_added_by_lab: added } = data;
  if (searched === false || typeof added === 'string') return 'none';
  if (searched === true && typeof chars === 'number' && typeof of === 'number') return chars >= of ? 'whole' : chars > 0 ? 'most' : 'none';
  const typed = typeof text === 'string' ? Array.from(text) : [];
  const longStart = typed.length >= OLDER_PIECE && distinctive(typed.slice(0, OLDER_PIECE).join(''));
  if (searched !== true) return !longStart ? 'none' : checkVersion === '2' ? 'start' : 'unknown';
  return longStart && typed.length > OLDER_PIECE ? 'start' : 'whole';
}

/** What is said of an entry of which nothing was found. */
export function entryNotFoundWords(data: Record<string, JsonValue>, checkVersion: string): string {
  switch (textSearched(data, checkVersion)) {
    case 'whole':
      return 'Marker and text not found in the captured output';
    case 'most':
      return 'Marker and text not found in the captured output (runs of symbols in the text were not looked for)';
    case 'start':
      return `Marker and the first ${OLDER_PIECE} characters of the text not found in the captured output (the rest was not looked for)`;
    case 'none':
      return typeof data.text_added_by_lab === 'string'
        ? 'Marker not found in the captured output (what the model wrote was not looked for by itself)'
        : 'Marker not found in the captured output (the text was not looked for)';
    case 'unknown':
      return 'Marker not found in the captured output (whether the text was looked for is not on record)';
  }
}

interface Counts extends Record<TextSearched, number> {
  total: number;
}

function countEntries(entries: ReadonlyArray<Record<string, JsonValue>>, checkVersion: string): Counts {
  const counts: Counts = { total: entries.length, whole: 0, most: 0, start: 0, none: 0, unknown: 0 };
  for (const data of entries) counts[textSearched(data, checkVersion)] += 1;
  return counts;
}

/** The data of the notes among some evidence: one for each test entry of the item. */
export function entriesOf(evidence: ReadonlyArray<Pick<EvidenceRecord, 'type' | 'data'>>): Array<Record<string, JsonValue>> {
  return evidence.filter((e) => e.type === 'note').map((e) => e.data);
}

/**
 * Raise this with every change to whyVersionUnproven that makes a result count less. A database that
 * is upgraded has fixes in its history that were recorded under the earlier rule, and the audit in
 * src/db/input-resolution-audit.ts looks through a history once for each number. Without a new one
 * it would leave them: 3 is for the form fields of version 3 of the check, which 2 still accepted.
 */
export const INPUT_EVIDENCE_RULE = 3;

/**
 * Why nothing that a version of the check calls satisfied for this item is evidence, as a clause;
 * null when it can be. Version 1 could call an item satisfied without having read all of the output,
 * and versions 1 and 2 after a sign-in that the app had not completed, so without the entries having
 * reached the form. Version 3 confirmed the sign-in, so what it says of its password stands, but
 * counted an entry that the app had rejected, for example with the form shown again, as a taken one.
 */
export function whyVersionUnproven(checkVersion: string, key: string): string | null {
  if (checkVersion === '1') return 'version 1 of this check could report that without having read all of the output';
  if (checkVersion === '2') return 'version 2 of this check could report that after a sign-in that the app had not completed';
  if (checkVersion === '3' && key !== PASSWORD_ITEM) return 'version 3 of this check could report that for test entries that the app had rejected';
  return null;
}

/**
 * Why a satisfied item of the check is no evidence that its problem is gone, as a clause; null when
 * it is evidence. Besides what holds for a whole version, a result can call an item satisfied for
 * entries of which only the markers were looked for; an app can log a text without its marker, so
 * such an entry was not evaluated, and the other entries of the field do not answer for it.
 */
export function whyInputUnproven(checkVersion: string, key: string, entries: ReadonlyArray<Record<string, JsonValue>>): string | null {
  const unproven = whyVersionUnproven(checkVersion, key);
  if (unproven !== null) return unproven;
  if (key === PASSWORD_ITEM) return null;
  if (entries.length === 0) return 'its result does not say what was looked for';
  const { none, unknown, total } = countEntries(entries, checkVersion);
  if (unknown > 0) return 'its result does not say what was looked for of the text of its test entries';
  if (none === 0) return null;
  const texts = none === total ? 'the text of the test entries' : `the text of ${none} of the ${total} test entries`;
  return entries.some((data) => typeof data.text_added_by_lab === 'string')
    ? `${texts} was only looked for together with words that the lab had added to it, and an app can log a text without them`
    : `${texts} was not looked for, only ${none === 1 ? 'its' : 'their'} markers, and an app can log a text without them`;
}

/**
 * What a satisfied item rests on, for every sentence that calls it a fix: the check looks for what
 * the lab itself submitted, so it never speaks for all user input. `evidence` is what is stored
 * with the item's satisfied observation.
 */
export function inputEvidence(key: string, checkVersion: string, commit: string, evidence: ReadonlyArray<Pick<EvidenceRecord, 'type' | 'data'>>): string {
  const password = key === PASSWORD_ITEM;
  const limit = `This is evidence about ${password ? 'the test sign-in' : 'the test entries'}, not proof about all user input.`;
  // Version 1 did not make sure that it had read all of the output, nor record what it looked for besides the markers.
  if (checkVersion === '1') return `version 1 of this check did not find ${password ? 'the synthetic sign-in password' : 'the markers of the test entries for this field'} in the output it read on commit ${commit}, and it could miss output that was cut off. ${limit}`;
  const output = `in the complete captured output on commit ${commit}`;
  const caveat = `${limit} Content that the app logs shortened or changed is not detected by this check.`;
  const { total, whole, most, start, none, unknown } = countEntries(entriesOf(evidence), checkVersion);
  if (password || (total > 0 && whole === total)) return `${password ? 'the synthetic sign-in password' : 'the test entry for this field'} was not found ${output}. ${caveat}`;
  const markers = `the markers of the test entries for this field were not found ${output}`;
  if (total === 0) return `${markers}; what was looked for of their text is not on record. ${caveat}`;
  const parts = [
    whole > 0 ? `, and neither was the text of ${whole} of the ${total} entries` : '',
    start === total
      ? `, and neither were the first ${OLDER_PIECE} characters of their texts; the rest of each text was not looked for`
      : start > 0 ? `; of the text of ${start} of the ${total} entries only the first ${OLDER_PIECE} characters were looked for, and not found` : '',
    most > 0 ? `; ${most === total ? 'neither was their text' : `neither was the text of ${most} of the ${total} entries`}, of which runs of symbols were not looked for` : '',
    none > 0 ? `; the text of ${none === total ? 'the entries' : `the other ${none}`} was not looked for (too short, or mostly symbols)` : '',
    unknown > 0 ? `; what was looked for of the text of ${unknown === total ? 'the entries' : `the other ${unknown}`} is not on record` : '',
  ];
  return `${markers}${parts.join('')}. ${caveat}`;
}

/** Said after an entry was not found, so that this is not read as more than it is. */
const ABSENCE_NOTE =
  'This is evidence about these test entries, not proof about all user input: content the app logs shortened, changed or outside this output is not detected.';
const REWORDED_NOTE = 'This sentence was written from the stored evidence: the one of the lab version that ran the check said more than it shows.';

/** `total` entries were submitted; `counts` are of those that have a note, which older versions kept for four at most. */
function notFoundSentence(total: number, counts: Counts, nor: string, where: string): string {
  const { whole, start, none } = { whole: counts.whole + counts.most, start: counts.start, none: counts.none };
  const unknown = counts.unknown + Math.max(0, total - counts.total);
  const things = ['their markers'];
  if (whole > 0) things.push(whole === total ? 'their text' : `the text of ${whole} of them`);
  if (start > 0) things.push(start === total ? `the first ${OLDER_PIECE} characters of their texts` : `the first ${OLDER_PIECE} characters of the text of ${start} of them`);
  const found = things.length === 1 && !nor ? `Their markers were not found in ${where}` : `Neither ${things.join(' nor ')}${nor ? `, nor ${nor},` : ''} were found in ${where}`;
  const rest = [
    start > 0 ? `the rest of ${start === 1 ? 'that text' : start === total ? 'each text' : 'those texts'} was not looked for` : '',
    none > 0 ? `the text of ${none === total ? 'the entries' : `the other ${none}`} was not looked for (too short, or mostly symbols)` : '',
    unknown > 0 ? `what was looked for of the text of ${unknown === total ? 'the entries' : `the other ${unknown}`} is not on record` : '',
  ].filter(Boolean);
  return `${[found, ...rest].join('; ')}.`;
}

/** The sentences of lab versions that said more of a pass, or of a satisfied item, than their evidence shows. */
const OLDER = {
  title: /^(?:(Input "[\s\S]*"|Sign-in password) kept out of the logs|(Input "[\s\S]*"): test (?:entries|markers) not found in the app output)$/,
  password: /^(The synthetic password sent to POST \S+) did not appear in the (\d+) characters the app printed\.$/,
  observed: /^(?:None of the (\d+) test entries submitted in this field appeared in the (\d+) characters|(\d+) generated test entries were submitted in this field\. Neither their markers nor (?:their text|the text of \d+ of them) were found in the (\d+) characters)/,
  summary: /^(?:None of the (\d+) entries written by (.+?) for (\d+ declared fields?)|The lab submitted (\d+) test entries written by (.+?) for (\d+ declared fields?)\. Neither their markers nor (?:their text|the text of \d+ of them))(, nor the sign-in password,)?/,
};

/** Whether the lab that stored the entries counted what it looked for of the models' own text: its own words go by that then. */
function countsStored(entries: ReadonlyArray<Record<string, JsonValue>>): boolean {
  return entries.length > 0 && entries.every((data) => typeof data.text_searched_chars === 'number' && typeof data.text_added_by_lab !== 'string');
}

/**
 * A stored result with its words brought down to what its evidence shows. Lab versions before the
 * present one called an input "kept out of the logs", or said that no text was found when they had
 * looked for the start of it only. Everything that shows a result (pages, exports, the API, the
 * assistant) gets it through here; what is stored stays as it was. Words that already say what
 * the evidence shows come out as they went in, and so does every other check.
 */
export function wordedByEvidence(result: CheckResultWithObservations): CheckResultWithObservations {
  if (result.checkId !== CHECK_INPUT_NOT_LOGGED.id) return result;
  const read = result.checkVersion === '1' ? 'output that was read, which could be cut off' : 'captured output';
  const observations = result.observations.map((o) => (o.status === 'satisfied' ? observationByEvidence(o, result.checkVersion, read) : o));
  const satisfied = observations.filter((o) => o.status === 'satisfied' && o.key !== PASSWORD_ITEM);
  const entries = satisfied.flatMap((o) => entriesOf(o.evidence));
  const said = result.outcome === 'pass' ? OLDER.summary.exec(result.summary) : null;
  if (!said || countsStored(entries)) return { ...result, observations };
  const total = Number(said[1] ?? said[4]);
  const where = result.checkVersion === '1' ? `the ${read}` : 'the captured app output';
  const summary =
    `The lab submitted ${total} test entries written by ${said[2] ?? said[5]} for ${said[3] ?? said[6]}. ` +
    `${notFoundSentence(total, countEntries(entries, result.checkVersion), said[7] ? 'the sign-in password' : '', where)} ${ABSENCE_NOTE}`;
  return { ...result, observations, summary: summary === result.summary ? summary : `${summary} ${REWORDED_NOTE}` };
}

function observationByEvidence(o: ObservationWithEvidence, checkVersion: string, read: string): ObservationWithEvidence {
  const entries = entriesOf(o.evidence);
  const [, keptOut, notFound] = OLDER.title.exec(o.title) ?? [];
  if (o.key === PASSWORD_ITEM) {
    return {
      ...o,
      title: keptOut === undefined ? o.title : `${keptOut} not found in the app output`,
      observed: o.observed.replace(OLDER.password, (_all, sent: string, chars: string) => `${sent} was not found in the ${chars} characters of ${read}.`),
    };
  }
  if (countsStored(entries)) return o;
  const counts = countEntries(entries, checkVersion);
  const name = keptOut ?? notFound;
  const missing = counts.none + counts.unknown > 0 || counts.total === 0 ? 'test markers' : counts.start > 0 ? 'test markers and the start of the texts' : 'test entries';
  const title = name === undefined ? o.title : `${name}: ${missing} not found in the app output`;
  const said = OLDER.observed.exec(o.observed);
  if (!said) return { ...o, title };
  const total = Number(said[1] ?? said[3]);
  const observed = `${total} generated test entries were submitted in this field. ${notFoundSentence(total, counts, '', `the ${said[2] ?? said[4]} characters of ${read}`)} ${ABSENCE_NOTE}`;
  return { ...o, title, observed };
}
