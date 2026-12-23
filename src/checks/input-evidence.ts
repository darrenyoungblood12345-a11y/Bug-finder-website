import type { JsonValue } from '../lab/contract.ts';
import type { EvidenceRecord } from '../core/types.ts';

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
 *  - `none`: nothing, because it was too short or mostly symbols.
 */
export type TextSearched = 'whole' | 'most' | 'start' | 'none';

/** Lab versions that did not record how many characters they looked for took this many from the start of a longer text. */
const OLDER_PIECE = 24;
/** The part of a text that textSearched goes by: enough to tell whether there is more after that start. */
export const ENTRY_START = OLDER_PIECE + 1;

/** At least half of it letters or digits: those lab versions looked for no other start. */
function distinctive(text: string): boolean {
  return (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= OLDER_PIECE / 2;
}

/**
 * How much of an entry's text was looked for, by the data of its note. The newest lab versions
 * count the characters. Those before them only said whether they looked for any, and the oldest
 * did not say that either: they looked for the start of a long text and for nothing of a short one.
 */
export function textSearched(data: Record<string, JsonValue>): TextSearched {
  const { text, text_searched: searched, text_searched_chars: chars, text_chars: of } = data;
  if (searched === false) return 'none';
  if (searched === true && typeof chars === 'number' && typeof of === 'number') return chars >= of ? 'whole' : chars > 0 ? 'most' : 'none';
  const typed = typeof text === 'string' ? Array.from(text) : [];
  const longStart = typed.length >= OLDER_PIECE && distinctive(typed.slice(0, OLDER_PIECE).join(''));
  if (searched !== true) return longStart ? 'start' : 'none';
  return longStart && typed.length > OLDER_PIECE ? 'start' : 'whole';
}

interface Counts extends Record<TextSearched, number> {
  total: number;
}

function countEntries(entries: ReadonlyArray<Record<string, JsonValue>>): Counts {
  const counts: Counts = { total: entries.length, whole: 0, most: 0, start: 0, none: 0 };
  for (const data of entries) counts[textSearched(data)] += 1;
  return counts;
}

/** The data of the notes among some evidence: one for each test entry of the item. */
export function entriesOf(evidence: ReadonlyArray<Pick<EvidenceRecord, 'type' | 'data'>>): Array<Record<string, JsonValue>> {
  return evidence.filter((e) => e.type === 'note').map((e) => e.data);
}

/**
 * Why a satisfied item of the check is no evidence that its problem is gone, as a clause; null when
 * it is evidence. Version 1 could call an item satisfied without having read all of the output,
 * and without making sure that the app had taken the entry at all. Later versions could do so for
 * entries of which only the markers were looked for; an app can log a text without its marker, so
 * such an entry was not evaluated, and the other entries of the field do not answer for it.
 */
export function whyInputUnproven(checkVersion: string, key: string, entries: ReadonlyArray<Record<string, JsonValue>>): string | null {
  if (checkVersion === '1') return 'version 1 of this check could report that without having read all of the output';
  if (key === PASSWORD_ITEM) return null;
  if (entries.length === 0) return 'its result does not say what was looked for';
  const { none, total } = countEntries(entries);
  if (none === 0) return null;
  return `${none === total ? 'the text of the test entries' : `the text of ${none} of the ${total} test entries`} was not looked for, only ${none === 1 ? 'its' : 'their'} markers, and an app can log a text without them`;
}

/**
 * What a satisfied item rests on, for every sentence that calls it a fix: the check looks for what
 * the lab itself submitted, so it never speaks for all user input. `evidence` is what is stored
 * with the item's satisfied observation.
 */
export function inputEvidence(key: string, checkVersion: string, commit: string, evidence: ReadonlyArray<Pick<EvidenceRecord, 'type' | 'data'>>): string {
  const password = key === PASSWORD_ITEM;
  const what = password ? 'the synthetic sign-in password' : 'the test entry for this field';
  const limit = `This is evidence about ${password ? 'the test sign-in' : 'the test entries'}, not proof about all user input.`;
  // Version 1 did not make sure that it had read all of the output.
  if (checkVersion === '1') return `version 1 of this check did not find ${what} in the output it read on commit ${commit}, and it could miss output that was cut off. ${limit}`;
  const output = `in the complete captured output on commit ${commit}`;
  const caveat = `${limit} Content that the app logs shortened or changed is not detected by this check.`;
  const { total, whole, most, start, none } = countEntries(entriesOf(evidence));
  if (password || (total > 0 && whole === total)) return `${what} was not found ${output}. ${caveat}`;
  const markers = `the markers of the test entries for this field were not found ${output}`;
  if (total === 0) return `${markers}; what was looked for of their text is not on record. ${caveat}`;
  const parts = [
    whole > 0 ? `, and neither was the text of ${whole} of the ${total} entries` : '',
    start === total
      ? `, and neither were the first ${OLDER_PIECE} characters of their texts; the rest of each text was not looked for`
      : start > 0 ? `; of the text of ${start} of the ${total} entries only the first ${OLDER_PIECE} characters were looked for, and not found` : '',
    most > 0 ? `; ${most === total ? 'neither was their text' : `neither was the text of ${most} of the ${total} entries`}, of which runs of symbols were not looked for` : '',
    none > 0 ? `; the text of ${none === total ? 'the entries' : `the other ${none}`} was not looked for (too short, or mostly symbols)` : '',
  ];
  return `${markers}${parts.join('')}. ${caveat}`;
}
