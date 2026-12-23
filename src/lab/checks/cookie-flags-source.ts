import { createHash } from 'node:crypto';
import { CHECK_COOKIE_FLAGS_SOURCE } from '../../checks/catalog.ts';
import type { CheckResultV1, ObservationV1 } from '../contract.ts';
import type { SourceFile } from '../ports.ts';
import { redactText, redactWindow } from '../redact.ts';
import { clipText, elapsedMs, EXPORT_IGNORE_NOTE, isExportIgnore, noVerdictResult, omittedCoverage, plainText, sourceCoverage } from './common.ts';

const KIND = 'source_review' as const;
const SOURCE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'];
const MAX_OBSERVATIONS = 25;
/** Lines looked at on each side of a hit when finding the statement it belongs to. */
const STATEMENT_REACH = 4;
const CALL_REACH = 24;
const EXCERPT_MAX = 200;
const KEY_MAX = 120;

export type CookieRule = 'set-cookie-literal' | 'cookie-call' | 'httponly-false';

export interface CookieRuleHit {
  path: string;
  /** 1-based. */
  line: number;
  rule: CookieRule;
  text: string;
}

export function isSourceCodePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return SOURCE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

// Limits that keep the scan linear in the size of the source, whatever it contains.
/** Longer lines (minified or generated code) are skipped and counted. */
export const MAX_LINE_CHARS = 2_000;
/** Characters of a statement looked at around a hit. */
const STATEMENT_MAX_CHARS = 4_000;
/** Characters after `.cookie(` looked at to find its arguments. */
const CALL_MAX_CHARS = 2_000;
/** Regex-literal scans on one line that may run to the end of the line without finding the closing slash. */
const MAX_FAILED_REGEX_SCANS_PER_LINE = 8;
/**
 * Lexing reads every character once, and a line is part of the statement or call window of at
 * most a few neighbouring lines, so that reading is a small multiple of the source size. Reading
 * ahead for the arguments of a `.cookie(` call is different: up to CALL_MAX_CHARS for a match of
 * a few characters. That reading is paid from one budget shared by all files of a review: this
 * base plus CALL_SCAN_PER_SOURCE_CHAR for each character of source. Ordinary code uses about one
 * character of it per character of a call. When it runs out the review stops and says so.
 */
export const CALL_SCAN_BASE_CHARS = 1_000_000;
const CALL_SCAN_PER_SOURCE_CHAR = 2;
/** One file may use this much of the budget plus CALL_SCAN_PER_FILE_CHAR for each of its characters. */
const CALL_SCAN_FILE_BASE_CHARS = 200_000;
const CALL_SCAN_PER_FILE_CHAR = 8;
/** What a line costs to handle besides its characters, in characters, when deciding when to pause. */
const LINE_OVERHEAD_CHARS = 8;
/** Characters of work between two pauses that let other work (and an abort) through. */
const YIELD_EVERY_CHARS = 2_000_000;

/** Shared by every file of one review. */
export interface ScanBudget {
  /** Characters of call arguments that may still be read. */
  remaining: number;
  /** Characters read so far, counting every re-read. Used to decide when to pause. */
  work: number;
}

export function newScanBudget(sourceChars: number, callScanChars?: number): ScanBudget {
  return { remaining: callScanChars ?? CALL_SCAN_BASE_CHARS + CALL_SCAN_PER_SOURCE_CHAR * sourceChars, work: 0 };
}

