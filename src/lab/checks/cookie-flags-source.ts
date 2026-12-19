import { createHash } from 'node:crypto';
import { CHECK_COOKIE_FLAGS_SOURCE } from '../../checks/catalog.ts';
import type { CheckResultV1, ObservationV1 } from '../contract.ts';
import type { SourceFile } from '../ports.ts';
import { clipText, elapsedMs, noVerdictResult } from './common.ts';

const KIND = 'source_review' as const;
const SOURCE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'];
const MAX_OBSERVATIONS = 25;
/** Lines looked at on each side of a hit when finding the statement it belongs to. */
const STATEMENT_REACH = 4;
const CALL_REACH = 8;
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

/** A doc-comment continuation line (one starting with an asterisk). Other comments are removed by lexLine. */
function isCommentContinuation(line: string): boolean {
  return line.trimStart().startsWith('*');
}

// Limits that keep the scan linear in the size of the source, whatever it contains.
/** Longer lines (minified or generated code) are skipped and counted. */
export const MAX_LINE_CHARS = 2_000;
/** String literals and `.cookie(` calls examined on one line. */
const MAX_MATCHES_PER_LINE = 20;
/** String literals and `.cookie(` calls examined in one file; the rest of the file is not read. */
const MAX_MATCHES_PER_FILE = 2_000;
/** Characters of a statement looked at around a hit. */
const STATEMENT_MAX_CHARS = 4_000;
/** Characters after `.cookie(` looked at to find its arguments. */
const CALL_MAX_CHARS = 2_000;

