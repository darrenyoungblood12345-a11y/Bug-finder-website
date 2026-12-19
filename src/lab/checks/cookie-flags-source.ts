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

function isCommentOnly(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('*/');
}

const STRING_LITERAL = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
/** `name=value; Path=/`-style text: a cookie pair followed by a cookie attribute. */
const COOKIE_PAIR_WITH_ATTRIBUTE = /^\s*[A-Za-z0-9_.$\-{}]+=[^;]*;\s*(?:path|domain|expires|max-age|samesite|secure|httponly|partitioned)\b/i;
const COOKIE_PAIR = /^\s*[A-Za-z0-9_.$\-{}]+=/;
const SET_COOKIE = /set-cookie/i;
const COOKIE_ATTRIBUTE_TEXT = /['"`]\s*;\s*(?:path|domain|expires|max-age|samesite|secure)\b/i;
const HTTPONLY = /httponly/i;
const HTTPONLY_TRUE = /\bhttpOnly['"]?\s*:\s*true\b/i;
const HTTPONLY_FALSE = /\bhttp_?only['"]?\s*[:=]\s*false\b/i;
const COOKIE_CALL = /\.cookie\s*\(/g;

/** The lines of the statement around `index`, approximated from line endings. */
function statementAround(lines: readonly string[], index: number): string {
  let start = index;
  for (let k = index - 1; k >= Math.max(0, index - STATEMENT_REACH); k--) {
    const trimmed = (lines[k] ?? '').trim();
    if (trimmed.endsWith(';') || trimmed.endsWith('}')) break;
    start = k;
    if (trimmed.endsWith('{') || trimmed.endsWith('(')) break;
  }
  let end = index;
  if (!(lines[index] ?? '').trim().endsWith(';')) {
    for (let k = index + 1; k <= Math.min(lines.length - 1, index + STATEMENT_REACH); k++) {
      end = k;
      if ((lines[k] ?? '').trim().endsWith(';')) break;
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

/** Finds the places in one file that the three rules match. */
export function findCookieRuleHits(file: SourceFile): CookieRuleHit[] {
  const lines = file.content.split(/\r?\n/);
  const visible = lines.map((line) => (isCommentOnly(line) ? '' : line));
  const hits: CookieRuleHit[] = [];
  const seen = new Set<string>();
  const add = (index: number, rule: CookieRule) => {
    const id = `${index}:${rule}`;
    if (seen.has(id)) return;
    seen.add(id);
    hits.push({ path: file.path, line: index + 1, rule, text: lines[index] ?? '' });
  };

  for (let i = 0; i < visible.length; i++) {
    const line = visible[i] as string;
    if (!line.trim()) continue;

    // (a) a literal that builds a Set-Cookie value, in a statement with no HttpOnly.
    for (const match of line.matchAll(STRING_LITERAL)) {
      const inner = match[0].slice(1, -1);
      let cookieLike = COOKIE_PAIR_WITH_ATTRIBUTE.test(inner);
      if (!cookieLike && COOKIE_PAIR.test(inner)) {
        const outside = line.slice(0, match.index) + line.slice(match.index + match[0].length);
        const statement = statementAround(visible, i);
        cookieLike = SET_COOKIE.test(outside) || SET_COOKIE.test(statement) || COOKIE_ATTRIBUTE_TEXT.test(outside);
      }
      if (cookieLike && !HTTPONLY.test(statementAround(visible, i))) {
        add(i, 'set-cookie-literal');
        break;
      }
    }

    // (b) .cookie(name, value[, options]) without httpOnly: true.
    for (const match of line.matchAll(COOKIE_CALL)) {
      const after = [line.slice(match.index + match[0].length), ...visible.slice(i + 1, i + 1 + CALL_REACH)].join('\n');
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
  }
  return hits;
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

  const hits = sources.flatMap(findCookieRuleHits);
  if (hits.length === 0) {
    return {
      check: { id: check.id, version: check.version },
      kind: KIND,
      outcome: 'nothing_flagged',
      summary: `Read ${sources.length} JavaScript/TypeScript file(s); no cookie was found being set without HttpOnly. The code was not run, and cookies set in unusual ways can be missed.`,
      reason: null,
      observations: [],
      duration_ms: elapsedMs(started),
    };
  }

  const observations: ObservationV1[] = [];
  const keys = new Set<string>();
  for (const hit of hits.slice(0, MAX_OBSERVATIONS)) {
    const base = observationKey(hit.path, hit.rule, hit.text);
    let key = base;
    for (let n = 2; keys.has(key); n++) key = `${base}-${n}`;
    keys.add(key);
    observations.push(toObservation(hit, key));
  }
  const shown = hits.length > MAX_OBSERVATIONS ? ` (the first ${MAX_OBSERVATIONS} of ${hits.length} are listed)` : '';
  return {
    check: { id: check.id, version: check.version },
    kind: KIND,
    outcome: 'flagged',
    summary: `Reading the source suggests ${hits.length} place(s) where a cookie may be set without HttpOnly${shown}. These are suspicions, not observed failures.`,
    reason: null,
    observations,
    duration_ms: elapsedMs(started),
  };
}
