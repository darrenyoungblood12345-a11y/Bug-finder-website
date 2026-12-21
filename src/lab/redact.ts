/**
 * One conservative redactor for every piece of application output or repository source that a
 * check copies into a result (reasons, summaries, observation text, evidence). Results are stored
 * by the website for as long as the project exists, so a secret that a private app prints or a
 * repository hard-codes must not travel with them.
 *
 * It errs towards removing too much: a removed value is replaced by a bracketed marker and the
 * kind of thing removed is counted, never shown. It is a safety net, not a guarantee: checks
 * still prefer a file and line, or a count, to raw text wherever the text adds nothing.
 *
 * Two modes:
 *  - `output` (application output, model prose): any value after a secret-like name is removed.
 *  - `source` (a line of code): only literal values (strings, numbers) after a secret-like name
 *    are removed, because an unquoted value there is an expression such as
 *    `process.env.SECRET` or `req.body.password`, not the secret itself.
 */

export type RedactionMode = 'output' | 'source';

export interface Redacted {
  text: string;
  /** What was removed, by kind, e.g. "2 values of secret-like names". Never the removed text. */
  redactions: string[];
  /** The removed values themselves, so other text derived from the same input can be scrubbed. Never stored. */
  removed: string[];
}

const MARK = '[redacted]';

type Kind = 'private_key' | 'url_credentials' | 'auth_scheme' | 'known_token' | 'named_value' | 'cookie_value' | 'token_like' | 'email';

const KIND_TEXT: Record<Kind, [string, string]> = {
  private_key: ['private key block', 'private key blocks'],
  url_credentials: ['credential in a URL', 'credentials in URLs'],
  auth_scheme: ['authorization value', 'authorization values'],
  known_token: ['token in a known format', 'tokens in a known format'],
  named_value: ['value of a secret-like name', 'values of secret-like names'],
  cookie_value: ['cookie value', 'cookie values'],
  token_like: ['long token-like string', 'long token-like strings'],
  email: ['email address', 'email addresses'],
};

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
/** `scheme://userinfo@`: whatever is before the `@` is a user name, a password or a token. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{0,20}:\/\/)([^\s/@'"`]+)@/gi;
const AUTH_SCHEME = /\b(Bearer|Basic|Digest|Token)(\s+)([A-Za-z0-9._~+/-]{6,}=*)/g;
const KNOWN_TOKENS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
];
/** Names whose value is treated as a secret. Matched anywhere in a name: `dbPassword`, `API_KEY`, `x-auth-token`. */
const SECRET_NAME =
  '[A-Za-z0-9_.-]{0,40}(?:passw(?:or)?d|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|session|signature|salt|dsn|conn(?:ection)?[_-]?str)[A-Za-z0-9_.-]{0,40}';