/** `name=value; Path=/`-style text: a cookie pair followed by a cookie attribute. */
const COOKIE_PAIR_WITH_ATTRIBUTE = /^\s*[A-Za-z0-9_.$\-{}]+=[^;]*;\s*(?:path|domain|expires|max-age|samesite|secure|httponly|partitioned)\b/i;
const COOKIE_PAIR = /^\s*[A-Za-z0-9_.$\-{}]+=/;
const SET_COOKIE = /set-cookie/i;
const COOKIE_ATTRIBUTE_TEXT = /['"`]\s*;\s*(?:path|domain|expires|max-age|samesite|secure)\b/i;
const HTTPONLY = /httponly/i;
const HTTPONLY_TRUE = /\bhttpOnly['"]?\s*:\s*true\b/i;
const HTTPONLY_FALSE = /\bhttp_?only['"]?\s*[:=]\s*false\b/i;
const COOKIE_CALL = /\.cookie\s*\(/g;

interface StringLiteral {
  /** Index of the opening quote in the line. */
  index: number;
  /** The literal with its quotes. */
  text: string;
}

interface LexedLine {
  /** The line with comments replaced by spaces (same length as the line). */
  code: string;
  literals: StringLiteral[];
  /** Whether a block comment is still open at the end of the line. */
  inBlockComment: boolean;
}

const EMPTY_LINE: LexedLine = { code: '', literals: [], inBlockComment: false };

/**
 * One pass over a line: finds string literals and blanks out comments. Linear in the line length.
 * A string left open at the end of the line ends the scan of that line.
 */
function lexLine(line: string, inBlockComment: boolean): LexedLine {
  if (!inBlockComment && !/['"`/]/.test(line)) return { code: line, literals: [], inBlockComment: false };
  const out: string[] = [];
  const literals: StringLiteral[] = [];
  let open = inBlockComment;
  let i = 0;
  while (i < line.length) {
    const ch = line[i] as string;
    if (open) {
      const close = line.indexOf('*/', i);
      const stop = close === -1 ? line.length : close + 2;
      out.push(' '.repeat(stop - i));
      i = stop;
      if (close !== -1) open = false;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      out.push(' '.repeat(line.length - i));
      break;
    }
    if (ch === '/' && line[i + 1] === '*') {
      open = true;
      out.push('  ');
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < line.length && line[j] !== ch) j += line[j] === '\\' ? 2 : 1;
      if (j >= line.length) {
        out.push(line.slice(i));
        break;
      }
      const text = line.slice(i, j + 1);
      literals.push({ index: i, text });
      out.push(text);
      i = j + 1;
      continue;
    }
    out.push(ch);
    i++;
  }
  return { code: out.join(''), literals, inBlockComment: open };
}

/** The lines of the statement around `index`, approximated from line endings and bounded in size. */
function statementAround(lines: readonly string[], index: number): string {
  let budget = STATEMENT_MAX_CHARS - (lines[index] ?? '').length;
  let start = index;
  for (let k = index - 1; k >= Math.max(0, index - STATEMENT_REACH); k--) {
    const line = lines[k] ?? '';
    const trimmed = line.trim();
    if (trimmed.endsWith(';') || trimmed.endsWith('}')) break;
    budget -= line.length + 1;
    if (budget < 0) break;
    start = k;
    if (trimmed.endsWith('{') || trimmed.endsWith('(')) break;
  }
  let end = index;
  if (!(lines[index] ?? '').trim().endsWith(';')) {
    for (let k = index + 1; k <= Math.min(lines.length - 1, index + STATEMENT_REACH); k++) {
      const line = lines[k] ?? '';
      budget -= line.length + 1;
      if (budget < 0) break;
      end = k;
      if (line.trim().endsWith(';')) break;
    }
  }
  return lines.slice(start, end + 1).join('\n');
}

/** Splits the argument text of a call at top-level commas. Returns null if the call is not closed. */
function callArguments(text: string): string[] | null {
  const args: string[] = [];
  let depth = 0;
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote) {
      current += ch;
      if (ch === '\\') {
        current += text[i + 1] ?? '';
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    if (ch === ')' || ch === '}' || ch === ']') {
      if (depth === 0) {
        if (current.trim()) args.push(current.trim());
        return args;
      }
      depth--;
    }
    if (ch === ',' && depth === 0) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  return null;
}

export interface CookieScan {
  hits: CookieRuleHit[];
  /** Lines skipped for being longer than MAX_LINE_CHARS. */
  longLinesSkipped: number;
  /** True when the file had too many matches and its remainder was not read. */
  truncated: boolean;
}

/** Finds the places in one file that the three rules match, stopping after `maxHits`. */
export function scanCookieRules(file: SourceFile, maxHits: number = MAX_OBSERVATIONS): CookieScan {
  const lines = file.content.split(/\r?\n/);
  let longLinesSkipped = 0;
  let inBlock = false;
  const visible = lines.map((line): LexedLine => {
    if (line.length > MAX_LINE_CHARS) {
      longLinesSkipped++;
      return EMPTY_LINE;
    }
    const wasInBlock = inBlock;
    const lexed = lexLine(line, inBlock);
    inBlock = lexed.inBlockComment;
    if (!wasInBlock && isCommentContinuation(line)) return EMPTY_LINE;
    return lexed;
  });
  const codeLines = visible.map((v) => v.code);

  const hits: CookieRuleHit[] = [];
  const seen = new Set<string>();
  const add = (index: number, rule: CookieRule) => {
    const id = `${index}:${rule}`;
    if (seen.has(id) || hits.length >= maxHits) return;
    seen.add(id);
    hits.push({ path: file.path, line: index + 1, rule, text: lines[index] ?? '' });
  };

  let examined = 0;
  let truncated = false;
  for (let i = 0; i < visible.length && hits.length < maxHits; i++) {
    const { code: line, literals } = visible[i] as LexedLine;
    if (!line.trim()) continue;
    let statement: string | null = null;
    const statementOf = () => (statement ??= statementAround(codeLines, i));

    // (a) a literal that builds a Set-Cookie value, in a statement with no HttpOnly.
    let onLine = 0;
    for (const literal of literals) {
      if (onLine >= MAX_MATCHES_PER_LINE || examined >= MAX_MATCHES_PER_FILE) break;
      onLine++;
      examined++;
      const inner = literal.text.slice(1, -1);
      let cookieLike = COOKIE_PAIR_WITH_ATTRIBUTE.test(inner);
      if (!cookieLike && COOKIE_PAIR.test(inner)) {
        const outside = line.slice(0, literal.index) + line.slice(literal.index + literal.text.length);
        cookieLike = SET_COOKIE.test(outside) || SET_COOKIE.test(statementOf()) || COOKIE_ATTRIBUTE_TEXT.test(outside);
      }
      if (cookieLike && !HTTPONLY.test(statementOf())) {
        add(i, 'set-cookie-literal');
        break;
      }
    }

    // (b) .cookie(name, value[, options]) without httpOnly: true.
    onLine = 0;
    let following: string | null = null;
    for (const match of line.matchAll(COOKIE_CALL)) {
      if (onLine >= MAX_MATCHES_PER_LINE || examined >= MAX_MATCHES_PER_FILE) break;
      onLine++;
      examined++;
      following ??= codeLines
        .slice(i + 1, i + 1 + CALL_REACH)
        .map((l) => l.slice(0, CALL_MAX_CHARS))
        .join('\n')
        .slice(0, CALL_MAX_CHARS);
      const from = match.index + match[0].length;
      const after = `${line.slice(from, from + CALL_MAX_CHARS)}\n${following}`.slice(0, CALL_MAX_CHARS);
      const args = callArguments(after);
      if (!args || args.length < 2) continue;
      const options = args[2];
      if (options === undefined) {
        add(i, 'cookie-call');
      } else if (options.startsWith('{') && !HTTPONLY_TRUE.test(options) && !HTTPONLY_FALSE.test(options)) {
        add(i, 'cookie-call');
      }
    }

    // (c) httpOnly explicitly turned off.
    if (HTTPONLY_FALSE.test(line)) add(i, 'httponly-false');

    if (examined >= MAX_MATCHES_PER_FILE) {
      truncated = i < visible.length - 1;
      break;
    }
  }
  return { hits, longLinesSkipped, truncated };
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

function toObservation(hit: CookieRuleHit, key: string): ObservationV1 {
  const where = `Line ${hit.line} of ${clipText(hit.path, 300)}`;
  const excerpt = clipText(hit.text.trim(), EXCERPT_MAX);
  return {
    key,
    title: RULE_TEXT[hit.rule].title,
    status: 'suspected',
    severity: 'low',
    expected: 'Cookies that can carry a session are set with the HttpOnly attribute.',
    observed: clipText(RULE_TEXT[hit.rule].observed(where) + NOT_RUN, 1000),
    location: { type: 'source', path: clipText(hit.path, 400), line_start: hit.line, line_end: hit.line },
    remediation:
      'If this cookie identifies a session, add HttpOnly, for example "Set-Cookie: sid=<id>; Path=/; HttpOnly; SameSite=Lax" ' +
      'or { httpOnly: true, sameSite: "lax" } in the cookie options. Then run the session-cookie check to confirm it.',
    evidence: [
      {
        type: 'source_excerpt',
        summary: clipText(`${hit.path}, line ${hit.line}`, 500),
        data: { path: clipText(hit.path, 400), line: hit.line, text: excerpt },
        redactions: [],
      },
    ],
  };
}

export function cookieFlagsSourceResult(files: readonly SourceFile[]): CheckResultV1 {
  const started = performance.now();
  const check = CHECK_COOKIE_FLAGS_SOURCE;
  const sources = files.filter((file) => isSourceCodePath(file.path));
  if (sources.length === 0) {
    return noVerdictResult(
      check,
      KIND,
      'unsupported',
      'No JavaScript or TypeScript files were found, so the source was not reviewed.',
      `This check reads ${SOURCE_EXTENSIONS.join(', ')} files, and the snapshot has none.`,
      elapsedMs(started),
    );
  }

  const hits: CookieRuleHit[] = [];
  let longLines = 0;
  let filesWithLongLines = 0;
  let truncatedFiles = 0;
  let unreadFiles = 0;
  for (const file of sources) {
    if (hits.length >= MAX_OBSERVATIONS) {
      unreadFiles++;
      continue;
    }
    const scan = scanCookieRules(file, MAX_OBSERVATIONS - hits.length);
    hits.push(...scan.hits);
    if (scan.longLinesSkipped > 0) filesWithLongLines++;
    longLines += scan.longLinesSkipped;
    if (scan.truncated) truncatedFiles++;
  }
  const limits: string[] = [];
  if (longLines > 0) {
    limits.push(`${longLines} line(s) longer than ${MAX_LINE_CHARS} characters in ${filesWithLongLines} file(s) were skipped.`);
  }
  if (truncatedFiles > 0) limits.push(`${truncatedFiles} file(s) had too many matches and were only partly read.`);
  const limitNote = limits.length > 0 ? ` ${limits.join(' ')}` : '';

  if (hits.length === 0) {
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
  const count = stopped ? `at least ${hits.length}` : String(hits.length);
  const shown = stopped
    ? ` (the review stopped after the first ${MAX_OBSERVATIONS}${unreadFiles > 0 ? `, and ${unreadFiles} file(s) were not read` : ''})`
    : '';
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
  };
}
