/** Characters after which a slash starts a regular expression, not a division. */
const REGEX_AFTER_CHAR = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
/** Words after which a slash starts a regular expression. */
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'do', 'else', 'void', 'delete', 'throw', 'new', 'yield', 'await', 'instanceof']);
const WORD_CHAR = /[A-Za-z0-9_$]/;
/** Scans for the end of a regular expression on one line that may run to the end of the line without finding it. */
export const MAX_FAILED_REGEX_SCANS_PER_LINE = 8;

/** Whether a slash at `index` can start a regular expression, judged from what comes before it. */
export function regexMayStartAt(line: string, index: number): boolean {
  let k = index - 1;
  while (k >= 0 && (line[k] === ' ' || line[k] === '\t')) k--;
  if (k < 0) return true;
  const ch = line[k] as string;
  // `i++ / 2` and `i-- / 2` divide.
  if ((ch === '+' || ch === '-') && line[k - 1] === ch) return false;
  if (REGEX_AFTER_CHAR.has(ch)) return true;
  // Just after a block comment that closed on this line.
  if (ch === '/' && line[k - 1] === '*') return true;
  if (!WORD_CHAR.test(ch)) return false;
  let start = k;
  while (start > 0 && k - start < 12 && WORD_CHAR.test(line[start - 1] as string)) start--;
  return REGEX_AFTER_WORD.has(line.slice(start, k + 1));
}

/** Index just past a regular expression literal that starts at `index`, or -1 if it does not close on this line. */
export function regexEnd(line: string, index: number): number {
  let inClass = false;
  for (let j = index + 1; j < line.length; j++) {
    const ch = line[j];
    if (ch === '\\') j++;
    else if (inClass) inClass = ch !== ']';
    else if (ch === '[') inClass = true;
    else if (ch === '/') {
      let end = j + 1;
      while (end < line.length && /[a-z]/.test(line[end] as string)) end++;
      return end;
    }
  }
  return -1;
}