/** A value: a quoted literal (possibly cut off at the end of the text) or a bare word. */
const VALUE = '"(?:\\\\.|[^"\\\\])*(?:"|$)|\'(?:\\\\.|[^\'\\\\])*(?:\'|$)|`(?:\\\\.|[^`\\\\])*(?:`|$)|[^\\s,;&)}\\]\'"`]+';
const NAMED_VALUE = new RegExp(`(["'\`]?)\\b(${SECRET_NAME})\\1(\\s*(?:=>|=|:)\\s*)(${VALUE})`, 'gi');
/** A secret-like name assigned in code, with the rest of its statement on the line. */
const SOURCE_ASSIGNMENT = new RegExp(`((["'\`]?)\\b${SECRET_NAME}\\2\\s*(?:=>|=|:)(?!=))([^;\\n]*)`, 'gi');
/** `Cookie:` and `Set-Cookie:` headers, in logs or as an object key in code. */
const COOKIE_HEADER = /\b((?:set-)?cookie)(['"]?\s*:\s*)([^\r\n]*)/gi;
/** A string literal that starts like a Set-Cookie value: `name=value; Path=/`. */
const STRING_LITERAL = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
const COOKIE_PAIR_IN_LITERAL = /^(\s*[A-Za-z0-9_.!#$%&*+^|~{}-]+=)([^;]*)(?=;\s*(?:path|domain|expires|max-age|samesite|secure|httponly|partitioned|priority)\b)/i;
/** `.cookie(name, "literal value"`: the literal is a cookie value written into the code. */
const COOKIE_CALL_VALUE = /(\.cookie\s*\(\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[A-Za-z0-9_.$]+)\s*,\s*)(["'`])((?:\\.|(?!\2)[^\\])*)\2/g;
const COOKIE_ATTRIBUTES = new Set(['path', 'domain', 'expires', 'max-age', 'samesite', 'secure', 'httponly', 'partitioned', 'priority']);
const TOKEN_LIKE = /[A-Za-z0-9+/_=-]{24,}/g;
// Bounded repetitions keep these linear on long runs of name characters.
const EMAIL = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,24}\b/g;
const KEPT_WORDS = new Set(['true', 'false', 'null', 'undefined', 'none', 'nil', '']);

/** A template literal made only of `${...}` placeholders and spaces carries no literal value. */
function onlyPlaceholders(text: string): boolean {
  return text.replace(/\$\{[^}]*\}/g, '').trim() === '';
}

function isTokenLike(text: string): boolean {
  if (/^[0-9a-f]{32,}$/i.test(text)) return true;
  // Random tokens mix cases and digits; words, paths and constant names rarely do all three.
  return /[a-z]/.test(text) && /[A-Z]/.test(text) && /[0-9]/.test(text);
}

/** Removes cookie values from a `name=value; attr=x` list, keeping names, attributes and placeholders. */
function redactCookieList(list: string, found: (value: string) => void): string {
  return list.replace(/([A-Za-z0-9_.!#$%&*+^|~-]+)(\s*=\s*)([^;,\s'"`]*(?:\$\{[^}]*\}[^;,\s'"`]*)*)/g, (whole, name: string, eq: string, value: string) => {
    if (!value || value === MARK || COOKIE_ATTRIBUTES.has(name.toLowerCase()) || onlyPlaceholders(value)) return whole;
    found(value);
    return `${name}${eq}${MARK}`;
  });
}

export function redactText(input: string, mode: RedactionMode = 'output'): Redacted {
  const counts = new Map<Kind, number>();
  const removed: string[] = [];
  const note = (kind: Kind, value: string) => {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (value) removed.push(value);
  };
  let text = input;

  text = text.replace(PRIVATE_KEY, (whole) => {
    note('private_key', whole);
    return '[redacted private key]';
  });
  text = text.replace(URL_CREDENTIALS, (_whole, scheme: string, userinfo: string) => {
    note('url_credentials', userinfo);
    return `${scheme}${MARK}@`;
  });
  text = text.replace(COOKIE_HEADER, (whole, name: string, sep: string, rest: string) => {
    let changed = false;
    const list = redactCookieList(rest, (value) => {
      changed = true;
      note('cookie_value', value);
    });
    return changed ? `${name}${sep}${list}` : whole;
  });
  text = text.replace(AUTH_SCHEME, (_whole, scheme: string, space: string, value: string) => {
    note('auth_scheme', value);
    return `${scheme}${space}${MARK}`;
  });
  for (const pattern of KNOWN_TOKENS) {
    text = text.replace(pattern, (whole) => {
      note('known_token', whole);
      return MARK;
    });
  }
  if (mode === 'source') {
    // In code the value after a secret-like name is an expression. Any literal in it, up to the
    // end of the statement, may be the secret: `SECRET = process.env.SECRET || 'dev-secret'`.
    text = text.replace(SOURCE_ASSIGNMENT, (_whole, head: string, _quote: string, rest: string) => {
      const literals = rest.replace(STRING_LITERAL, (lit, q: string, inner: string) => {
        if (inner.startsWith('[') || KEPT_WORDS.has(inner.trim().toLowerCase()) || (q === '`' && onlyPlaceholders(inner))) return lit;
        note('named_value', inner);
        return `${q}${MARK}${q}`;
      });
      const numbers = literals.replace(/^(\s*)(-?[0-9][0-9A-Za-z_.]*)/, (_n, space: string, value: string) => {
        note('named_value', value);
        return `${space}${MARK}`;
      });
      return `${head}${numbers}`;
    });
  } else {
    text = text.replace(NAMED_VALUE, (whole, quote: string, name: string, sep: string, value: string, offset: number, all: string) => {
      const first = value[0] ?? '';
      const quoted = first === '"' || first === "'" || first === '`';
      const inner = quoted ? value.slice(1, value.length > 1 && value.endsWith(first) ? -1 : undefined) : value;
      if (inner.startsWith('[') || KEPT_WORDS.has(inner.trim().toLowerCase())) return whole;
      // `Authorization: Bearer [redacted]`: the scheme is not the secret, and its value is already gone.
      if (!quoted && all.startsWith(` ${MARK}`, offset + whole.length)) return whole;
      note('named_value', inner);
      return `${quote}${name}${quote}${sep}${quoted ? `${first}${MARK}${first}` : MARK}`;
    });
  }
  text = text.replace(STRING_LITERAL, (whole, q: string, inner: string) => {
    const match = COOKIE_PAIR_IN_LITERAL.exec(inner);
    if (!match) return whole;
    const value = match[2] ?? '';
    if (!value.trim() || value === MARK || onlyPlaceholders(value)) return whole;
    note('cookie_value', value);
    return `${q}${match[1]}${MARK}${inner.slice((match[1] ?? '').length + value.length)}${q}`;
  });
  text = text.replace(COOKIE_CALL_VALUE, (whole, head: string, q: string, value: string) => {
    if (!value || value === MARK || (q === '`' && onlyPlaceholders(value))) return whole;
    note('cookie_value', value);
    return `${head}${q}${MARK}${q}`;
  });
  text = text.replace(TOKEN_LIKE, (whole) => {
    if (!isTokenLike(whole)) return whole;
    note('token_like', whole);
    return MARK;
  });
  text = text.replace(EMAIL, (whole) => {
    note('email', whole);
    return '[redacted email]';
  });

  const redactions: string[] = [];
  for (const [kind, count] of counts) {
    const [one, many] = KIND_TEXT[kind];
    redactions.push(`${count} ${count === 1 ? one : many}`);
  }
  return { text, redactions, removed };
}

/** The redacted text alone, for a caller that only needs safe text (for example a log tail). */
export function redactedText(input: string, mode: RedactionMode = 'output'): string {
  return redactText(input, mode).text;
}

/**
 * Also removes, from text derived from the same source (a model's explanation of a line), every
 * value the redactor removed from that source. Values shorter than 4 characters are too likely
 * to match ordinary words, and are left to the redactor's own rules.
 */
export function scrubValues(input: string, values: readonly string[]): { text: string; count: number } {
  let text = input;
  let count = 0;
  const unique = [...new Set(values.map((v) => v.trim()).filter((v) => v.length >= 4))].sort((a, b) => b.length - a.length);
  for (const value of unique) {
    const parts = text.split(value);
    if (parts.length > 1) {
      count += parts.length - 1;
      text = parts.join(MARK);
    }
  }
  return { text, count };
}

/** Merges two redaction lists into at most `max` entries for an evidence record. */
export function mergeRedactions(a: readonly string[], b: readonly string[], max = 20): string[] {
  return [...a, ...b].slice(0, max).map((entry) => (entry.length > 200 ? `${entry.slice(0, 197)}...` : entry));
}
