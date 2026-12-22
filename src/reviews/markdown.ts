/**
 * Markdown for text this site did not write. Titles, reasons, commit messages and excerpts come
 * from repositories and from models, and an export is pasted into other tools, so a value must
 * stay a value there: it cannot start a heading, a link, markup, a mention or a new block.
 */

/**
 * Characters a reader cannot see but that change what is read: control characters, characters
 * that reorder the text around them, and characters with no width or no visible form. They are written out as
 * `\u{202e}` so that they show. Line breaks and tabs are left alone.
 */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e01ef}]/gu;

function showHidden(text: string): string {
  return text.replace(HIDDEN, (ch) => `\\u{${(ch.codePointAt(0) as number).toString(16).padStart(4, '0')}}`);
}

function oneLine(text: string): string {
  return showHidden(text.replace(/\s+/g, ' ').trim());
}

function longestBacktickRun(text: string): number {
  return (text.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0);
}

/** A value as inline code, on one line. */
export function code(value: string): string {
  const text = oneLine(value);
  if (text === '') return '(empty)';
  const fence = '`'.repeat(longestBacktickRun(text) + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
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

/** Addresses and mentions, which many tools turn into links or notifications by themselves. */
const ACTIVE_TOKEN = /((?:[a-z][a-z0-9+.-]{1,30}:\/\/|www\.)[^\s`]+|(?<![\w`])@[a-z0-9][\w/-]*)/gi;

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
