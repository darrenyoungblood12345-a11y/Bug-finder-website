/**
 * Markdown for text this site did not write. Titles, reasons, commit messages and excerpts come
 * from repositories and from models, and an export is pasted into other tools, so a value must
 * stay a value there: it cannot start a heading, a link, markup, a mention or a new block.
 */

/**
 * Characters a reader cannot see but that change what is read, by Unicode property so that none
 * is forgotten: control characters except line breaks and tabs; format characters, which include
 * the ones that reorder text, joiners, tags and annotation marks (but not the few Arabic, Syriac
 * and Kaithi signs of that category that are drawn); everything a renderer may leave out without
 * a trace, such as variation selectors and the Hangul fillers; the line and paragraph
 * separators; half a surrogate pair; and the blank Braille pattern. They are written out as
 * `\u{202e}` so that they show.
 */
const HIDDEN = /(?![\n\r\t\u0600-\u0605\u06dd\u070f\u0890\u0891\u08e2\u{110bd}\u{110cd}])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Cs}\u2800]/gu;

/** Spaces that look like the ordinary one, or nearly. */
const OTHER_SPACE = /(?! )\p{Zs}/gu;

function writtenOut(ch: string): string {
  return `\\u{${(ch.codePointAt(0) as number).toString(16).padStart(4, '0')}}`;
}

/** Text with every character a reader cannot see written out. */
export function showHidden(text: string): string {
  return text.replace(HIDDEN, writtenOut);
}

function oneLine(text: string): string {
  return showHidden(text).replace(/\s+/g, ' ').trim();
}

function longestBacktickRun(text: string): number {
  return (text.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0);
}

const LINE_CONTROLS: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/**
 * A value as inline code, on one line and exact: a path or a stored value keeps every space, and
 * what would leave the line or look like a plain space is written out.
 */
export function code(value: string): string {
  const text = showHidden(value)
    .replace(/[\n\r\t]/g, (ch) => LINE_CONTROLS[ch] as string)
    .replace(OTHER_SPACE, writtenOut);
  if (text === '') return '(empty)';
  const fence = '`'.repeat(longestBacktickRun(text) + 1);
  // Markdown takes one space off each end when both have one, so a value that has them gets one more.
  const spaced = text.startsWith(' ') && text.endsWith(' ') && text.trim() !== '';
  const pad = spaced || text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

function escapeProse(text: string): string {
  return text
    .replace(/[\\`*[\]|~$#]/g, '\\$&')
    .replace(/&(?=#?\w+;)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    // Inside a word an underscore marks nothing, and names like set_cookie stay readable.
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\_');
}

/**
 * Web and mail addresses and mentions, which many tools turn into links or notifications by
 * themselves. Each runs to the next space, so no second address can start right after one.
 */
const ACTIVE_TOKEN =
  /((?:[a-z][a-z0-9+.-]{1,30}:\/\/|www\.|(?:mailto|xmpp):)[^\s`]+|(?<![\p{L}\p{N}._+-])[\p{L}\p{N}._+-]+@(?=[\p{L}\p{N}_-]+\.[\p{L}\p{N}_-])[^\s`]+|(?<!\w)@[a-z0-9][^\s`]*)/giu;

/** A value as plain text inside a line: nothing in it is Markdown or HTML any more. */
export function inline(value: string): string {
  const text = oneLine(value);
  if (text === '') return '(empty)';
  return text
    .split(ACTIVE_TOKEN)
    .map((part, i) => {
      if (i % 2 === 0) return escapeProse(part);
      const end = /[).,;:!?\]>'"*_]*$/.exec(part)?.index ?? part.length;
      return code(part.slice(0, end)) + escapeProse(part.slice(end));
    })
    .join('');
}

/** A value as a fenced block. The fence is longer than any run of backticks inside, so nothing in it can close the block. */
export function fenced(value: string, language: 'text' | 'json' = 'text'): string {
  const text = showHidden(value.replace(/\r\n?/g, '\n'));
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1));
  return `${fence}${language}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}`;
}
