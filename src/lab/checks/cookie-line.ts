/**
 * What a stored line of source that sets a cookie may show: the shape of the call. Such a line can
 * hold the cookie's value, or any other value, in a form no pattern knows, so nothing written out in
 * it is kept but words known to be safe: the cookie's name where a name stands, the names of the
 * options, cookie attributes and their fixed values, booleans, small numbers and the time of maxAge.
 * Names in the code (variables, functions) stay. The file and the line lead to the rest.
 *
 * The file is read from its start, because one line alone does not say whether it begins inside a
 * comment or a text that was opened further up (a key or a template over several lines).
 */
import { MAX_FAILED_REGEX_SCANS_PER_LINE, regexEnd, regexMayStartAt } from './regex-literal.ts';

const MARK = '[redacted]';

export interface LineShape {
  text: string;
  /** Values of cookies written into the line, and other values, that were taken out. */
  cookieValues: number;
  others: number;
  comments: number;
}

/** One open bracket, `${` or template literal. */
interface Frame {
  open: '(' | '[' | '{' | '${' | '`';
  /** Set for the call that sets a cookie: its first argument is the name, its second the value. */
  setsCookie: boolean;
  /** Commas passed directly inside this bracket. */
  argument: number;
  /** The option whose value is being read, in lower case. */
  key: string;
  /** Inside the value a cookie is given. */
  inValue: boolean;
  /** Inside the value of an option that holds a time. */
  inTime: boolean;
  /** A `name=value` text here is a cookie, and not an argument of some other function. */
  pairs: boolean;
  /** For a template: nothing of it was read yet. */
  fresh: boolean;
}

