import { isHarmlessLiteral } from '../redact.ts';
import { clipTail, plainText } from './common.ts';

/**
 * What may be stored of a line an app printed. The shared redactor removes what looks like a secret;
 * a line can also hold private values that look like nothing in particular (a setting, a customer
 * number). So, of an app that did not start, only the lines that say what went wrong are kept, and in
 * every stored line the quoted texts and the words with digits in them are hidden, unless they are a
 * place in a file, an address, a time, a version or a fixed word.
 */

const MARK = '[redacted]';
/** Marks put in earlier, which stay: `[marker]`, `[password]`, `[redacted]`, `[redacted private key]`. */
const MARKS = /\[(?:marker|password|redacted[a-z ]{0,20})\]/g;
const MARK_STAND_IN = '\ue001';
/** An apostrophe inside a word (`can't`) opens no quoted text. */
const APOSTROPHE = /(?<=[A-Za-z])'(?=(?:t|s|re|ll|ve|d|m)\b)/g;
const APOSTROPHE_STAND_IN = '\ue000';
/** One that never closes goes to the end, also when the last character is a backslash: a pattern that then fails is tried again from every quote. */
const QUOTED = /"(?:\\[^]|[^"\\])*(?:"|\\?$)|'(?:\\[^]|[^'\\])*(?:'|\\?$)|`(?:\\[^]|[^`\\])*(?:`|\\?$)/g;
const UNQUOTED_WORD = /[^\s,;()[\]{}<>&\ue001]+/g;
/** What stands before the quoted name of a module, a file or a property. */
const NAMES_SOMETHING = /(?:\b(?:module|package|file|directory|folder|property|reading|setting|named|variable|command|open|scandir|stat|mkdir|spawn|import|from)|^)\s{0,3}$/i;
const NAME = /^[@A-Za-z_$.][\w$./@:-]{0,200}$/;
/** `/app/server.js:12:9`, `node:internal/modules/cjs/loader:1080`: a place in a file. */
const FILE_PLACE = /^(?:(?:file:\/\/)?[\w@.+$/-]{0,300}\.[a-z]{1,6}|node:[a-z_/]{1,100})(?::\d{1,7}){0,2}$/i;
const TIME = /^(?:\d{4}-\d\d-\d\d(?:t[\d:.]{4,18}(?:z|[+-]\d\d:?\d\d)?)?|\d\d:\d\d:\d\d(?:[.,]\d{1,9})?z?)$/i;
const PORT = /^:{1,3}\d{1,5}$/;
const COUNTED_BEFORE = /\b(?:port|line|column|pid|errno|code|status|node(?:\.js)?)[ :=]{1,3}$/i;
const LONG_PIECE = /[\w-]{20,}/g;

/** Whether a piece of `text` is as long and as mixed as a key. Letters and digits are looked for apart, so that takes time in proportion to it. */
function isOpaque(text: string): boolean {
  return (text.match(LONG_PIECE) ?? []).some((piece) => /\d/.test(piece) && /[A-Za-z]/.test(piece));
}

function wordMayStay(word: string, before: string): boolean {
  if (!/\d/.test(word)) return true;
  const text = word.replace(/[.:!?]+$/, '');
  if (isOpaque(text)) return false;
  if (isHarmlessLiteral(text) || FILE_PLACE.test(text) || TIME.test(text) || PORT.test(text)) return true;
  return /^-?\d{1,5}$/.test(text) && COUNTED_BEFORE.test(before);
}

/** A line of app output, already redacted, without the values that may be private. */
export function hideOutputValues(line: string): string {
  const marks = line.match(MARKS) ?? [];
  const text = line.replace(MARKS, MARK_STAND_IN).replace(APOSTROPHE, APOSTROPHE_STAND_IN);
  const words = (part: string, before: string): string =>
    part.replace(UNQUOTED_WORD, (word, at: number) => {
      const equals = word.indexOf('=');
      const [name, value] = equals > 0 ? [word.slice(0, equals + 1), word.slice(equals + 1)] : ['', word];
      // Enough of what stands before to see `port 3000`, and no more: a line can be long.
      const context = `${before.slice(-20)}${part.slice(Math.max(0, at - 20), at)}${name}`.slice(-20);
      return `${wordMayStay(name, '') ? name : `${MARK}=`}${wordMayStay(value, context) ? value : `${/^:?/.exec(value)?.[0]}${MARK}`}`;
    });
  let shown = '';
  let from = 0;
  for (const match of text.matchAll(QUOTED)) {
    shown += words(text.slice(from, match.index), text.slice(Math.max(0, from - 20), from));
    from = match.index + match[0].length;
    const q = match[0][0] as string;
    const closed = match[0].length > 1 && match[0].endsWith(q);
    const inner = match[0].slice(1, closed ? -1 : undefined);
    const isKey = /^\s{0,5}:/.test(text.slice(from, from + 6)) && !/\d/.test(inner);
    const isName = (isKey || NAMES_SOMETHING.test(text.slice(Math.max(0, match.index - 20), match.index))) && NAME.test(inner) && !isOpaque(inner);
    const kept = isName
      ? inner
      : inner
          .split(MARK_STAND_IN)
          .map((part) => (part.trim() === '' || isHarmlessLiteral(part) || (FILE_PLACE.test(part) && !isOpaque(part)) ? part : MARK))
          .join(MARK_STAND_IN);
    shown += `${q}${kept}${closed ? q : ''}`;
  }
  shown += words(text.slice(from), text.slice(Math.max(0, from - 20), from));
  let next = 0;
  return shown.replaceAll(APOSTROPHE_STAND_IN, "'").replaceAll(MARK_STAND_IN, () => marks[next++] ?? MARK);
}

/** Colours and other control sequences of a terminal, which would hide where a word starts. */
const TERMINAL_CODES = /\u001b\[[0-9;?]{0,20}[A-Za-z]/g;
const SAYS_WHAT_WENT_WRONG =
  /(?:error|exception)\b|\b(?:fail(?:ed|s|ure)?|fatal|panic|cannot|can't|could not|couldn't|unable|missing|required|not found|no such|is not|not defined|not set|invalid|unexpected|denied|refused|in use|unsupported|unknown|must|aborted|killed|out of memory|E[A-Z]{4,20})\b/i;
const STACK_FRAME = /^\s*at\s\S/;
/** Frames kept of one stack: the message above them says more than how it got there. */
const FRAMES_KEPT = 2;
const DIAGNOSTICS_MAX = 500;
/** Longest line looked at. The end of a longer one is not shown. */
const LINE_MAX = 1000;

/** The output of an app that did not start, before `redact`: without the codes of a terminal. */
export function withoutTerminalCodes(output: string): string {
  return output.replace(TERMINAL_CODES, '');
}

/**
 * A sentence with the lines that say why an app did not start, for the reason of a result, or ''
 * when it printed nothing. `redacted` is its output, redacted as a whole.
 */
export function startupDiagnostics(redacted: string): string {
  const lines = redacted.split('\n').filter((line) => line.trim() !== '');
  if (lines.length === 0) return '';
  const kept: string[] = [];
  let frames = 0;
  for (const [i, line] of lines.entries()) {
    const text = line.slice(0, LINE_MAX);
    const frame = STACK_FRAME.test(text);
    frames = frame ? frames + 1 : 0;
    // Node prints the line of source an error was thrown from, with carets below it.
    const isSource = /^\s*[\^~]+\s*$/.test(text) || /^\s*[\^~]+\s*$/.test(lines[i + 1] ?? '');
    if (isSource || (frame ? frames > FRAMES_KEPT : !SAYS_WHAT_WENT_WRONG.test(text))) continue;
    kept.push(plainText(hideOutputValues(text.trim())));
  }
  const rest = lines.length - kept.length;
  const others = `${rest} ${kept.length > 0 ? 'other ' : ''}line${rest === 1 ? '' : 's'}`;
  if (kept.length === 0) return ` It printed ${others}, not shown because nothing in ${rest === 1 ? 'it' : 'them'} reads as an error.`;
  return ` Errors in its last output (values that may be private removed): ${clipTail(kept.join(' | '), DIAGNOSTICS_MAX)}${rest > 0 ? ` (${others} not shown)` : ''}`;
}
