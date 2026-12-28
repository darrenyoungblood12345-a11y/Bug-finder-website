import { createHash } from 'node:crypto';
import { literalsModeForFile } from '../redact.ts';
import type { SourceFile } from '../ports.ts';
import { isRandom } from './secret-rules.ts';

/**
 * Says in which block of its file a setting stands, so that the `password` of `production` is told
 * from the one of `staging` when one of the two is taken out. A block is known by the names around
 * the setting (the keys it is nested under, the section, the function), never by its line number,
 * which changes with every edit above it, and never by a value.
 *
 * No language is parsed: indentation gives the nesting, and brackets on the line of the setting add to
 * it. Where that is misread the block has another name than it should have, the same one each time.
 */

/** Indentation is counted in columns. */
const TAB = 4;
/** What is longer than this is no name. */
const WORD_MAX = 80;
/** Characters of a line that are read for its name. */
const HEAD_MAX = 400;

const COMMENT = /^(?:#|\/\/|\/?\*|;|--|<!--)/;
const LIST_MARK = /^-(?:[ \t]+|$)/;
const SECTION = /^\[{1,2}([^[\]]{1,200})\]{1,2}[ \t]*(?:[#;].*)?$/;
const WORD = /"([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`|([\p{L}_$@][\p{L}\p{N}_$.@-]*)/gu;
/** The field that says which entry of a list this is, and its value. */
const ENTRY_NAME = /^["'`]?(?:name|id|env|environment|stage|profile|host)["'`]?[ \t]*[:=][ \t]*(?:"([^"\n]{1,80})"|'([^'\n]{1,80})'|`([^`\n]{1,80})`|([\w.-]{1,80}))[ \t]*[,;]?[ \t]*(?:[#;].*)?$/id;

function wordOf(match: RegExpExecArray): string {
  return match[1] ?? match[2] ?? match[3] ?? match[4] ?? '';
}

interface Block {
  indent: number;
  parent: Block | null;
  name: string;
  /** For an entry of a list, which has no name of its own: the value of its `name`, or of a field like it. */
  entry: string | null;
}

/**
 * For each value in a file, from top to bottom, a digest of the names of the blocks around it: '' for one
 * outside of every block, and for one in blocks that have no name. `values` are all the secrets that
 * were found in the file: no digest is made of one, because a digest confirms a guessed password.
 */
export function blocksAround(file: SourceFile, values: ReadonlyArray<{ start: number; end: number }>): string[] {
  if (values.length === 0) return [];
  const { content } = file;
  const isCode = literalsModeForFile(file.path) === 'source';
  // In these a line `[section]` is the head of all that follows, whatever its indentation.
  const hasSections = !isCode && !/\.(?:json5?|jsonc|ya?ml|md|html?)$/i.test(file.path);

  /** The first value that does not end before the present line. */
  let near = 0;
  /** A name as it goes into the digest: what is a value, or could be one, is left out. */
  const safe = (word: string, at: number): string => {
    for (let i = near; i < values.length && values[i]!.start < at + word.length; i++) if (at < values[i]!.end) return '*';
    return word.length > WORD_MAX || isRandom(word) ? '*' : word;
  };

  /** The names on a line that opens a block, up to where what is inside of it begins: `production` of `"production": {`, `def connect` of `def connect(self):`. */
  const nameOfBlock = (text: string, textAt: number): string => {
    const head = text.slice(0, HEAD_MAX);
    const words: string[] = [];
    let at = 0;
    const opens = /[:={([]/.test(head);
    for (const match of head.matchAll(WORD)) {
      if (/[:={([]/.test(head.slice(at, match.index))) break;
      // `password hunter2`: without a sign between them the second word can be the value of the first.
      if (!opens && !isCode && (words.length > 0 || match[4] === undefined)) break;
      words.push(safe(wordOf(match), textAt + match.index));
      at = match.index + match[0].length;
    }
    return words.join(' ');
  };

  /** Follows the brackets of a line from left to right and knows the name in front of each one that is still open. */
  const bracketsOf = (line: string, lineAt: number): ((to: number) => string[]) => {
    const word = new RegExp(WORD, 'uy');
    const open: string[] = [];
    let last = '';
    let at = 0;
    return (to) => {
      while (at < to) {
        word.lastIndex = at;
        const match = word.exec(line);
        // The text that the value is in, or the value itself: read when there is more to know behind it.
        if (match && at + match[0].length > to) break;
        const char = line[at]!;
        if ('{[('.includes(char)) open.push(last);
        else if ('}])'.includes(char)) open.pop();
        if (match) last = safe(wordOf(match), lineAt + at);
        else if ('{[(}]),;'.includes(char)) last = '';
        at += match ? match[0].length : 1;
      }
      return [...open];
    };
  };

  const places: Array<{ block: Block | null; brackets: string[] }> = [];
  let block: Block | null = null;
  let start = 0;
  for (const lineEnd of [...content.matchAll(/\r\n|\r|\n/g), null]) {
    const end = lineEnd ? lineEnd.index : content.length;
    while (near < values.length && values[near]!.end <= start) near += 1;
    const line = content.slice(start, end);
    let text = line.trimStart();
    let indent = 0;
    for (let i = 0; i < line.length - text.length; i++) indent += line[i] === '\t' ? TAB : 1;
    /** The block that something with this indentation is in. An entry of a list can be as far to the left as the name of the list. */
    const around = (isEntry = false): Block | null => {
      let of = block;
      while (of !== null && (of.indent > indent || (of.indent === indent && !(isEntry && of.name !== '')))) of = of.parent;
      return of;
    };

    const isComment = COMMENT.test(text);
    const section = hasSections ? SECTION.exec(text) : null;
    if (section) {
      block = { indent: -1, parent: null, name: safe(section[1]!.trim(), end - text.length + 1), entry: null };
      text = '';
    }
    for (let mark = isComment ? null : LIST_MARK.exec(text); mark; mark = LIST_MARK.exec(text)) {
      block = { indent, parent: around(true), name: '', entry: null };
      text = text.slice(mark[0].length);
      indent += mark[0].length;
    }
    const own = around();
    if (own?.name === '' && own.entry === null) {
      const entry = ENTRY_NAME.exec(text);
      if (entry) own.entry = safe(wordOf(entry), end - text.length + entry.indices!.slice(1).find((at) => at !== undefined)![0]);
    }
    const brackets = bracketsOf(line, start);
    while (places.length < values.length && values[places.length]!.start <= end) places.push({ block: own, brackets: brackets(values[places.length]!.start - start) });
    if (text !== '' && !isComment) block = { indent, parent: own, name: nameOfBlock(text, end - text.length), entry: null };
    start = lineEnd ? end + lineEnd[0].length : end;
  }

  // Only now is every entry known by its name: it can stand below the value.
  return places.map(({ block, brackets }) => {
    const names = [...brackets].reverse();
    for (let of = block; of !== null; of = of.parent) names.push(of.name === '' ? of.entry ?? '' : of.name);
    const chain = names.filter((name) => name !== '').reverse();
    return chain.length === 0 ? '' : createHash('sha256').update(`block of a setting\n${JSON.stringify(chain)}`).digest('hex').slice(0, 16);
  });
}