const COOKIE_CALL_BEFORE = /(?:\.cookie|\bcookies?(?:\(\))?\.set)\s{0,20}$/;
/** Functions that pass a cookie on as it is written. */
const PASSES_COOKIE_ON = /(?:^|[^\w$])(?:setHeader|appendHeader|writeHead|headers?|Headers|append|set|add|push|concat)\s{0,20}$/;
const TIME_KEY = /^(?:max-?age|expires)$/;
const KEYWORD_BEFORE_GROUP = /(?:^|[^\w$.])(?:return|typeof|case|in|of|await|yield|void|new|else|do)\s{0,20}$/;
const WORD = /[A-Za-z_$][\w$]*/y;
const NUMBER = /[0-9][\w.]*/y;
const KEY_ENDS = /['"]?\s{0,20}[:=](?![=>])/y;

/** Texts that say how a cookie is set, and hold no value. */
const SAFE_TEXT = /^(?:set-cookie|lax|strict|none|low|medium|high|\/|httponly|samesite|secure|path|domain|expires|max-?age|partitioned|priority|signed|true|false)$/i;
const ATTRIBUTE = /^(path|domain|expires|max-age|samesite|secure|httponly|partitioned|priority)(?:(\s{0,5}=\s{0,5})([^]*))?$/i;
const SAFE_ATTRIBUTE_VALUE = /^(?:|\/|lax|strict|none|low|medium|high|-?\d{1,10}|(?:mon|tue|wed|thu|fri|sat|sun), \d\d[ -][a-z]{3}[ -]\d{2,4} \d\d:\d\d:\d\d gmt)$/i;
/** A cookie's name in one of the usual spellings (`connect.sid`, `__Host-session_id`), so not a random text. */
const COOKIE_NAME = /^_{0,2}[A-Za-z]{1,24}(?:[_.-]{1,2}[A-Za-z]{1,24}){0,5}(?:[_.-]?\d{1,3})?[_.-]?$/;

const isValue = (frame: Frame): boolean => frame.inValue || (frame.setsCookie && frame.argument === 1) || frame.key === 'value';
const isTime = (frame: Frame): boolean => frame.inTime || TIME_KEY.test(frame.key);

const newFrame = (open: Frame['open'], outer: Frame, change: Partial<Frame> = {}): Frame => ({
  open,
  setsCookie: false,
  argument: 0,
  key: '',
  inValue: isValue(outer),
  inTime: isTime(outer),
  pairs: outer.pairs || outer.key === 'set-cookie',
  fresh: true,
  ...change,
});

/** The lines of a file by number (1-based), each as the shape that may be stored. */
export function cookieLineShapes(content: string, wanted: ReadonlySet<number>): Map<number, LineShape> {
  const shapes = new Map<number, LineShape>();
  readLines(content.split(/\r\n|\r|\n/), Math.max(0, ...wanted), wanted, (n, shape) => {
    if (wanted.has(n)) shapes.set(n, shape);
  });
  return shapes;
}

/** The lines (1-based) of a JavaScript or TypeScript file that begin inside a quoted text or a template. */
export function linesInsideText(lines: readonly string[]): Set<number> {
  const inside = new Set<number>();
  readLines(lines, lines.length, new Set(), (n, _shape, insideText) => {
    if (insideText) inside.add(n);
  });
  return inside;
}

/**
 * Reads the first `last` lines, and hands on each with whether it begins inside a quoted text or
 * a template. Only the `shaped` ones get the text of their shape: writing it takes the most time.
 */
function readLines(lines: readonly string[], last: number, shaped: ReadonlySet<number>, visit: (n: number, shape: LineShape, insideText: boolean) => void): void {
  /** What stands outside every bracket. */
  const file: Frame = { open: '{', setsCookie: false, argument: 0, key: '', inValue: false, inTime: false, pairs: true, fresh: false };
  const stack: Frame[] = [];
  /** What is still open from the line before: a block comment, or a quoted text continued with a backslash. */
  let carried: '/*' | '"' | "'" | null = null;
  let closesComments = true;

  for (let n = 1; n <= Math.min(last, lines.length); n++) {
    const line = lines[n - 1] as string;
    const shape: LineShape = { text: '', cookieValues: 0, others: 0, comments: 0 };
    const written = shaped.has(n);
    const show = (text: string) => {
      if (written) shape.text += text;
    };
    const hide = (kind: 'cookieValues' | 'others' = 'others'): string => {
      shape[kind]++;
      return MARK;
    };
    /**
     * A quoted text, or the piece of a template between two placeholders. `starts`: it begins the
     * text, and does not go on after a placeholder or a `+`. `ends`: nothing of it follows.
     */
    const shown = (text: string, frame: Frame, starts: boolean, ends: boolean): string => {
      if (!written) return '';
      const inner = text.trim();
      if (inner === '' || (starts && ends && SAFE_TEXT.test(inner))) return text;
      if (frame.setsCookie && frame.argument === 0) return COOKIE_NAME.test(inner) ? text : hide();
      const parts = text.split(';');
      const pairs = frame.pairs || frame.key === 'set-cookie' || (!frame.setsCookie && !isValue(frame) && parts.slice(1).some((part) => ATTRIBUTE.test(part.trim())));
      return parts
        .map((part, i) => {
          const p = part.trim();
          // A single character other than a letter or a digit only joins two pieces.
          if (p === '' || /^[^\w\s]$/.test(p)) return part;
          const space = part.slice(0, part.indexOf(p));
          const attribute = ATTRIBUTE.exec(p);
          if (attribute) return SAFE_ATTRIBUTE_VALUE.test(attribute[3] ?? '') ? part : `${space}${attribute[1]}=${hide()}`;
          if (i === 0 && !starts) return `${space}${hide()}`;
          const equals = p.indexOf('=');
          if (pairs && equals > 0 && COOKIE_NAME.test(p.slice(0, equals))) {
            return equals === p.length - 1 ? part : `${space}${p.slice(0, equals + 1)}${hide('cookieValues')}`;
          }
          return `${space}${hide()}`;
        })
        .join(';');
    };

    const insideText = (carried !== null && carried !== '/*') || (carried === null && stack.at(-1)?.open === '`');
    // An option and its value stand on one line, or the value opens a bracket of its own.
    (stack.at(-1) ?? file).key = '';
    let failedRegexScans = 0;
    let i = 0;
    while (i < line.length) {
      if (carried === '/*') {
        const close = line.indexOf('*/', i);
        shape.comments++;
        i = close === -1 ? line.length : close + 2;
        if (close !== -1) carried = null;
        continue;
      }
      const frame = stack.at(-1) ?? file;
      if (carried !== null || frame.open === '`') {
        const quote = carried ?? '`';
        let j = i;
        while (j < line.length && line[j] !== quote && !(quote === '`' && line[j] === '$' && line[j + 1] === '{')) j += line[j] === '\\' ? 2 : 1;
        const ended = line[j] === quote;
        const inner = line.slice(i, j);
        const outer = quote === '`' ? (stack.at(-2) ?? file) : frame;
        show(shown(inner, outer, quote === '`' && frame.fresh, ended));
        if (quote === '`') frame.fresh = false;
        if (ended) {
          show(quote);
          if (quote === '`') stack.pop();
          carried = null;
          i = j + 1;
        } else if (j < line.length) {
          show('${');
          stack.push(newFrame('${', outer, { pairs: false }));
          i = j + 2;
        } else {
          // A quoted text goes on in the next line only after a backslash.
          if (quote !== '`' && !continues(line)) carried = null;
          i = line.length;
        }
        continue;
      }
      const ch = line[i] as string;
      if (ch === '/') {
        if (line[i + 1] === '/' || line[i + 1] === '*') {
          const close = line[i + 1] === '*' ? line.indexOf('*/', i + 2) : -1;
          if (line[i + 1] === '*' && close === -1 && closesComments) {
            // A comment that never closes is something this reader misread: only the rest of this line is dropped.
            let end = n;
            while (end < lines.length && !(lines[end] as string).includes('*/')) end++;
            closesComments = end < lines.length;
            if (closesComments) carried = '/*';
          }
          shape.comments++;
          i = close === -1 ? line.length : close + 2;
          continue;
        }
        if (failedRegexScans < MAX_FAILED_REGEX_SCANS_PER_LINE && regexMayStartAt(line, i)) {
          const end = regexEnd(line, i);
          if (end !== -1) {
            show(`/${hide()}/`);
            i = end;
            continue;
          }
          failedRegexScans++;
        }
        show(ch);
        i++;
        continue;
      }
      if (ch === '`') {
        show(ch);
        stack.push(newFrame('`', frame));
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        let j = i + 1;
        while (j < line.length && line[j] !== ch) j += line[j] === '\\' ? 2 : 1;
        const ended = j < line.length;
        const inner = line.slice(i + 1, j);
        const joined = /\+\s{0,20}$/.test(line.slice(Math.max(0, i - 21), i));
        show(`${ch}${shown(inner, frame, !joined, ended)}${ended ? ch : ''}`);
        if (!ended && continues(line)) carried = ch;
        if (ended && isKey(line, j)) frame.key = inner.toLowerCase();
        i = ended ? j + 1 : line.length;
        continue;
      }
      if (ch >= '0' && ch <= '9') {
        NUMBER.lastIndex = i;
        const number = (NUMBER.exec(line) as RegExpExecArray)[0];
        show(!isValue(frame) && (isTime(frame) || number.length <= 3) ? number : hide());
        i += number.length;
        continue;
      }
      WORD.lastIndex = i;
      const word = WORD.exec(line)?.[0];
      if (word) {
        show(word);
        i += word.length;
        if (isKey(line, i)) frame.key = word.toLowerCase();
        continue;
      }
      if (ch === '(') {
        const before = line.slice(Math.max(0, i - 60), i);
        if (COOKIE_CALL_BEFORE.test(before)) stack.push(newFrame('(', frame, { setsCookie: true, pairs: false }));
        // A bracket that calls nothing only groups.
        else if (KEYWORD_BEFORE_GROUP.test(before) || !/[\w$)\]]\s{0,20}$/.test(before)) stack.push(newFrame('(', frame));
        else stack.push(newFrame('(', frame, { pairs: PASSES_COOKIE_ON.test(before) }));
      } else if (ch === '[') {
        stack.push(newFrame('[', frame));
      } else if (ch === '{') {
        // The body of a function holds statements of its own; an object belongs to what is around it.
        const body = /(?:=>|\))\s{0,20}$/.test(line.slice(Math.max(0, i - 22), i));
        stack.push(newFrame('{', frame, body ? { pairs: true } : {}));
      } else if (ch === ')' || ch === ']') {
        const opener = ch === ')' ? '(' : '[';
        for (let top = stack.at(-1); top && (top.open === '(' || top.open === '['); top = stack.at(-1)) {
          stack.pop();
          if (top.open === opener) break;
        }
      } else if (ch === '}') {
        for (let top = stack.at(-1); top && top.open !== '`'; top = stack.at(-1)) {
          stack.pop();
          if (top.open === '{' || top.open === '${') break;
        }
      } else if (ch === ',') {
        frame.argument++;
        frame.key = '';
      } else if (ch === ';') {
        frame.key = '';
      }
      show(ch);
      i++;
    }
    shape.text = shape.text.trim();
    visit(n, shape, insideText);
  }
}

/** Whether the line ends in a backslash that continues a quoted text on the next line. */
function continues(line: string): boolean {
  return ((/\\+$/.exec(line)?.[0].length ?? 0) & 1) === 1;
}

function isKey(line: string, from: number): boolean {
  KEY_ENDS.lastIndex = from;
  return KEY_ENDS.test(line);
}