/** `name=value; Path=/`-style text: a cookie pair followed by a cookie attribute. */
const COOKIE_PAIR_WITH_ATTRIBUTE = /^\s*[A-Za-z0-9_.$\-{}]+=[^;]*;\s*(?:path|domain|expires|max-age|samesite|secure|httponly|partitioned)\b/i;
const COOKIE_PAIR = /^\s*[A-Za-z0-9_.$\-{}]+=/;
const SET_COOKIE = /set-cookie/i;
const COOKIE_ATTRIBUTE_TEXT = /['"`]\s*;\s*(?:path|domain|expires|max-age|samesite|secure)\b/i;
const HTTPONLY = /httponly/i;
const HTTPONLY_TRUE = /\bhttpOnly['"]?\s*:\s*true\b/i;
const HTTPONLY_FALSE = /\bhttp_?only['"]?\s*[:=]\s*false\b/i;
const COOKIE_CALL = /\.cookie\s*\(/g;

/** Characters after which a slash starts a regular expression, not a division. */
const REGEX_AFTER_CHAR = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
/** Words after which a slash starts a regular expression. */
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'do', 'else', 'void', 'delete', 'throw', 'new', 'yield', 'await', 'instanceof']);
const WORD_CHAR = /[A-Za-z0-9_$]/;

interface StringLiteral {
  /** The literal with its quotes. */
  text: string;
}

interface LexedLine {
  /** The line with comments replaced by spaces (same length as the line). */
  code: string;
  literals: StringLiteral[];
  /** What is still open at the end of the line. */
  state: LexState;
  /** True when a block comment still open at the end of the line began on this line. */
  openedHere: boolean;
}

/** `block`: inside a block comment. `template`: inside a template literal that spans lines. */
type LexState = 'code' | 'block' | 'template';

const EMPTY_LINE: LexedLine = { code: '', literals: [], state: 'code', openedHere: false };

/** Index of the next backtick that is not escaped, or -1. */
function templateEnd(line: string, from: number): number {
  for (let j = from; j < line.length; j++) {
    if (line[j] === '\\') j++;
    else if (line[j] === '`') return j;
  }
  return -1;
}

/** Whether a slash at `index` can start a regular expression, judged from what comes before it. */
function regexMayStartAt(line: string, index: number): boolean {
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
function regexEnd(line: string, index: number): number {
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

/**
 * One pass over a line: finds string literals, steps over regular expression literals and blanks
 * out comments. A quote left open at the end of the line ends the scan of that line; an open
 * backtick starts a template literal that runs until the next backtick, on whatever line. The
 * text of such a template is kept as code, so nothing in it is hidden and nothing in it (a
 * slash-star in a glob, an apostrophe) is read as a comment or a string. With `blockComments`
 * false a slash-star is read as code, not as the start of a comment.
 */
function lexLine(line: string, startState: LexState, blockComments: boolean): LexedLine {
  if (startState === 'code' && !/['"`/]/.test(line)) return { code: line, literals: [], state: 'code', openedHere: false };
  const out: string[] = [];
  const literals: StringLiteral[] = [];
  let state = startState;
  let openedHere = false;
  let failedRegexScans = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i] as string;
    if (state === 'block') {
      const close = line.indexOf('*/', i);
      const stop = close === -1 ? line.length : close + 2;
      out.push(' '.repeat(stop - i));
      i = stop;
      if (close !== -1) {
        state = 'code';
        openedHere = false;
      }
      continue;
    }
    if (state === 'template') {
      const close = templateEnd(line, i);
      const stop = close === -1 ? line.length : close + 1;
      out.push(line.slice(i, stop));
      i = stop;
      if (close !== -1) state = 'code';
      continue;
    }
    if (ch === '/') {
      const next = line[i + 1];
      if (next === '/') {
        out.push(' '.repeat(line.length - i));
        break;
      }
      if (next === '*' && blockComments) {
        state = 'block';
        openedHere = true;
        out.push('  ');
        i += 2;
        continue;
      }
      if (next !== '*' && failedRegexScans < MAX_FAILED_REGEX_SCANS_PER_LINE && regexMayStartAt(line, i)) {
        const end = regexEnd(line, i);
        if (end !== -1) {
          // Kept as code: a pattern is never a comment or a string, and keeping it cannot hide anything.
          out.push(line.slice(i, end));
          i = end;
          continue;
        }
        failedRegexScans++;
      }
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < line.length && line[j] !== ch) j += line[j] === '\\' ? 2 : 1;
      if (j >= line.length) {
        out.push(line.slice(i));
        if (ch === '`') state = 'template';
        break;
      }
      const text = line.slice(i, j + 1);
      literals.push({ text });
      out.push(text);
      i = j + 1;
      continue;
    }
    out.push(ch);
    i++;
  }
  return { code: out.join(''), literals, state, openedHere };
}

interface LexedFile {
  visible: LexedLine[];
  longLinesSkipped: number;
  /** True when a comment opened and never closed; the text after it was then read as code. */
  unclosedComment: boolean;
}

/**
 * Lexes a file line by line. A block comment that is still open at the end of the file is not a
 * comment in valid code (it is usually a slash-star inside something this lexer misread), so the
 * file is lexed again from that line with block comments read as code: nothing after it is hidden.
 */
function lexFile(lines: readonly string[]): LexedFile {
  const visible: LexedLine[] = new Array(lines.length);
  let longLinesSkipped = 0;
  let lastOpenLine = -1;
  let lastOpenLineStart: LexState = 'code';
  const pass = (from: number, startState: LexState, blockComments: boolean): LexState => {
    let state = startState;
    for (let i = from; i < lines.length; i++) {
      const line = lines[i] as string;
      if (line.length > MAX_LINE_CHARS) {
        if (blockComments) longLinesSkipped++;
        visible[i] = EMPTY_LINE;
        // A skipped line can end a comment or a template, never start one: a stray slash-star or
        // backtick in generated code must not hide the lines after it.
        if ((state === 'block' && line.includes('*/')) || (state === 'template' && line.includes('`'))) state = 'code';
        continue;
      }
      const lexed = lexLine(line, state, blockComments);
      if (lexed.openedHere) {
        lastOpenLine = i;
        lastOpenLineStart = state;
      }
      state = lexed.state;
      visible[i] = lexed;
    }
    return state;
  };
  if (pass(0, 'code', true) !== 'block' || lastOpenLine === -1) return { visible, longLinesSkipped, unclosedComment: false };
  // Re-read from the line where the unclosed comment began, this time reading slash-star as code.
  pass(lastOpenLine, lastOpenLineStart, false);
  return { visible, longLinesSkipped, unclosedComment: true };
}

/** The lines of the statement around `index`, approximated from line endings and bounded in size. */
function statementAround(lines: readonly LexedLine[], index: number): string {
  const at = (k: number) => (lines[k] as LexedLine).code;
  let budget = STATEMENT_MAX_CHARS - at(index).length;
  let start = index;
  for (let k = index - 1; k >= Math.max(0, index - STATEMENT_REACH); k--) {
    const line = at(k);
    const trimmed = line.trim();
    if (trimmed.endsWith(';') || trimmed.endsWith('}')) break;
    budget -= line.length + 1;
    if (budget < 0) break;
    start = k;
    if (trimmed.endsWith('{') || trimmed.endsWith('(')) break;
  }
  let end = index;
  if (!at(index).trim().endsWith(';')) {
    for (let k = index + 1; k <= Math.min(lines.length - 1, index + STATEMENT_REACH); k++) {
      const line = at(k);
      budget -= line.length + 1;
      if (budget < 0) break;
      end = k;
      if (line.trim().endsWith(';')) break;
    }
  }
  const parts: string[] = [];
  for (let k = start; k <= end; k++) parts.push(at(k));
  return parts.join('\n');
}

interface CallScan {
  /** False when the call's closing bracket was not found within the window. */
  closed: boolean;
  /** Arguments found (an empty last argument is not counted). */
  count: number;
  /** The third argument, trimmed, if there is one. */
  third: string | null;
  /** Characters read. */
  scanned: number;
}

/** Reads the arguments of a call whose opening bracket is just before `from`, without copying text. */
function scanCallArguments(text: string, from: number): CallScan {
  const limit = Math.min(text.length, from + CALL_MAX_CHARS);
  let depth = 0;
  let quote: string | null = null;
  let commas = 0;
  let argStart = from;
  let thirdStart = -1;
  let thirdEnd = -1;
  for (let i = from; i < limit; i++) {
    const ch = text[i] as string;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      depth++;
    } else if (ch === ')' || ch === '}' || ch === ']') {
      if (depth === 0) {
        if (commas === 2) thirdEnd = i;
        const lastIsEmpty = text.slice(argStart, i).trim() === '';
        const third = thirdStart !== -1 && thirdEnd !== -1 ? text.slice(thirdStart, thirdEnd).trim() : null;
        return { closed: true, count: commas + (lastIsEmpty ? 0 : 1), third: third || null, scanned: i - from + 1 };
      }
      depth--;
    } else if (ch === ',' && depth === 0) {
      if (commas === 2) thirdEnd = i;
      commas++;
      argStart = i + 1;
      if (commas === 2) thirdStart = i + 1;
    }
  }
  return { closed: false, count: 0, third: null, scanned: limit - from };
}

export interface CookieScan {
  hits: CookieRuleHit[];
  /** Lines skipped for being longer than MAX_LINE_CHARS. */
  longLinesSkipped: number;
  /** `.cookie(` calls whose end was not found within the limits, so whether they set httpOnly is not known. */
  callsNotRead: number;
  /** True when the work budget ran out and the rest of the file was not read. */
  outOfBudget: boolean;
  /** True when a comment never closed and the text after it was read as code. */
  unclosedComment: boolean;
}

/**
 * Finds the places in one file that the three rules match, stopping after `maxHits`.
 * `budget` is shared between the files of a review and is reduced as text is re-read.
 */
export function scanCookieRules(
  file: SourceFile,
  maxHits: number = MAX_OBSERVATIONS,
  budget: ScanBudget = newScanBudget(file.content.length),
): CookieScan {
  const lines = file.content.split(/\r\n|\r|\n/);
  budget.work += file.content.length + lines.length * LINE_OVERHEAD_CHARS;
  // No single file may use more than its share: the review stops at the first one that tries.
  const fileFloor = budget.remaining - (CALL_SCAN_FILE_BASE_CHARS + CALL_SCAN_PER_FILE_CHAR * file.content.length);
  const { visible, longLinesSkipped, unclosedComment } = lexFile(lines);

  const hits: CookieRuleHit[] = [];
  const seen = new Set<string>();
  const add = (index: number, rule: CookieRule) => {
    const id = `${index}:${rule}`;
    if (seen.has(id) || hits.length >= maxHits) return;
    seen.add(id);
    hits.push({ path: file.path, line: index + 1, rule, text: lines[index] ?? '' });
  };

  let outOfBudget = false;
  let callsNotRead = 0;
  scan: for (let i = 0; i < visible.length && hits.length < maxHits; i++) {
    const { code: line, literals } = visible[i] as LexedLine;
    if (!line.trim()) continue;

    // (a) a literal that builds a Set-Cookie value, in a statement with no HttpOnly.
    if (literals.length > 0) {
      let statement: string | null = null;
      let saysCookie = false;
      for (const literal of literals) {
        const inner = literal.text.slice(1, -1);
        if (!COOKIE_PAIR.test(inner)) continue;
        if (statement === null) {
          statement = statementAround(visible, i);
          budget.work += statement.length;
          // Nothing in a statement that mentions HttpOnly is flagged by this rule.
          if (HTTPONLY.test(statement)) break;
          saysCookie = SET_COOKIE.test(statement) || COOKIE_ATTRIBUTE_TEXT.test(statement);
        }
        if (saysCookie || COOKIE_PAIR_WITH_ATTRIBUTE.test(inner)) {
          add(i, 'set-cookie-literal');
          break;
        }
      }
    }

    // (b) .cookie(name, value[, options]) without httpOnly: true.
    if (line.includes('.cookie')) {
      // The line with the lines after it, built only if a call does not close on its own line.
      let text: string | null = null;
      for (const match of line.matchAll(COOKIE_CALL)) {
        if (budget.remaining <= 0 || budget.remaining <= fileFloor) {
          outOfBudget = true;
          break scan;
        }
        const from = match.index + match[0].length;
        let call = scanCallArguments(line, from);
        budget.remaining -= call.scanned;
        budget.work += call.scanned;
        if (!call.closed && from + call.scanned >= line.length && i + 1 < visible.length) {
          if (text === null) {
            const parts = [line];
            let room = CALL_MAX_CHARS;
            for (let k = i + 1; k <= Math.min(visible.length - 1, i + CALL_REACH) && room > 0; k++) {
              const next = (visible[k] as LexedLine).code.slice(0, room);
              parts.push(next);
              room -= next.length + 1;
            }
            text = parts.join('\n');
            budget.work += text.length;
          }
          call = scanCallArguments(text, from);
          budget.remaining -= call.scanned;
          budget.work += call.scanned;
        }
        if (!call.closed) {
          callsNotRead++;
          continue;
        }
        if (call.count < 2) continue;
        const options = call.count >= 3 ? call.third : null;
        if (options === null) {
          add(i, 'cookie-call');
        } else if (options.startsWith('{') && !HTTPONLY_TRUE.test(options) && !HTTPONLY_FALSE.test(options)) {
          add(i, 'cookie-call');
        }
      }
    }

    // (c) httpOnly explicitly turned off.
    if (HTTPONLY_FALSE.test(line)) add(i, 'httponly-false');
  }
  return { hits, longLinesSkipped, callsNotRead, outOfBudget, unclosedComment };
}

/** Finds the places in one file that the three rules match (at most MAX_OBSERVATIONS). */
export function findCookieRuleHits(file: SourceFile): CookieRuleHit[] {
  return scanCookieRules(file).hits;
}

function shortHash(text: string, length: number): string {
  return createHash('sha256').update(text).digest('hex').slice(0, length);
}

/** `<path>:<rule>:<hash of the normalized line>`, inside the key charset and length of the contract. */
export function observationKey(filePath: string, rule: CookieRule, lineText: string): string {
  const lineHash = shortHash(lineText.replace(/\s+/g, ' ').trim(), 12);
  const suffix = `:${rule}:${lineHash}`;
  const safePath = filePath.replace(/[^A-Za-z0-9_./-]/g, '_') || '_';
  const room = KEY_MAX - suffix.length - 4;
  if (safePath.length <= room) return `${safePath}${suffix}`;
  const tail = safePath.slice(safePath.length - (room - 9));
  return `${shortHash(filePath, 8)}_${tail}${suffix}`;
}

const RULE_TEXT: Record<CookieRule, { title: string; observed: (where: string) => string }> = {
  'set-cookie-literal': {
    title: 'Set-Cookie value built without HttpOnly (suspected from source)',
    observed: (where) => `${where} builds a Set-Cookie value, and its statement has no HttpOnly attribute.`,
  },
  'cookie-call': {
    title: 'Cookie set without httpOnly: true (suspected from source)',
    observed: (where) => `${where} calls .cookie() without an options object that sets httpOnly: true.`,
  },
  'httponly-false': {
    title: 'httpOnly explicitly set to false (suspected from source)',
    observed: (where) => `${where} sets httpOnly to false.`,
  },
};

const NOT_RUN = ' This is a suspicion from reading the source; the code was not run, so it is not an observed failure.';

/** Quoted text of a flagged line that says how a cookie is set, and holds no value. */
const COOKIE_WORD = /^(?:set-cookie|lax|strict|none|\/|\[redacted\])$/i;
const COOKIE_ATTRIBUTE_PART = /^(?:path|domain|expires|max-age|samesite|secure|httponly|partitioned|priority)(?:=.*)?$/i;
const COOKIE_PAIR_WITHOUT_VALUE = /^[A-Za-z0-9_.$\-{}]+=(?:\[redacted\]|\$\{[^{}]*\}|\.)*$/;
const LITERAL_IN_LINE = /(\.cookie\s{0,20}\(\s{0,20})?(?:"((?:\\.|[^"\\])*)("|$)|'((?:\\.|[^'\\])*)('|$)|`((?:\\.|[^`\\])*)(`|$))/g;

/**
 * Every flagged line sets a cookie, so any quoted text left in it may be the cookie's value in a
 * shape the shared redactor does not know. Only the cookie's name in `.cookie(name, ...)` and
 * text that describes the cookie are kept; the file and line lead to the rest.
 */
function hideOtherLiterals(line: string): { text: string; count: number } {
  let count = 0;
  const text = line.replace(LITERAL_IN_LINE, (whole, call: string | undefined, a?: string, _a?: string, b?: string, _b?: string, c?: string) => {
    const inner = (a ?? b ?? c ?? '').trim();
    const parts = inner.split(';').map((part) => part.trim());
    const describesCookie = COOKIE_WORD.test(inner) || parts.every((part) => part === '' || COOKIE_ATTRIBUTE_PART.test(part) || COOKIE_PAIR_WITHOUT_VALUE.test(part));
    if (call !== undefined || describesCookie || /^(?:\$\{[^{}]*\}\s*)+$/.test(inner)) return whole;
    count++;
    const q = whole[0] as string;
    return `${q}[redacted]${whole.length > 1 && whole.endsWith(q) ? q : ''}`;
  });
  return { text, count };
}

function toObservation(hit: CookieRuleHit, key: string): ObservationV1 {
  const filePath = plainText(hit.path);
  const where = `Line ${hit.line} of ${clipText(filePath, 300)}`;
  // The flagged line is repository text: hard-coded values in it are removed before it is kept.
  let hidden = 0;
  const redacted = redactWindow(hit.text.trim(), EXCERPT_MAX, (window) => {
    const known = redactText(window, 'source');
    const rest = hideOtherLiterals(known.text);
    hidden = rest.count;
    return { ...known, text: rest.text };
  });
  const excerpt = clipText(plainText(redacted.text), EXCERPT_MAX);
  return {
    key,
    title: RULE_TEXT[hit.rule].title,
    status: 'suspected',
    severity: 'low',
    expected: 'Cookies that can carry a session are set with the HttpOnly attribute.',
    observed: clipText(RULE_TEXT[hit.rule].observed(where) + NOT_RUN, 1000),
    location: { type: 'source', path: clipText(filePath, 400), line_start: hit.line, line_end: hit.line },
    remediation:
      'If this cookie identifies a session, add HttpOnly, for example "Set-Cookie: sid=<id>; Path=/; HttpOnly; SameSite=Lax" ' +
      'or { httpOnly: true, sameSite: "lax" } in the cookie options. Then run the session-cookie check to confirm it.',
    evidence: [
      {
        type: 'source_excerpt',
        summary: clipText(`${filePath}, line ${hit.line}`, 500),
        data: { path: clipText(filePath, 400), line: hit.line, text: excerpt },
        redactions: [...redacted.redactions, ...(hidden > 0 ? [`${hidden} other quoted value${hidden === 1 ? '' : 's'} in the line`] : [])],
      },
    ],
  };
}

export interface CookieFlagsSourceOptions {
  /** The job was stopped: the returned promise rejects with the signal's reason. */
  signal?: AbortSignal;
  /**
   * Milliseconds this check has left. At 0 it reads no further file and reports what it found in
   * the ones it did read, with the others named as not reviewed.
   */
  leftMs?: () => number;
  /** Paths the snapshot reader left out (too large, binary, over the source budget). */
  omitted?: ReadonlyArray<{ path: string; reason?: string }>;
  /** Characters of call arguments that may be read across all files. Default: see CALL_SCAN_BASE_CHARS. */
  callScanChars?: number;
}

function pause(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function cookieFlagsSourceResult(files: readonly SourceFile[], options: CookieFlagsSourceOptions = {}): Promise<CheckResultV1> {
  const started = performance.now();
  const check = CHECK_COOKIE_FLAGS_SOURCE;
  const { signal } = options;
  const throwIfAborted = () => {
    if (signal?.aborted) throw signal.reason ?? new DOMException('The review was aborted.', 'AbortError');
  };
  const timeIsUp = () => (options.leftMs?.() ?? 1) <= 0;
  throwIfAborted();
  const sources = files.filter((file) => isSourceCodePath(file.path));
  const omitted = options.omitted ?? [];
  const omittedSources = omitted.filter((entry) => isSourceCodePath(entry.path) && !isExportIgnore(entry)).length;
  const sourceBudgetReached = omitted.some((entry) => entry.reason?.startsWith('source budget reached'));
  if (sources.length === 0) {
    const none = omittedSources === 0;
    return noVerdictResult(
      check,
      KIND,
      none ? 'unsupported' : 'error',
      none ? 'No JavaScript or TypeScript files were found, so the source was not reviewed.' : 'The source review did not run.',
      none
        ? `This check reads ${SOURCE_EXTENSIONS.join(', ')} files, and the snapshot has none.`
        : `All ${omittedSources} JavaScript/TypeScript file(s) found were left out when the snapshot was read (for example because they are too large), so none was reviewed.`,
      elapsedMs(started),
    );
  }

  const budget = newScanBudget(sources.reduce((sum, file) => sum + file.content.length, 0), options.callScanChars);
  const hits: CookieRuleHit[] = [];
  let longLines = 0;
  let filesWithLongLines = 0;
  let unclosedCommentFiles = 0;
  let callsNotRead = 0;
  let filesWithCallsNotRead = 0;
  let filesRead = 0;
  let outOfBudget = false;
  let outOfTime = false;
  let pausedAt = 0;
  /** Files not read, or read only in part (a skipped long line, a call too long to read, a stop inside the file). */
  const unreviewed: string[] = [];
  let capReached = false;
  let next = 0;
  for (; next < sources.length; next++) {
    if (hits.length >= MAX_OBSERVATIONS || outOfBudget) break;
    const file = sources[next] as SourceFile;
    if (budget.work - pausedAt >= YIELD_EVERY_CHARS) {
      pausedAt = budget.work;
      await pause();
      throwIfAborted();
    }
    // Asked here and not learned from a timer, which cannot fire while files are being read.
    if (timeIsUp()) {
      outOfTime = true;
      break;
    }
    const scan = scanCookieRules(file, MAX_OBSERVATIONS - hits.length, budget);
    hits.push(...scan.hits);
    if (scan.longLinesSkipped > 0) filesWithLongLines++;
    longLines += scan.longLinesSkipped;
    if (scan.unclosedComment) unclosedCommentFiles++;
    if (scan.callsNotRead > 0) filesWithCallsNotRead++;
    callsNotRead += scan.callsNotRead;
    if (scan.outOfBudget) outOfBudget = true;
    else filesRead++;
    // The scan of a file stops at the report cap, so a file that reached it may have more.
    if (hits.length >= MAX_OBSERVATIONS) capReached = true;
    if (scan.longLinesSkipped > 0 || scan.callsNotRead > 0 || scan.outOfBudget || hits.length >= MAX_OBSERVATIONS) unreviewed.push(file.path);
  }
  for (; next < sources.length; next++) unreviewed.push((sources[next] as SourceFile).path);
  throwIfAborted();
  const left = omittedCoverage(omitted, isSourceCodePath, isSourceCodePath);
  // A report cap is not tied to the files listed: what it hid is unknown.
  const coverage = sourceCoverage([...unreviewed, ...left.paths], left.indeterminate || capReached);
  const notFullyRead = sources.length - filesRead;

  // What the reader should know about what was not read. Every limit that hid text is named.
  const limits: string[] = [];
  if (longLines > 0) {
    limits.push(`${longLines} line(s) longer than ${MAX_LINE_CHARS} characters in ${filesWithLongLines} file(s) were skipped.`);
  }
  if (callsNotRead > 0) {
    limits.push(`${callsNotRead} .cookie() call(s) in ${filesWithCallsNotRead} file(s) were not judged, because their end was not found within ${CALL_REACH} lines and ${CALL_MAX_CHARS} characters.`);
  }
  if (unclosedCommentFiles > 0) {
    limits.push(`${unclosedCommentFiles} file(s) had a comment that never closes; the text after it was read as code.`);
  }
  if (omittedSources > 0) {
    limits.push(`${omittedSources} JavaScript/TypeScript file(s) were left out when the snapshot was read (for example because they are too large) and were not reviewed.`);
  }
  if (sourceBudgetReached) limits.push('The snapshot is larger than the source budget, so some of its files were not read.');
  if (omitted.some(isExportIgnore)) limits.push(EXPORT_IGNORE_NOTE);
  const limitNote = limits.length > 0 ? ` ${limits.join(' ')}` : '';

  if (hits.length === 0) {
    if (outOfTime) {
      return noVerdictResult(
        check,
        KIND,
        'error',
        'The time for this check ran out, so it has no verdict.',
        `${notFullyRead} of ${sources.length} JavaScript/TypeScript file(s) were not read in the time this check had, so no conclusion was drawn. ` +
          'The operator of the lab can give jobs more time with LAB_JOB_TIMEOUT_MS.',
        elapsedMs(started),
      );
    }
    if (outOfBudget) {
      // No suspicion and an unfinished read is not "nothing flagged".
      return noVerdictResult(
        check,
        KIND,
        'error',
        'The source review did not finish.',
        `The source needed more reading than this check allows, so ${notFullyRead} of ${sources.length} JavaScript/TypeScript file(s) were not fully read and no conclusion was drawn.`,
        elapsedMs(started),
      );
    }
    return {
      check: { id: check.id, version: check.version },
      kind: KIND,
      outcome: 'nothing_flagged',
      summary: clipText(
        `Read ${sources.length} JavaScript/TypeScript file(s); no cookie was found being set without HttpOnly. The code was not run, and cookies set in unusual ways can be missed.${limitNote}`,
        1000,
      ),
      reason: null,
      observations: [],
      duration_ms: elapsedMs(started),
      coverage,
    };
  }

  const observations: ObservationV1[] = [];
  const keys = new Set<string>();
  for (const hit of hits) {
    const base = observationKey(hit.path, hit.rule, hit.text);
    let key = base;
    for (let n = 2; keys.has(key); n++) key = `${base}-${n}`;
    keys.add(key);
    observations.push(toObservation(hit, key));
  }
  const stopped = hits.length >= MAX_OBSERVATIONS;
  const count = stopped || outOfBudget || outOfTime ? `at least ${hits.length}` : String(hits.length);
  let shown = '';
  if (stopped) {
    shown = ` (the review stopped after the first ${MAX_OBSERVATIONS}${notFullyRead > 0 ? `, and ${notFullyRead} file(s) were not read` : ''})`;
  } else if (outOfBudget) {
    shown = ` (the review stopped early because the source needed more reading than this check allows; ${notFullyRead} of ${sources.length} file(s) were not fully read)`;
  } else if (outOfTime) {
    shown = ` (the time for this check ran out, and ${notFullyRead} of ${sources.length} file(s) were not read)`;
  }
  return {
    check: { id: check.id, version: check.version },
    kind: KIND,
    outcome: 'flagged',
    summary: clipText(
      `Reading the source suggests ${count} place(s) where a cookie may be set without HttpOnly${shown}. These are suspicions, not observed failures.${limitNote}`,
      1000,
    ),
    reason: null,
    observations,
    duration_ms: elapsedMs(started),
    coverage,
  };
}
