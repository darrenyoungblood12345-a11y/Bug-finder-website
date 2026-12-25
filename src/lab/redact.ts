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
 * Three modes:
 *  - `output` (application output): any value after a secret-like name is removed, and after a
 *    colon the rest of the line with it.
 *  - `prose` (a model's explanation): a word after a secret-like name and `:` or `=` is removed
 *    only when it looks like a value (a digit or a symbol in it, long, or quoted), so that
 *    `secret: The session secret is hard-coded` stays readable. Prose about a file is also
 *    scrubbed of every value removed from the file itself, which is its main protection.
 *  - `source` (a line of code): only literal values (strings, numbers) after a secret-like name
 *    are removed, because an unquoted value there is an expression such as
 *    `process.env.SECRET` or `req.body.password`, not the secret itself.
 * In each of them the password of an address (`postgres://user:abc@db`) and one given to a command
 * (`mysql -pabc`) are removed. In prose a plain word after an option (`docker login -p exposes`) stays.
 */

export type RedactionMode = 'output' | 'source' | 'prose';

export interface Redacted {
  text: string;
  /** What was removed, by kind, e.g. "2 values of secret-like names". Never the removed text. */
  redactions: string[];
  /** The removed values themselves, so other text derived from the same input can be scrubbed. Never stored. */
  removed: string[];
}

const MARK = '[redacted]';

type Kind = 'private_key' | 'url_credentials' | 'command_password' | 'auth_scheme' | 'known_token' | 'named_value' | 'cookie_value' | 'token_like' | 'email';

const KIND_TEXT: Record<Kind, [string, string]> = {
  private_key: ['private key block', 'private key blocks'],
  url_credentials: ['credential in a URL', 'credentials in URLs'],
  command_password: ['password in a command or a setting', 'passwords in commands or settings'],
  auth_scheme: ['authorization value', 'authorization values'],
  known_token: ['token in a known format', 'tokens in a known format'],
  named_value: ['value of a secret-like name', 'values of secret-like names'],
  cookie_value: ['cookie value', 'cookie values'],
  token_like: ['long token-like string', 'long token-like strings'],
  email: ['email address', 'email addresses'],
};

/*
 * Every pattern here must run in linear time on any input: an app under review controls its own
 * output, and a check may redact a whole line or file of 256 KB. Two rules keep them linear:
 *  - a pattern that can fail after a long run of characters starts only where that run starts
 *    (a lookbehind for a character of the run), so no run is scanned once per position in it;
 *  - repetitions that cannot be anchored that way are bounded.
 * String literals are found by a scanner rather than a regex, because a quote with no closing
 * quote would otherwise be rescanned from every later quote. tests/lab-checks/redaction-linear
 * times each pattern on about 1 MB of input shaped against it.
 */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,64}PRIVATE KEY-----|$)/g;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]{0,64}PRIVATE KEY-----/g;
/** One line (trimmed) of the inside of a key block, perhaps quoted or joined to the next in code. */
const KEY_BODY_LINE = /^["'`]?[A-Za-z0-9+/=]+(?:\\[nr]|["'`,\\ ])*\+?$/;
/**
 * `scheme://userinfo@`: whatever is before the `@` is a user name, a password or a token. A password
 * may hold an `@` itself (`admin:P@ss@db`), so the last one before the next slash ends it.
 */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{0,20}:\/\/)([^\s/'"`]+)@/gi;
/** `scheme://user:pass/word@host`: a slash in the password. What follows the colon of a host is a port, or stands for one. */
const URL_SLASH_CREDENTIALS =
  /\b([a-z][a-z0-9+.-]{0,20}:\/\/)([^\s/:@'"`]{0,100}:(?!(?:\d{0,5}|port|[$<{%[][^\s/]{0,60})\/)[^\s/'"`]{0,100}(?:\/[^\s/@'"`]{0,100}){0,3}\/[^\s/'"`]{1,100})@/gi;
const AUTH_SCHEME = /\b(Bearer|Basic|Digest|Token)(\s{1,20})([A-Za-z0-9._~+/-]{6,}=*)/g;
const KNOWN_TOKENS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
];
/** Characters of a name. A name is always a whole run of them, so a run is tried once. */
const NAME_CH = 'A-Za-z0-9_.-';
/**
 * Names whose value is treated as a secret. The long words count anywhere in a name: `dbPassword`,
 * `API_KEY`, `x-auth-token`. The short ones (`pass`, `pw`, `passwd`, `pin`) only as a whole part of a
 * name, so `DB_PASS` and `--pass` count but `bypass` and `passed` do not.
 */
const SECRET_WORD =
  '(?:passw(?:or)?d|passphrase|passcode|pwd|secret|token|(?:api|access|private|encryption|signing|client)[_-]?key|credential|auth|session|signature|salt|dsn|conn(?:ection)?[_-]?str' +
  '|(?<![A-Za-z0-9])(?:pass(?:wd)?|pw|pin)(?![A-Za-z0-9]))';
const SECRET_NAME = `(?<![${NAME_CH}])(?=[${NAME_CH}]{0,80}?${SECRET_WORD})[${NAME_CH}]{1,120}(?![${NAME_CH}])`;
/** A quoted literal, possibly cut off at the end of the text. It always matches, so it never backtracks. */
const QUOTED = '"(?:\\\\[\\s\\S]|[^"\\\\])*(?:"|$)|\'(?:\\\\[\\s\\S]|[^\'\\\\])*(?:\'|$)|`(?:\\\\[\\s\\S]|[^`\\\\])*(?:`|$)';
const BARE = '[^\\s,;&)}\\]\'"`]+';
/**
 * A value in output: a quoted literal or a bare word. After a colon (`secret: two words`) an
 * unquoted value runs to the end of the line, since output has no syntax that says where it ends;
 * the redactor extends it there once it has decided the first word is a value to remove.
 */
const VALUE = `${QUOTED}|${BARE}`;
const REST_OF_LINE = /[^\r\n]*/y;
const NAMED_VALUE = new RegExp(`(?<![${NAME_CH}])(["'\`]?)(${SECRET_NAME})\\1(\\s{0,20}(?:=>|=|:)\\s{0,20})(${VALUE})`, 'gi');
/** `--password value` on a command line, in output or in code. */
const FLAG_VALUE = new RegExp(`(?=--)(${SECRET_NAME})([ \\t]{1,20})(${QUOTED}|(?!-)${BARE})`, 'gi');
/** `'--password', 'value'`: the same flag in a printed list of arguments. */
const LISTED_FLAG_VALUE = new RegExp(`((["'\`])(?=-)${SECRET_NAME}\\2\\s{0,20},\\s{0,20})(${QUOTED})`, 'gi');
/**
 * `connecting with password abc123`, `using password "abc"`: a value after the plain word for a
 * secret, with nothing between them. Not after "unexpected token", which is a syntax error.
 */
const SPOKEN_VALUE = new RegExp(
  `(?<![${NAME_CH}])(?<!unexpected\\s)(?:password|passwd|pwd|passphrase|passcode|pin|secret|token|(?:api|access|private|encryption|signing|client)[ _-]?key)` +
    `(\\s{1,10}(?:(?:is|was)\\s{1,10})?)("[^"\\r\\n]{1,200}"|'[^'\\r\\n]{1,200}'|(?!["'])${BARE})`,
  'gi',
);
/**
 * A secret-like name assigned in code or compared with something, with the rest of its statement
 * on the line, or on the next line that has text when it ends there.
 */
const SOURCE_ASSIGNMENT = new RegExp(`((?<![${NAME_CH}])(["'\`]?)${SECRET_NAME}\\2\\s{0,20}(?:[=!]==?|=>|=(?!=)|:))(\\s{0,200}[^;\\n]*)`, 'gi');
/**
 * A call that takes a secret-like name and then its value, in code or in a logged statement:
 * `headers.set('x-api-key', 'abc')`, `define('DB_PASSWORD', 'abc')`, `os.environ.get("TOKEN", "abc")`.
 * Only calls named like a setter or a getter with a default: `t('session.title', 'Welcome')` is no secret.
 */
const NAME_THEN_VALUE = new RegExp(
  `((?<![A-Za-z0-9_$])(?:(?:set|add|put|with|get)[A-Za-z]{0,30}|append|define|header|env)\\s{0,20}\\(\\s{0,20}(["'\`])${SECRET_NAME}\\2\\s{0,20},\\s{0,20})(${QUOTED})`,
  'gi',
);
const EQUALS_METHOD = '(?:equals|equalsIgnoreCase|contentEquals|compareTo|localeCompare|eq)';
/** `password.equals("abc")`: a comparison written as a method. */
const COMPARED_BY_METHOD = new RegExp(`(${SECRET_NAME}(?<=\\.${EQUALS_METHOD})\\s{0,20}\\(\\s{0,20})(${QUOTED})`, 'gi');
/** What follows a literal compared with a secret-like name: `'abc' === password`, `"abc".equals(password)`. */
const COMPARED_AFTER = new RegExp(`\\s{0,20}(?:[=!]==?\\s{0,20}|\\.${EQUALS_METHOD}\\s{0,20}\\(\\s{0,20})${SECRET_NAME}`, 'iy');
/** `<password>abc</password>` in XML. The value is bounded, and ends at the next tag. */
const ELEMENT_VALUE = new RegExp(`(<${SECRET_NAME}(?:\\s[^<>]{0,200})?>)([^<>]{1,1000})(?=</)`, 'gi');
/** `ENV DB_PASSWORD abc` in a Dockerfile, `setenv NAME abc` in a shell or server configuration: a value after a space. */
const ENV_LINE = new RegExp(`^([ \\t]{0,20}(?:ENV|setenv)[ \\t]{1,20}${SECRET_NAME}[ \\t]{1,20})(?![= \\t])([^\\r\\n]+)`, 'gim');
/** What stands between two words of a command. The command may go on on the next line. */
const GAP = '(?:[ \\t]|\\\\\\r?\\n)+';
/** One word of a command. A `;`, a `|` or an `&` outside quotes ends the command, but not the `&` inside an address. */
const COMMAND_WORD = '(?:"[^"\\n]{0,300}"|\'[^\'\\n]{0,300}\'|[^\\s;|&"\']|&(?![&\\s]))+';
const wordsBetween = (max: number): string => `(?:${GAP}${COMMAND_WORD}){0,${max}}?${GAP}`;
/** A quoted value, perhaps with its quotes escaped inside a literal of code, or a bare word that is no option. */
const COMMAND_VALUE = '\\\\?"[^"\\n]{1,200}"|\\\\?\'[^\'\\n]{1,200}\'|(?![-"\'\\\\])[^\\s;|&"\'`()]+';
/**
 * Passwords given to a command by an option that says nothing by itself: `-p` is a password for
 * `sshpass`, a port for `ssh` and a folder option for `mkdir`. So each option counts only after
 * the command it belongs to, and not where that is the name of a container (`--name mongo -p 80:80`).
 * Each pattern has what stays, then the password.
 */
const COMMAND_PASSWORDS: RegExp[] = [
  // `curl -u user:password`, `http -a user:password`. The name of the user stays.
  `(?:curl|https?)${wordsBetween(30)}(?:-[A-Za-z]{0,8}[uU]${GAP}|-[uU]|-a${GAP}|--(?:proxy-user|user|auth)(?:${GAP}|=))\\\\?["']?[^\\s"':]{1,100}:)((?<=["'][^\\s"':]{1,100}:)[^"'\\n]{1,200}|(?!//)[^\\s;|&"'\`()]+)`,
  // Attached only: `mysql -p shop` asks for the password and opens the database `shop`.
  `(?:mysql(?:dump|admin|import|check|sh)?|mariadb(?:-dump|-admin)?|7za?)${wordsBetween(30)}-p)(${COMMAND_VALUE})`,
  // First only: what follows is another command, as in `sshpass -p abc ssh -p 22 host`.
  `sshpass${GAP}(?:-v${GAP})?-p(?:${GAP})?)(${COMMAND_VALUE})`,
  `(?:docker|podman|nerdctl|buildah|skopeo|helm|oras|az|oc|cf)${wordsBetween(4)}login${wordsBetween(20)}-p(?:${GAP}|=)?)(${COMMAND_VALUE})`,
  `mongo(?:sh|dump|restore|export|import)?${wordsBetween(30)}-p(?:${GAP})?)(${COMMAND_VALUE})`,
  `redis-cli${wordsBetween(30)}-a${GAP})(${COMMAND_VALUE})`,
  `ldap(?:search|modify|add|delete|whoami|passwd)${wordsBetween(30)}-w${GAP})(${COMMAND_VALUE})`,
  `(?:sqlcmd|bcp|zip|unzip)${wordsBetween(30)}-P(?:${GAP})?)(${COMMAND_VALUE})`,
  // Options and settings that say it themselves, in a way SECRET_WORD does not know.
  `(?:-(?:src|dest)?(?:store|key)pass|--(?:requirepass|masterauth)|insecure-password)${GAP})(${COMMAND_VALUE})`,
  `machine${GAP}\\S{1,200}${GAP}login${GAP}\\S{1,100}${GAP}password${GAP})(${COMMAND_VALUE})`,
].map((pattern) => new RegExp(`((?<![\\w.-])(?<!--(?:name|hostname|net|network|network-alias|link)[ =])${pattern}`, 'g'));
/** A line of redis.conf, perhaps commented out or written by `echo`: nothing but the setting and its value. In a sentence other words stand around them. */
const REDIS_SETTING = new RegExp(`((?:^[ \\t]{0,20}(?:#{1,3}[ \\t]{0,4})?|["'] {0,4}|\\b(?:echo|set)[ \\t]{1,4})(?:requirepass|masterauth)[ \\t]{1,20})(${COMMAND_VALUE})(?=[ \\t]{0,20}(?:$|["'#>|;&\\\\]))`, 'gim');
/** `echo abc | docker login --password-stdin`, `echo user:abc | chpasswd`: a password handed on to the next command. */
const PIPED_PASSWORD = new RegExp(
  `((?<![\\w.-])(?:echo|printf)${GAP}(?:-[neE]{1,3}${GAP})?)(${COMMAND_VALUE})(?=[ \\t]{0,20}\\|[^\\n;&]{0,200}?(?:--password-stdin|\\bchpasswd\\b|\\bpasswd${GAP}--stdin|\\bsudo${GAP}(?:-[A-Za-z]{1,5}${GAP})?-S\\b))`,
  'g',
);
/** `Cookie:` and `Set-Cookie:` headers, in logs or as an object key in code. */
const COOKIE_HEADER = /\b((?:set-)?cookie)(['"]?\s{0,20}:\s{0,20})([^\r\n]*)/gi;
const COOKIE_NAME_CH = 'A-Za-z0-9_.!#$%&*+^|~-';
/**
 * `name=value` in a cookie list. The name starts where a run of name characters starts. A value
 * is plain characters and `${...}` placeholders; `$` is also a plain character, and nothing after
 * the value can fail, so the first way it matches is the only one tried.
 */
const COOKIE_LIST_PAIR = new RegExp(
  `(?<![${COOKIE_NAME_CH}])([${COOKIE_NAME_CH}]{1,256})(\\s{0,20}=\\s{0,20})((?:\\$\\{[^{}\\r\\n]{0,256}\\}|[^;,\\s'"\`])*)`,
  'g',
);
const COOKIE_PAIR_IN_LITERAL = /^(\s*[A-Za-z0-9_.!#$%&*+^|~{}-]+=)([^;]*)(?=;\s*(?:path|domain|expires|max-age|samesite|secure|httponly|partitioned|priority)\b)/i;
/** `.cookie(name, ` or `cookies.set(name, `: the string literal that follows is a cookie value written into the code. */
const COOKIE_CALL_HEAD = /(?:\.cookie|\bcookies?(?:\(\))?\.set)\s{0,20}\(\s{0,20}(?:"[^"\n]{0,200}"|'[^'\n]{0,200}'|`[^`\n]{0,200}`|[A-Za-z0-9_.$]{1,200})\s{0,20},\s{0,20}(?=["'`])/g;
/** A literal that holds one `name=value` and nothing else, as in `setHeader('Set-Cookie', 'sid=abc')`. */
const LONE_PAIR = /^(\s*([A-Za-z0-9_.!#$%&*+^|~{}-]+)=)([^;]+)$/;
/** `'sid=' + 'abc'`: a value joined to its name. */
const JOINED_VALUE = new RegExp(`(=["'\`]\\s{0,20}\\+\\s{0,20})(${QUOTED})`, 'g');
/** How far from a lone pair the word "cookie", or a cookie attribute after it, is looked for. */
const COOKIE_CONTEXT = 200;
const COOKIE_ATTRIBUTE_AFTER = /^["'`]\s*\+\s*["'`]\s*;\s*(?:path|domain|expires|max-age|samesite|secure|httponly|partitioned|priority)\b/i;
/** What `typeof` answers: `typeof token === 'string'` compares no secret. */
const TYPE_NAMES = new Set(['string', 'number', 'boolean', 'object', 'function', 'symbol', 'bigint']);
const COOKIE_ATTRIBUTES = new Set(['path', 'domain', 'expires', 'max-age', 'samesite', 'secure', 'httponly', 'partitioned', 'priority']);
/** A run that may be a token. `/` and `.` end a run, so file paths and dotted names are read part by part. */
const TOKEN_LIKE = /[A-Za-z0-9+_=-]{24,}/g;
// Bounded repetitions keep these linear on long runs of name characters.
const EMAIL = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,24}\b/g;
/** `SessionGuard.ts:41`: a file name and a line number in a stack trace or a compiler message, not a name and its value. */
const FILE_LINE_NAME = /\.(?:[cm]?[jt]sx?|json|ya?ml|py|rb|go|rs|java|kt|php|cs|c|h|cc|cpp|hpp|sh|vue|svelte|html?|css|scss|sql|md|txt|log)$/i;
const KEPT_WORDS = new Set(['true', 'false', 'null', 'undefined', 'none', 'nil', '']);
const QUOTES = new Set(['"', "'", '`']);

/** A template literal made only of `${...}` placeholders and spaces carries no literal value. */
function onlyPlaceholders(text: string): boolean {
  return text.replace(/\$\{[^{}]*\}/g, '').trim() === '';
}

/**
 * Random tokens mix cases and digits in short pieces. Identifiers made of words (`UserProfilePanel2`,
 * `HTTPServerError`) split wholly into capitalized words, acronyms and short numbers; a token
 * almost never does. A long hex value counts too, except one of exactly 40 digits: that is how
 * git names a commit, and a reader needs it.
 */
function isTokenLike(text: string): boolean {
  if (/^[0-9a-f]+$/i.test(text)) return text.length >= 32 && text.length !== 40 && /[0-9]/.test(text) && /[a-f]/i.test(text);
  if (!(/[a-z]/.test(text) && /[A-Z]/.test(text) && /[0-9]/.test(text))) return false;
  return text.replace(/[A-Z]?[a-z]{2,}|[A-Z]{2,}|[0-9]{1,4}|[+_=-]/g, '') !== '';
}

/** A quoted string whose whole content is a hex or token-like value: data, not a word. */
function isSecretShapedLiteral(inner: string): boolean {
  if (inner.length < 16 || inner.length > 4096) return false;
  if (/^[0-9a-f]+$/i.test(inner)) return /[0-9]/.test(inner) && /[a-f]/i.test(inner);
  return inner.length >= 24 && /^[A-Za-z0-9+_=-]+$/.test(inner) && isTokenLike(inner);
}

/**
 * Where the string literal opening at `start` closes: the index of its closing quote, or -1 when
 * it does not close. A backslash escapes the next character, whatever it is.
 */
function literalEnd(text: string, start: number): number {
  const q = text[start];
  for (let j = start + 1; j < text.length; j++) {
    const c = text[j];
    if (c === '\\') j++;
    else if (c === q) return j;
  }
  return -1;
}

/**
 * Calls `fn` on each string literal in `text`, left to right, and puts its answer (or the literal
 * unchanged, for null) in its place. With `openEnd`, a literal that does not close runs to the end
 * of the text. Otherwise its quote is ordinary text and the scan moves on; once a quote of one
 * kind has no closing quote, no later quote of that kind has one either, so it is not looked for
 * again. That keeps the scan linear.
 */
function mapLiterals(text: string, openEnd: boolean, fn: (q: string, inner: string, closed: boolean, start: number) => string | null): string {
  const dead = new Set<string>();
  let out = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const q = text[i] as string;
    if (!QUOTES.has(q) || dead.has(q)) continue;
    const end = literalEnd(text, i);
    if (end === -1 && !openEnd) {
      dead.add(q);
      continue;
    }
    const closed = end !== -1;
    const stop = closed ? end + 1 : text.length;
    const whole = text.slice(i, stop);
    const replaced = fn(q, text.slice(i + 1, closed ? end : text.length), closed, i);
    out += text.slice(from, i) + (replaced ?? whole);
    from = stop;
    i = stop - 1;
  }
  return out + text.slice(from);
}

/** Removes cookie values from a `name=value; attr=x` list, keeping names, attributes and placeholders. */
function redactCookieList(list: string, found: (value: string) => void): string {
  return list.replace(COOKIE_LIST_PAIR, (whole, name: string, eq: string, value: string) => {
    if (!value || value === MARK || COOKIE_ATTRIBUTES.has(name.toLowerCase()) || onlyPlaceholders(value)) return whole;
    found(value);
    return `${name}${eq}${MARK}`;
  });
}

/**
 * In prose, whether the word after a secret-like name looks like a value rather than a word of
 * the sentence: it has a digit or a symbol in it (sentence punctuation at its end aside), or it is
 * too long to be an ordinary word.
 */
function looksLikeValue(word: string): boolean {
  const bare = word.replace(/[.,!?:]+$/, '');
  return /[^A-Za-z]/.test(bare) || bare.length >= 16;
}

/** Words with a digit in them that say how a secret is made or kept, and versions and amounts. */
const TECHNICAL =
  'sha-?\\d+|md5|hs\\d+|rs\\d+|es\\d+|aes-?\\d+|rsa-?\\d+|argon2(?:id?)?|pbkdf2|base-?\\d+(?:url)?|utf-?\\d+|latin1|x509|oauth-?\\d|http-?\\d|v?\\d+(?:\\.\\d+)*|\\d+(?:ms|sec|min|kb|mb|px|bits?|bytes?|st|nd|rd|th)';
const TECHNICAL_WORD = new RegExp(`^(?:${TECHNICAL})$`, 'i');
/** The same with plain words joined to it: `sha256-hashed`, `12-character`. */
const TECHNICAL_COMPOUND = new RegExp(`^(?:${TECHNICAL})(?:[-_][a-z]+)*$`, 'i');

/**
 * Whether a bare word right after "password" or "token" in a sentence is the value itself. Only a
 * word that mixes letters with digits or with the symbols passwords are made of is: "password
 * reset", "token expired" and "secret config.js" are ordinary text, and so is a value that is an
 * ordinary word, which cannot be told apart from them.
 */
export function isSpokenValue(word: string): boolean {
  const bare = word.slice(0, 200).replace(/[.,!?:]+$/, '');
  if (bare.length < 6 || !/[A-Za-z]/.test(bare) || !/[0-9@#$%^*!]/.test(bare)) return false;
  // A placeholder, something in brackets, a path, a URL, `name=value`.
  if (/^[$%#{([<./~]|:\/\/|^[A-Za-z_-]+=/i.test(bare)) return false;
  // Where the value is read from (`process.env.SECRET2`), or the name of a field with a number (`X-Api-Key2`).
  if (/^(?:process|import|req|request|config|settings|env|this|self)\.[\w.$]+$/i.test(bare)) return false;
  if (/[a-z][_-][a-z]/i.test(bare) && isKeyName(bare.replace(/[0-9]{1,2}$/, ''))) return false;
  return !TECHNICAL_COMPOUND.test(bare) && !FILE_LINE_NAME.test(bare.replace(/(?::\d+){1,2}$/, ''));
}

/** Whether what a command is given is no password: a sign for one (`$DB_PASS`, `%PASS%`, `<password>`, `{{ pass }}`, `***`), or ports (`8080:80`, `7000-7005:7000-7005`). */
function isNoPassword(inner: string): boolean {
  return isMarker(inner) || KEPT_WORDS.has(inner.toLowerCase()) || /^(?:\$(?!\$)|\{|\[|<|%\w+%$|(?:\*+|x{3,}|\.{3})$|[\d.:-]{0,30}\d:\d{1,5}(?:-\d{1,5})?(?:\/\w{3})?$)/i.test(inner);
}

/** Words that follow the name of an option in a sentence about it: `-p is`, `-p with`, `the -p option`. */
const WORDS_ABOUT_OPTIONS = new Set(
  ('is are was were and or so with without to in on for as at by not if when which that then but because instead only can will may must should has does uses asks prompts ' +
    'option options flag flags argument arguments parameter switch directive setting').split(' '),
);
/** `-p puts the password`: before `the` stands what the option does, and no value. */
const BEFORE_OBJECT = /^[ \t]{1,4}(?:the|a|an|its|your|their|every|any|all)[ \t]/i;

/** Whether the plain word after an option is one of the sentence that names the command, as in `sshpass -p puts the password in the process list`. */
function isWordOfSentence(word: string, after: string, mode: RedactionMode): boolean {
  if (!/^[A-Za-z]+[.,:]?$/.test(word)) return false;
  return mode === 'prose' ? !looksLikeValue(word) : WORDS_ABOUT_OPTIONS.has(word.replace(/[.,:]$/, '').toLowerCase()) || BEFORE_OBJECT.test(after);
}

/** A value that is a marker put there by the redactor or by a check (`[redacted]`, `[password]`): nothing left to remove. */
function isMarker(value: string): boolean {
  return /^\[(?:redacted|marker|password)\b/.test(value);
}

/**
 * Removes the end of a private key block whose BEGIN line is missing, because the text starts
 * after it (a log tail): the END line, the lines of key characters just above it, and any key
 * characters before it on its own line (a key printed as JSON).
 */
function removeKeyEnds(text: string, found: (value: string) => void): string {
  let out = '';
  let from = 0;
  for (const match of text.matchAll(PRIVATE_KEY_END)) {
    const before = text.slice(from, match.index);
    let start = before.length;
    while (start > 0 && /[A-Za-z0-9+/=\\]/.test(before[start - 1] as string)) start--;
    // The END line may be indented or quoted like the lines above it.
    let line = start;
    while (line > 0 && /[ \t"'`]/.test(before[line - 1] as string)) line--;
    while (line > 0 && before[line - 1] === '\n') {
      const above = line < 2 ? 0 : before.lastIndexOf('\n', line - 2) + 1;
      if (!KEY_BODY_LINE.test(before.slice(above, line - 1).trim())) break;
      start = line = above;
    }
    const end = match.index + match[0].length;
    found(text.slice(from + start, end));
    out += `${before.slice(0, start)}[redacted private key]`;
    from = end;
  }
  return out + text.slice(from);
}

/** `before`: what stands before the text in its file when a command goes on in it (`docker login \\`). It is only read. */
export function redactText(input: string, mode: RedactionMode = 'output', before = ''): Redacted {
  const counts = new Map<Kind, number>();
  const removed: string[] = [];
  /** `alone`: the part of the value that text about it may repeat without the rest. */
  const note = (kind: Kind, value: string, alone = '') => {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (value) removed.push(value);
    if (alone && alone !== value) removed.push(alone);
  };
  let text = input;

  text = text.replace(PRIVATE_KEY, (whole) => {
    note('private_key', whole);
    return '[redacted private key]';
  });
  text = removeKeyEnds(text, (value) => note('private_key', value));
  for (const pattern of [URL_CREDENTIALS, URL_SLASH_CREDENTIALS]) {
    text = text.replace(pattern, (_whole, scheme: string, userinfo: string) => {
      const [user = '', ...password] = userinfo.split(':');
      const secret = password.join(':');
      // In `postgres://postgres:postgres@db` it is only the word that names the server and the user.
      note('url_credentials', userinfo, secret === user || onlyPlaceholders(secret) ? '' : secret);
      // Text about a password with an `@` or a slash in it may take a part of it for the host.
      if (/[@/]/.test(secret)) removed.push(...secret.split(/[@/]/).filter(isSpokenValue));
      return `${scheme}${MARK}@`;
    });
  }
  const commandPassword = (whole: string, head: string, value: string, at: number, all: string): string => {
    const [open = ''] = /^\\?["']/.exec(value) ?? [];
    const close = open === '' ? '' : (/\\?["']$/.exec(value)?.[0] ?? '');
    const inner = value.slice(open.length, value.length - close.length);
    const end = at + whole.length;
    if (end <= before.length || isNoPassword(inner)) return whole;
    if (open === '' && /\s$/.test(head) && isWordOfSentence(inner, all.slice(end, end + 20), mode)) return whole;
    // In `mysql -uroot -proot` it is the name of the user too, which other text may repeat.
    // `echo root:abc | chpasswd` has the name in one piece with the password.
    const [, user = '', rest = ''] = /^([^\s:]{1,100}):(.+)$/.exec(inner) ?? [];
    const isUser = head.split(/[\s"'=:\\]+/).some((word) => word === inner || word.replace(/^-[A-Za-z]/, '') === inner);
    note('command_password', isUser ? '' : inner, rest === user ? '' : rest);
    return `${head}${open}${MARK}${close}`;
  };
  for (const pattern of [...COMMAND_PASSWORDS, REDIS_SETTING, PIPED_PASSWORD]) text = `${before}${text}`.replace(pattern, commandPassword).slice(before.length);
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
      // A literal cut off at the end of the line (a clipped excerpt) is still a literal.
      const literals = mapLiterals(rest, true, (q, inner, closed) => {
        if (isMarker(inner) || KEPT_WORDS.has(inner.trim().toLowerCase()) || TYPE_NAMES.has(inner) || (q === '`' && onlyPlaceholders(inner))) return null;
        note('named_value', inner);
        return `${q}${MARK}${closed ? q : ''}`;
      });
      const numbers = literals.replace(/^(\s*)(-?[0-9][0-9A-Za-z_.]*)/, (_n, space: string, value: string) => {
        note('named_value', value);
        return `${space}${MARK}`;
      });
      return `${head}${numbers}`;
    });
  } else {
    // Output and prose. A loop rather than a replace, so that a value after a colon can be extended to the end of
    // its line while a kept one (`session: null`, `auth.js:12`) is passed over by itself.
    let out = '';
    let from = 0;
    NAMED_VALUE.lastIndex = 0;
    for (let m = NAMED_VALUE.exec(text); m !== null; m = NAMED_VALUE.exec(text)) {
      const [whole, quote = '', name = '', sep = '', value = ''] = m;
      const first = value[0] ?? '';
      const quoted = first === '"' || first === "'" || first === '`';
      const inner = quoted ? value.slice(1, value.length > 1 && value.endsWith(first) ? -1 : undefined) : value;
      if (KEPT_WORDS.has(inner.trim().toLowerCase()) || isMarker(inner)) continue;
      if (sep === ':' && /^[0-9]/.test(value) && FILE_LINE_NAME.test(name)) continue;
      // `Authorization=Bearer [redacted]`: the scheme is not the secret, and its value is already gone.
      if (!quoted && text.startsWith(` ${MARK}`, m.index + whole.length)) continue;
      // In prose a plain word after the name is the writer's own words (`token: missing`), not a value.
      if (mode === 'prose' && !quoted && !looksLikeValue(inner)) continue;
      let end = m.index + whole.length;
      let removedValue = inner;
      let alone = '';
      if (mode === 'output' && !quoted && sep.trim() === ':') {
        REST_OF_LINE.lastIndex = end;
        end += REST_OF_LINE.exec(text)?.[0].length ?? 0;
        removedValue = text.slice(m.index + whole.length - value.length, end);
        // What follows can be a comment or the next pair (`"pin": 4711, "port": 80`). In a sentence
        // (`password: must be long`) the first word is not the value.
        if (isSpokenValue(inner) || /^\s*(?:[,;#]|\/\/)/.test(removedValue.slice(inner.length))) alone = inner;
        NAMED_VALUE.lastIndex = end;
      }
      note('named_value', removedValue, alone);
      out += `${text.slice(from, m.index)}${quote}${name}${quote}${sep}${quoted ? `${first}${MARK}${first}` : MARK}`;
      from = end;
    }
    text = out + text.slice(from);
  }
  text = text.replace(FLAG_VALUE, (whole, name: string, space: string, value: string) => {
    const first = value[0] ?? '';
    const quoted = first === '"' || first === "'" || first === '`';
    const inner = quoted ? value.slice(1, value.length > 1 && value.endsWith(first) ? -1 : undefined) : value;
    // A placeholder or a variable (`${pw}`, `$DB_PASS`) names the secret; it is not the secret.
    if (inner.startsWith('[') || KEPT_WORDS.has(inner.trim().toLowerCase()) || onlyPlaceholders(inner) || /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) return whole;
    note('named_value', inner);
    return `${name}${space}${quoted ? `${first}${MARK}${first}` : MARK}`;
  });
  if (mode !== 'source') {
    text = text.replace(LISTED_FLAG_VALUE, (whole, head: string, _quote: string, literal: string) => {
      const q = literal[0] as string;
      const closed = literal.length > 1 && literal.endsWith(q);
      const inner = literal.slice(1, closed ? -1 : undefined);
      // The next flag is not the value of this one.
      if (inner.startsWith('-') || isMarker(inner) || KEPT_WORDS.has(inner.trim().toLowerCase())) return whole;
      note('named_value', inner);
      return `${head}${q}${MARK}${closed ? q : ''}`;
    });
    let out = '';
    let from = 0;
    SPOKEN_VALUE.lastIndex = 0;
    for (let m = SPOKEN_VALUE.exec(text); m !== null; m = SPOKEN_VALUE.exec(text)) {
      const [whole, gap = '', value = ''] = m;
      const start = m.index + whole.length - value.length;
      const quoted = QUOTES.has(value[0] ?? '');
      const inner = quoted ? value.slice(1, -1) : value;
      // In output a quoted value of any kind is taken out. In prose it may be the name of a token.
      // "Pin lodash@4.17.21" is advice: a PIN itself is only digits.
      const isValue = /^pin\s/i.test(whole)
        ? quoted && /^[0-9]{3,12}$/.test(inner)
        : quoted
          ? /[A-Za-z0-9]{3}/.test(inner) && !isMarker(inner) && !isKeyName(inner) && (mode === 'output' || (!/\s/.test(inner) && looksLikeValue(inner)))
          : isSpokenValue(inner);
      if (!isValue) {
        // The word may itself be the name in front of a value: `token password abc123`.
        SPOKEN_VALUE.lastIndex = start - gap.length;
        continue;
      }
      note('named_value', inner);
      out += `${text.slice(from, start)}${quoted ? `${value[0]}${MARK}${value[0]}` : MARK}`;
      from = start + value.length;
    }
    text = out + text.slice(from);
  }
  // A string literal passed as the value to `.cookie(name, ...)`. Each head is found by a bounded
  // pattern; its literal is scanned once, and a quote kind that did not close is not scanned again.
  {
    const dead = new Set<string>();
    let out = '';
    let from = 0;
    COOKIE_CALL_HEAD.lastIndex = 0;
    for (let head = COOKIE_CALL_HEAD.exec(text); head !== null; head = COOKIE_CALL_HEAD.exec(text)) {
      const start = COOKIE_CALL_HEAD.lastIndex;
      const q = text[start] as string;
      if (dead.has(q)) continue;
      const end = literalEnd(text, start);
      if (end === -1) {
        dead.add(q);
        continue;
      }
      COOKIE_CALL_HEAD.lastIndex = end + 1;
      const value = text.slice(start + 1, end);
      if (!value || value === MARK || (q === '`' && onlyPlaceholders(value))) continue;
      note('cookie_value', value);
      out += `${text.slice(from, start)}${q}${MARK}${q}`;
      from = end + 1;
    }
    text = out + text.slice(from);
  }
  // The shapes below put the value in a literal or an element of its own. A name, a type or a
  // placeholder there is not a secret.
  const holdsNoValue = (inner: string): boolean => isMarker(inner) || KEPT_WORDS.has(inner.trim().toLowerCase()) || TYPE_NAMES.has(inner) || onlyPlaceholders(inner);
  const valueLiteral = (whole: string, head: string, literal: string): string => {
    const q = literal[0] as string;
    const inner = literal.slice(1, literal.length > 1 && literal.endsWith(q) ? -1 : undefined);
    // What the token and scheme patterns already took out (`Bearer [redacted]`) is not taken out again.
    if (holdsNoValue(inner) || inner.includes(MARK)) return whole;
    note('named_value', inner);
    return `${head}${q}${MARK}${literal.length > 1 && literal.endsWith(q) ? q : ''}`;
  };
  text = text.replace(NAME_THEN_VALUE, (whole, head: string, _quote: string, literal: string) => valueLiteral(whole, head, literal));
  text = text.replace(COMPARED_BY_METHOD, valueLiteral);
  text = text.replace(ELEMENT_VALUE, (whole, open: string, value: string) => {
    // In code an element is markup: words between its tags are for the reader, `{token}` is an expression.
    if (holdsNoValue(value) || (mode === 'source' && (/\s/.test(value.trim()) || /^\s*\{/.test(value)))) return whole;
    note('named_value', value);
    return `${open}${MARK}`;
  });
  if (mode === 'output') {
    text = text.replace(ENV_LINE, (whole, head: string, value: string) => {
      if (holdsNoValue(value) || /^\$(?:\w+|\{\w+\})\s*$/.test(value)) return whole;
      note('named_value', value);
      return `${head}${MARK}`;
    });
  }
  text = text.replace(JOINED_VALUE, (whole, head: string, literal: string) => {
    const q = literal[0] as string;
    const inner = literal.slice(1, literal.length > 1 && literal.endsWith(q) ? -1 : undefined);
    // `'sid=' + id + '; Path=/'` joins an attribute, not a value.
    if (!inner.trim() || inner.trimStart().startsWith(';') || isMarker(inner) || (q === '`' && onlyPlaceholders(inner))) return whole;
    note('cookie_value', inner);
    return `${head}${q}${MARK}${q}`;
  });
  const beforePairs = text;
  text = mapLiterals(text, false, (q, inner, closed, start) => {
    if (inner === MARK) return null;
    if (closed && mode !== 'prose' && !holdsNoValue(inner)) {
      COMPARED_AFTER.lastIndex = start + inner.length + 2;
      if (COMPARED_AFTER.test(beforePairs)) {
        note('named_value', inner);
        return `${q}${MARK}${q}`;
      }
    }
    // A literal holding nothing but a hex or token-like value, as in `const key = "9f86d081..."`.
    if (isSecretShapedLiteral(inner)) {
      note('token_like', inner);
      return `${q}${MARK}${q}`;
    }
    const lone = LONE_PAIR.exec(inner);
    if (lone) {
      const value = lone[3] as string;
      const end = start + inner.length + 1;
      const near = beforePairs.slice(Math.max(0, start - COOKIE_CONTEXT), end);
      const aboutCookies = /cookie/i.test(near) || COOKIE_ATTRIBUTE_AFTER.test(beforePairs.slice(end, end + COOKIE_CONTEXT));
      if (!aboutCookies || COOKIE_ATTRIBUTES.has((lone[2] as string).toLowerCase()) || !value.trim() || isMarker(value) || onlyPlaceholders(value)) return null;
      note('cookie_value', value);
      return `${q}${lone[1]}${MARK}${q}`;
    }
    const match = COOKIE_PAIR_IN_LITERAL.exec(inner);
    if (!match) return null;
    const value = match[2] ?? '';
    if (!value.trim() || value === MARK || onlyPlaceholders(value)) return null;
    note('cookie_value', value);
    return `${q}${match[1]}${MARK}${inner.slice((match[1] ?? '').length + value.length)}${q}`;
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
 * How far past the clip `redactClipped` reads. A secret is often recognized by what follows it
 * (the `@` after a URL's credentials, the domain after an email's local part, the rest of a
 * token that is too short to recognize alone), so the text is redacted a little past where it
 * will be cut, and only then cut. It is a fixed amount, so the cost stays bounded however long
 * the text is.
 */
const LOOKAHEAD = 256;
/**
 * Characters a secret, or the context that marks one, can be made of. When the window ends inside
 * a run of them, the run may be a secret whose context lies past the window, so it is dropped whole.
 */
const WINDOW_RUN_CH = /[A-Za-z0-9+/=_.~%$:@-]/;
const MARKER_START = '[redacted';

/**
 * Redacts a text and clips the result to `max` characters, with `...` when anything was cut off.
 * Only the first `max` characters and a fixed look-ahead are read, so redaction costs the same
 * however long the text is, and clipping never shows what redacting the whole text would have
 * removed: the text is redacted before it is clipped, with enough after the clip to recognize a
 * secret by what follows it.
 */
export function redactClipped(input: string, max: number, mode: RedactionMode = 'output'): Redacted {
  return redactWindow(input, max, (window) => redactText(window, mode));
}

/**
 * `redactClipped` with the redaction supplied by the caller: `redact` gets the window of the text
 * to redact, and its text is then clipped to `max`.
 */
export function redactWindow<T extends { text: string }>(input: string, max: number, redact: (window: string) => T): T {
  let window = input;
  if (input.length > max + LOOKAHEAD) {
    let end = max + LOOKAHEAD;
    // A run that the window's end cuts through is treated as removed to the end.
    if (WINDOW_RUN_CH.test(input[end] ?? '')) {
      while (end > 0 && WINDOW_RUN_CH.test(input[end - 1] ?? '')) end--;
    }
    window = input.slice(0, end);
  }
  const result = redact(window);
  const cut = window.length < input.length;
  return { ...result, text: clipMarked(result.text, max, cut) };
}

/**
 * Clips redacted text to `max` characters. A marker the clip would cut in two is left out whole,
 * so a clipped text never ends in half a marker.
 */
function clipMarked(text: string, max: number, cut: boolean): string {
  if (text.length <= max && !cut) return text;
  let end = Math.max(0, max - 3);
  if (end < text.length) {
    const marker = text.lastIndexOf(MARKER_START, end - 1);
    if (marker >= 0 && end > marker) {
      const close = text.indexOf(']', marker);
      if (close === -1 || close >= end) end = marker;
    }
  }
  return `${text.slice(0, Math.min(end, text.length))}...`;
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

/**
 * Also removes, from text derived from the same source (a model's explanation of a line), every
 * value the redactor removed from that source. Values shorter than 4 characters are too likely
 * to match ordinary words, and are left to the redactor's own rules; so are values that are only
 * the name of a field (see isKeyName).
 */
export function scrubValues(input: string, values: readonly string[]): { text: string; count: number } {
  return valueScrubber(values)(input);
}

/** Words that names of secrets, and of the fields around them, are made of. */
const KEY_WORDS = new Set(
  ('password passwords passwd passphrase pwd pass pw secret secrets token tokens key keys api apikey credential credentials auth authtoken authorization authentication ' +
    'authenticate bearer basic digest session sessions sessionid cookie cookies csrf xsrf jwt oauth signature salt dsn connection string user username usernames email login ' +
    'signin sign in id name value header field type access accesstoken refresh refreshtoken private public client server admin db database app x new old current confirm confirmation ' +
    'repeat reset forgot change invalid missing required encryption signing passcode pin').split(' '),
);

/**
 * Whether a value is itself only a name of such a field: `{ password: 'password' }` names a form
 * field, `'x-api-key'` a header. It is removed where it stands, but taking the word out of every
 * other line would hide code that holds no secret.
 */
export function isKeyName(value: string): boolean {
  if (value.length > 60) return false;
  const words = value.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.length > 0 && words.every((word) => KEY_WORDS.has(word));
}

export type Scrubber = (input: string) => { text: string; count: number };

/**
 * Prepares `scrubValues` for one list of values, to apply to many texts. A file can hold tens of
 * thousands of removed values, so they are put once into one automaton (Aho-Corasick) and each
 * text is then scrubbed in a single pass whose cost does not depend on how many values there are.
 * Every character covered by some value is removed; overlapping or adjacent values become one
 * marker. `count` is the number of markers put in.
 */
export function valueScrubber(values: readonly string[]): Scrubber {
  const unique = new Set<string>();
  for (const value of values) {
    const v = value.trim();
    if (v.length >= 4 && !isKeyName(v)) unique.add(v);
  }
  if (unique.size === 0) return (input) => ({ text: input, count: 0 });

  // goto[n]: transitions of node n; fail[n]: its failure link; longest[n]: the length of the
  // longest value that ends at node n, itself or through its failure links (0 for none).
  const goto: Array<Map<string, number>> = [new Map()];
  const depth: number[] = [0];
  const longest: number[] = [0];
  for (const value of unique) {
    let node = 0;
    for (const ch of value) {
      let next = goto[node]!.get(ch);
      if (next === undefined) {
        next = goto.length;
        goto.push(new Map());
        depth.push(depth[node]! + ch.length);
        longest.push(0);
        goto[node]!.set(ch, next);
      }
      node = next;
    }
    longest[node] = depth[node]!;
  }
  const fail = new Int32Array(goto.length);
  const queue: number[] = [];
  for (const child of goto[0]!.values()) queue.push(child);
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head]!;
    for (const [ch, child] of goto[node]!) {
      let f = fail[node]!;
      while (f !== 0 && !goto[f]!.has(ch)) f = fail[f]!;
      const target = goto[f]!.get(ch);
      fail[child] = target !== undefined && target !== child ? target : 0;
      if (longest[child] === 0) longest[child] = longest[fail[child]!]!;
      queue.push(child);
    }
  }

  return (input) => {
    // reach[i] > 0: some value covers position i. Built from the longest value ending at each position.
    const cover = new Int32Array(input.length + 1);
    let node = 0;
    let any = false;
    for (let i = 0; i < input.length; ) {
      const code = input.codePointAt(i)!;
      const ch = String.fromCodePoint(code);
      i += ch.length;
      while (node !== 0 && !goto[node]!.has(ch)) node = fail[node]!;
      node = goto[node]!.get(ch) ?? 0;
      const len = longest[node]!;
      if (len > 0) {
        cover[i - len] = cover[i - len]! + 1;
        cover[i] = cover[i]! - 1;
        any = true;
      }
    }
    if (!any) return { text: input, count: 0 };
    let text = '';
    let count = 0;
    let open = 0;
    let from = 0;
    for (let i = 0; i <= input.length; i++) {
      const before = open;
      open += cover[i]!;
      if (before === 0 && open > 0) {
        text += input.slice(from, i) + MARK;
        count += 1;
      } else if (before > 0 && open === 0) {
        from = i;
      }
    }
    return { text: text + input.slice(from), count };
  };
}

/** Words of the messages an app shows, on top of KEY_WORDS: a text made only of these holds no value. */
const MESSAGE_WORDS = new Set(
  ('a an the is are was not no or and of for to in on by with your you this that must be been has have wrong incorrect bad expired failed failure error denied forbidden ' +
    'unauthorized found already exists does did please try again too many cannot could unknown empty set get html json text').split(' '),
);
/** Words that hold no value by themselves, in lowercase: also what may stay of a line an app printed (see checks/output-lines.ts). */
export const PLAIN_WORDS: ReadonlySet<string> = new Set([...KEY_WORDS, ...MESSAGE_WORDS]);
/** Fixed words of a language, a protocol or a library: algorithms, encodings, methods, types, header names. */
const FIXED_WORD =
  /^(?:\*|get|post|put|patch|delete|head|options|hex|ascii|binary|buffer|use strict|localhost|127\.0\.0\.1|0\.0\.0\.0|lax|strict|same-origin|no-store|no-cache|nosniff|aes-\d+-[a-z]{3}|(?:text|application|image|multipart)\/[a-z0-9.+-]+|(?:x|access-control|content|cache|cross-origin|strict|www|referrer|permissions|accept|user|if|set)(?:-[a-z]+)+)$/i;
/**
 * What findings are about and no secret looks like: a version (`^4.17.4`; a number without a dot
 * can be a PIN), published ports and addresses (`5432:5432`, `0.0.0.0/0`), an amount or a time
 * (`500mb`, `365d`), a TLS version or a cipher (`TLSv1.1`, `RC4-SHA`).
 */
const FACT = new RegExp(
  `^(?:${[
    '[\\^~<>=]{0,2} ?v?\\d{1,8}(?:\\.(?:\\d{1,8}|x|\\*)){1,3}(?:[-+.](?:alpha|beta|rc|pre|preview|next|canary|dev|snapshot|final|release|lts|slim|alpine|incompatible)(?:[.-]?\\d{1,4}){0,2})?',
    '(?:\\d{1,3}(?:\\.\\d{1,3}){3}(?:\\/\\d{1,2}|(?::\\d{1,5}){1,2})|\\d{2,5}:\\d{2,5})(?:\\/(?:tcp|udp))?',
    '\\d{1,5} ?(?:ms|[smhdwy]|secs?|seconds?|mins?|minutes?|hours?|days?|weeks?|months?|years?|[kmg]i?b?|bytes|px|%)',
    '(?:tls|ssl)v?\\d(?:[._]\\d)?(?:_method)?',
    '(?:rc4|3?des3?|aes-?\\d{3})(?:-[a-z]{2,6}\\d{0,3}){0,3}',
  ].join('|')})$`,
  'i',
);
/** The host of an address, under an ending that says it is one, or the address of a machine. */
const HOST = '(?:localhost|\\d{1,3}(?:\\.\\d{1,3}){3}|(?:[a-z0-9-]{1,63}\\.){1,6}(?:com|org|net|io|dev|app|co|ai|eu|uk|de|fr|es|it|nl|example|test|invalid|local|internal))';
/** An address without a user name or a query, which are where one holds a secret. Its path is looked at by itself. */
const PLAIN_ADDRESS = new RegExp(`^(?:(?:https?|wss?)://)?${HOST}(?::\\d{1,5})?((?:/[\\w.:*-]{0,40}){0,12})$`, 'i');

/** A part of a path in an address that may be a key: a web hook has one there. */
function isOpaquePart(part: string): boolean {
  return isTokenLike(part) || (part.length > 8 && /[0-9]/.test(part));
}

/** What stands before a value that names one of a known set: an image, an action, a role, an event, a folder, a route. */
const NAMES_A_KIND = new RegExp(
  `(?:${[
    '(?<![\\w-])["\']?(?:image|uses|runs-on|kind|roles?|acl|NODE_ENV|algorithms?|ciphers?|[\\w-]{0,30}(?:version|protocols?|_type))["\']?\\s{0,20}(?:[:=]|[!=]==?)\\s{0,20}\\[?',
    '\\.(?:addEventListener|on|once|emit)\\(',
    '\\bpath\\.(?:join|resolve)\\([^()]*',
    '@(?:Get|Post|Put|Patch|Delete|All|Controller|(?:Get|Post|Put|Patch|Delete|Request)Mapping)\\(',
  ].join('|')})$`,
  'i',
);
/** What stands before a literal that names a module, a property, a parameter or a cookie. */
const NAMES_SOMETHING = /(?:\brequire\s?\(\s?|\bimport\s?\(?\s?|\bfrom\s|[A-Za-z0-9_$)\]]\[\s?|\.(?:cookie|get|has|header|param|getenv|getItem|getHeader|getParameter)\s?\(\s?)$/;
const SQL = /^\s*(?:select\s|insert\s+into\s|update\s+\S+\s+set\s|delete\s+from\s)/i;
/** An apostrophe inside a word of a comment (`don't`): it opens no string, so another character stands in for it. */
const APOSTROPHE = /(?<=[a-z]{2}|\bI)'(?=(?:t|s|re|ll|ve|d|m)\b(?!'))/gi;
const APOSTROPHE_STAND_IN = '\ue000';
const UNQUOTED_SETTING = /^(\s*(?:export\s+|-\s+)?[\w.-]{1,100}\s{0,20}[=:]\s{0,20})([^\s"'`#]+)(?=\s|$)/;

/** `sid=`: a name in one of the usual spellings, with its value still to come. */
const NAME_OF_NEXT = /^(?:[a-z]{1,20}(?:[A-Z][a-z]{1,20}){0,4}|[A-Z]{1,20})(?:[_.-][A-Za-z]{1,20}){0,4}=$/;

/** `; Path=/; SameSite=Lax`: how a cookie is set, which is what a finding about it is about. */
function isCookieAttribute(part: string): boolean {
  const [name = '', ...value] = part.split('=');
  return part.trim() === '' || (COOKIE_ATTRIBUTES.has(name.trim().toLowerCase()) && /^[\w./:, +-]{0,60}$/.test(value.join('=')) && !value.some(isTokenLike));
}

/** A word outside quotes, and the pieces of one: `admin:abc`, `--code=abc`, the parts of an address. */
const UNQUOTED_WORD = /[^\s,;()[\]{}<>|"'`]+/g;
const WORD_PIECE = /[^=:/?&]+/g;
/** What every word that is hidden has. Most words do not, and are passed over by this alone. */
const HAS_MIXTURE = /[0-9!$]|[a-z][A-Z]/;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]{4,18}(?:Z|[+-]\d\d:?\d\d)?$/i;
/**
 * A date, a variable, an escaped character or the marks of a pattern (`^release-.*$`) inside a word, and
 * the time and commit Go puts in a version. A variable in small letters is told by what is around it
 * (`$user@$host`): `Pa$sword` has none.
 */
const NO_PART_OF_VALUE =
  /\d{4}-\d\d-\d\d|\$\{[^{}]{0,60}\}|\$[A-Z_][A-Z0-9_]*(?![a-z])|(?<![^@:/=.,-])\$[a-z_][A-Za-z_]{0,60}\d{0,2}(?![^@:/=.,-])|%[0-9A-F]{2}|^\^|\.[*+]|(?<=^\^.*|[*+])\$$|(?<![A-Za-z0-9])\d{14}-[0-9a-f]{12}(?![A-Za-z0-9])/g;
/** Names that have a number of any length after them: `python311`, `RFC7231`, `AES256`. */
const NUMBERED_NAME = /(?<![A-Za-z0-9])([A-Za-z]{1,9})-?\d{1,5}(?![a-z0-9])/g;
const NUMBERED_NAMES = new Set(
  ('sha md hs rs es aes rsa des utf iso rfc cve cwe pkcs ed curve x secp nistp blake http h ipv int uint float base oauth python py php jdk java ruby node ubuntu debian win windows amd arm port ' +
    'chacha xchacha salsa poly camellia keccak hmacsha hmacmd postgres manylinux server worker').split(' '),
);
/** Names with a number in the middle. */
const FIXED_NUMBERED =
  /(?<![A-Za-z0-9])(?:utf8mb[34]|(?:sha\d{1,3}|md5)(?:sum|crypt|with[a-z]{2,8})|blake2[bs]p?|pbewith[a-z]{2,8}\d{1,3}and[a-z]{2,9}\d{0,3}|ghsa(?:-[a-z0-9]{4}){3}|base64url|x86_64|arm64v8|secp256[kr]1|log4j2?|neo4j|k8s|i18n|l10n|a11y)(?![A-Za-z0-9])/gi;
/**
 * How names have numbers: a few digits in one place after a word (`web2`, `page2Html`), a unit or a
 * short word after digits (`512Mi`, `2xlarge`), and the id of a commit. A password mixes them in
 * other ways. Capitals in a row are always one piece: with several ways to cut them, a word of
 * fifty capitals took a minute.
 */
const NAME_SHAPED = /^(?:(?!\D+\d+\D+\d)[A-Za-z]?[a-z]*\d{0,2}(?:(?:[A-Z][a-z]+|[A-Z]{2,5}(?![A-Z])|V(?=\d))\d{0,2})*|[A-Z]+\d{0,2}|\d+[A-Za-z]{0,3}|\d{1,2}[a-z]+|\d+x\d+|0x[0-9A-Fa-f]+|[0-9a-f]{40})$/;
/**
 * A line that speaks of signing in, one that gives a setting its value, or a row of a CSV file.
 * There `hunter2`, a word with a number after it, is not taken for a name.
 */
const ABOUT_SIGN_IN =
  /\b(?:log(?:ged)?[ -]?in|logon|sign(?:ed)?[ -]?in|passw(?:or)?ds?|credentials?)\b|(?<![\w./-])(?:admin|root)(?![\w./@-])|^\s*(?:ENV|ARG|setenv)\s|^(?:\[redacted email\]|[^\s,=])+(?:,(?:\[redacted email\]|[^\s,=])*){2,}$/i;
const WORD_THEN_NUMBER = /^[A-Za-z]{4,}\d{1,2}$/;

/** Whether small and capital letters change places too often for a name: `kJhGfDs`, but not `makeIdFor` or `iPhone`. */
function isScrambled(part: string): boolean {
  if (part.length < 8 || !/[a-z]/.test(part) || !/[A-Z]/.test(part)) return false;
  return (part.match(/[A-Z][a-z]+|[a-z]+|[A-Z]+(?![a-z])/g) ?? []).filter((run) => run.length <= 2).length >= 3;
}

/** Whether symbols of different kinds stand in one word, as in `p@ss#word`. One kind can also be `user@host`, `page#part` or `%Y%m%d`. */
function hasSymbolsOfPasswords(text: string): boolean {
  return text.length >= 8 && new Set(text.match(/[!@#$%^*]/g) ?? []).size >= 2;
}

/** Whether a piece of a word without quotes may be a value: its letters and digits are mixed as in no name. */
function isUnquotedValue(piece: string, aboutSignIn: boolean): boolean {
  // Too long for a name, and for the patterns below.
  if (piece.length > 200) return /[0-9]/.test(piece) && /[A-Za-z]/.test(piece);
  const text = piece.replace(NO_PART_OF_VALUE, ' ');
  if (/[A-Za-z]/.test(text) && (hasSymbolsOfPasswords(text) || text.split(/[^A-Za-z0-9]+/).some(isScrambled))) return true;
  if (!isSpokenValue(piece)) return false;
  const parts = text
    .replace(FIXED_NUMBERED, ' ')
    .replace(NUMBERED_NAME, (whole, name: string) => (NUMBERED_NAMES.has(name.toLowerCase()) ? ' ' : whole))
    .split(/[^A-Za-z0-9!$]+/);
  const mixed = parts.filter((part) => /[A-Za-z0-9][!$]{1,3}[A-Za-z0-9]/.test(part) || (/[0-9]/.test(part) && !NAME_SHAPED.test(part.replace(/[!$]+/g, ''))));
  return mixed.join('').length >= 6 || (aboutSignIn && parts.some((part) => WORD_THEN_NUMBER.test(part)));
}

/**
 * Hides the words of a text outside code that may be a value, but not one that names an image, an
 * action or another of the kinds above. `before` is what stands before the text. The marks of a
 * list or of bold text around a value stay, and are no part of what `hide` gets.
 */
function hideWords(text: string, before: string, aboutSignIn: boolean, hide: (value: string) => string): string {
  return text.replace(UNQUOTED_WORD, (word, at: number) => {
    if (!HAS_MIXTURE.test(word) || TIMESTAMP.test(word)) return word;
    if (word.length <= 200 && isHarmlessLiteral(word.replace(/[.:!?]+$/, ''))) return word;
    // In a path a word with a number after it is a name wherever it stands.
    const numberMayBePartOfValue = aboutSignIn && !/(?:^|[=:])[.~]{0,2}\//.test(word);
    // The name of a function that is called: `Base.encode16(`.
    if (text[at + word.length] === '(' && /^\.?[A-Za-z_][\w.:]{0,100}$/.test(word)) return word;
    return word.replace(WORD_PIECE, (piece, pieceAt: number) => {
      if (piece.length < 6 || !HAS_MIXTURE.test(piece)) return piece;
      // An option may have its value right after it: `-pabc`.
      const [start = ''] = /^(?:-[A-Za-z](?=\$|.{6})|[-*_~+>]{0,4})/.exec(piece) ?? [];
      const end = /(?:[*_~.!]{1,6})?$/.exec(piece.slice(-6))?.[0] ?? '';
      const value = piece.slice(start.length, piece.length - end.length);
      if (!isUnquotedValue(value, numberMayBePartOfValue)) return piece;
      const context = `${before.slice(-60)}${text.slice(Math.max(0, at + pieceAt - 60), at + pieceAt)}`;
      // The first test is only for speed: a kind is named before one of these.
      if (/[:=[(]\s{0,20}$/.test(context.slice(-21)) && NAMES_A_KIND.test(context)) return piece;
      // A `!` at the end may belong to the value.
      return `${start}${hide(value)}${end.replaceAll('!', '')}`;
    });
  });
}

/** What stands after the `#` of a line of C that is no comment. */
const DIRECTIVE = '(?:define|undef|include|import|if|ifdef|ifndef|elif|else|endif|pragma|error|warning|region|endregion)\\b';
/** Where a comment starts in a line of code whose quoted texts are blanked out. A `#` may have its first word right after it. */
const COMMENT = new RegExp(`(?<!:)\\/\\/|\\/\\*|<!--|(?:^|\\s)(?:#|--)\\s|^\\s*\\*\\s|^\\s*#(?=[A-Za-z])(?!${DIRECTIVE})`);
/**
 * The text of a page: before the first tag of a line, after a tag, and between a placeholder and a tag. And
 * a pattern that matches one fixed word: `/^abc$/`.
 */
const WORDS_IN_CODE =
  /^[^<>{}=;]{1,1000}(?=<(?:\/|(?:br|a|b|i|em|strong|code|span|small)\b))|(?<=<\/?[a-z][a-z0-9-]{0,20}(?:\s[^<>]{0,200})?>)[^<>{}]{1,1000}|(?<=[>}])[^<>{}]{1,1000}(?=<\/)|(?<=\/\^)[\w-]{6,200}(?=\$\/)/g;
/** A line of three words or more without anything code is made of: a comment or a text over several lines. */
const NO_CODE = new RegExp(`^(?=\\s*\\S+\\s+\\S+\\s+\\S)(?!\\s*(?:#${DIRECTIVE}|import\\s|from\\s+\\S+\\s+import\\s))[^(){}[\\];=<>]*$`);
/** A row of a database dump: three fields or more with tabs between them. */
const DUMP_ROW = /^[^\s][^\t]*\t[^\t]*\t/;
/** Words that languages put before or after another word. */
const CODE_WORDS =
  'abstract|and|any|as|assert|async|await|begin|bool|boolean|break|by|case|catch|char|class|const|constructor|continue|declare|def|default|defer|delete|do|double|elif|else|end|enum|except|export|extends|extern|false|final|finally|float|fn|for|from|func|function|get|global|go|if|impl|implements|import|in|infer|inline|instanceof|int|interface|internal|into|is|keyof|lambda|let|local|long|match|module|mut|namespace|new|none|not|null|number|object|of|or|override|package|pass|private|protected|protocol|pub|public|raise|readonly|register|require|return|returns|satisfies|self|set|short|signed|static|string|struct|super|switch|then|this|throw|throws|trait|true|try|type|typedef|typeof|union|unknown|unless|unsafe|unsigned|until|use|using|val|var|virtual|void|when|where|while|with|yield';
const TAG = /<\/?[A-Za-z]/;
/** Two ordinary words one after the other, as in the text of a page (`Demo login: demo / abc (read only)`). */
const SENTENCE = new RegExp(`(?<![^\\s(])(?!(?:${CODE_WORDS})\\b)[A-Za-z][a-z']+ (?!(?:${CODE_WORDS})\\b)[a-z]{2,}(?![\\w$(./-]|\\s{0,3}=)`);

/** The line with its marks and the inside of its quoted texts blanked out, each character where it was. */
function blankLiterals(line: string): string {
  const unmarked = line.replace(/\[redacted[a-z ]{0,20}\]/g, (mark) => '_'.repeat(mark.length));
  return mapLiterals(unmarked, false, (q, inner) => `${q}${'_'.repeat(inner.length)}${q}`);
}

/** What a comment over several lines begins and ends with. Python describes its code in a text between `"""`. */
const COMMENT_ENDS: Record<string, string> = { '/*': '*/', '<!--': '-->', '"""': '"""' };
const COMMENT_STARTS = /(?<!:)\/\/|\/\*|<!--|"""|["'`]/g;
const linesInComments = new WeakMap<readonly string[], ReadonlySet<number>>();

/**
 * The lines (1-based) of a file of code that begin inside a comment. One that never ends is none,
 * since `/*` can also be part of a pattern. Found once for a file, however many of its lines are cited.
 */
export function linesInsideComments(lines: readonly string[]): ReadonlySet<number> {
  const known = linesInComments.get(lines);
  if (known) return known;
  const inside = new Set<number>();
  let end = '';
  let sinceStart: number[] = [];
  for (const [i, line] of lines.entries()) {
    if (end !== '') sinceStart.push(i + 1);
    const dead = new Set<string>();
    for (let at = 0; at < line.length; ) {
      if (end !== '') {
        const close = line.indexOf(end, at);
        if (close === -1) break;
        for (const n of sinceStart) inside.add(n);
        sinceStart = [];
        at = close + end.length;
        end = '';
        continue;
      }
      COMMENT_STARTS.lastIndex = at;
      const start = COMMENT_STARTS.exec(line);
      if (!start || start[0] === '//') break;
      at = start.index + start[0].length;
      end = COMMENT_ENDS[start[0]] ?? '';
      if (end !== '' || dead.has(start[0])) continue;
      const close = literalEnd(line, start.index);
      if (close === -1) dead.add(start[0]);
      else at = close + 1;
    }
  }
  linesInComments.set(lines, inside);
  return inside;
}

/** Whether a quoted text in code can be shown: it is a route, a fact or a name, or made of words that hold no value. */
export function isHarmlessLiteral(inner: string): boolean {
  // A placeholder names a value. One with a literal in it is left in, and so is not harmless.
  const text = inner.replace(/\$\{[^{}"'`]*\}/g, '').trim();
  // Too short to be worth hiding, or to be told from an ordinary letter or number in other text.
  if (text.length <= 3) return true;
  if (text.length > 200) return false;
  if (isMarker(text) || KEPT_WORDS.has(text.toLowerCase()) || TYPE_NAMES.has(text) || FIXED_WORD.test(text) || /^[-=_*.,:;|/<>()[\]{}+\s]+$/.test(text)) return true;
  // A number alone can be a PIN; `sha256` and `utf-8` say how something is done.
  if (/^[a-z]{2}/i.test(text) && TECHNICAL_WORD.test(text)) return true;
  if (FACT.test(text) || NAME_OF_NEXT.test(text) || (text.includes(';') && text.split(';').every(isCookieAttribute))) return true;
  const address = PLAIN_ADDRESS.exec(text);
  if (address) return !(address[1] ?? '').split('/').some(isOpaquePart);
  if (/^(?:<\/?[a-z][a-z0-9]{0,20}>\s*)+$/i.test(text)) return true;
  if (/^\.{0,2}\/[\w.:*/-]*$/.test(text)) return !text.split('/').some(isTokenLike);
  const words = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.length > 0 && words.every((word) => KEY_WORDS.has(word) || MESSAGE_WORDS.has(word));
}

/**
 * Hides the quoted literals of a line of a repository file that may be a value: a line cited as a
 * problem can hold a secret under a name, or in a place, that no pattern knows
 * (`createPool('db', 'root', 'abc')`). What a reader needs to follow the line stays: names,
 * routes, plain addresses, versions and amounts, SQL without its values, placeholders, fixed words
 * and very short text. Outside code (a README, a shell script, YAML, CSV, a comment) a value needs
 * no quotes, so there the words that may be one are hidden as well. A value that is an ordinary
 * word or only a number cannot be told from other words and numbers, and stays. `insideComment`: the
 * line of code begins inside a comment (see linesInsideComments). `hidden` holds the hidden texts,
 * to scrub other text about the line; it is never stored.
 */
export function hideLiterals(line: string, mode: RedactionMode, insideComment = false): { text: string; hidden: string[] } {
  const hidden: string[] = [];
  const kept = new Set<string>();
  const restore = (text: string) => text.replaceAll(APOSTROPHE_STAND_IN, "'");
  const hide = (inner: string): string => {
    if (isHarmlessLiteral(inner)) return inner;
    hidden.push(restore(inner));
    // `'-pabc'` in a list of arguments: text about it names the value without the option.
    if (/^-[A-Za-z]\S{4,}$/.test(inner)) hidden.push(restore(inner.slice(2)));
    return MARK;
  };
  const hideNested = (text: string): string => mapLiterals(text, true, (q, inner, closed) => `${q}${hide(inner)}${closed ? q : ''}`);
  const shown = (q: string, inner: string, before: string, after: string): string => {
    if (inner.length <= 100 && /^[@\w$./:-]+$/.test(inner) && !isTokenLike(inner)) {
      // In JSON and YAML the names are quoted too. In code such a name can be the secret of a table.
      if (NAMES_SOMETHING.test(before) || NAMES_A_KIND.test(before) || (mode === 'output' && /^\s*:/.test(after) && !/[0-9]/.test(inner))) {
        kept.add(inner);
        return inner;
      }
    }
    // `sid=abc; Path=/` in one piece: only the value of the cookie goes.
    const cookie = /^([\w.-]{1,64}=)([^;]*)(;.*)$/.exec(inner);
    if (cookie && (cookie[3] ?? '').split(';').every(isCookieAttribute)) return `${cookie[1]}${hide(cookie[2] ?? '')}${cookie[3]}`;
    if (SQL.test(inner)) return hideNested(inner).replace(/([=<>(,]\s{0,20})([0-9][\w.]{3,})/g, (_whole, head: string, value: string) => `${head}${hide(value)}`);
    // Text between placeholders is hidden piece by piece, and so are the literals inside them.
    if (q === '`') return inner.split(/(\$\{[^{}]*\})/).map((part, i) => (i % 2 === 1 ? hideNested(part) : hide(part))).join('');
    return hide(inner);
  };
  const source = line.replace(APOSTROPHE, APOSTROPHE_STAND_IN);
  const text = mapLiterals(source, true, (q, inner, closed, start) => {
    const end = start + inner.length + 2;
    return `${q}${shown(q, inner, source.slice(Math.max(0, start - 40), start), source.slice(end, end + 20))}${closed ? q : ''}`;
  });
  // A quote inside a regular expression or a comment shifts which quotes belong together: a
  // single word left between two quotes is then the inside of a literal.
  const rest = text.replace(/(?<=(["'`]))(?![.+=:?&|<>!*$])[^\s"'`(),;[\]{}]+(?=\1)/g, (inner) => (kept.has(inner) ? inner : hide(inner)));
  // `SIGNER=abc123` in a settings file has no quotes.
  const settled = mode === 'output' ? rest.replace(UNQUOTED_SETTING, (whole, head: string, value: string) => (isSpokenValue(value) && !NAMES_A_KIND.test(head) ? `${head}${hide(value)}` : whole)) : rest;
  const aboutSignIn = ABOUT_SIGN_IN.test(settled);
  const words = (part: string, before = ''): string =>
    hideWords(part, before, aboutSignIn, (value) => {
      hidden.push(restore(value));
      return MARK;
    });
  // In code few places have words that are no code, and a comment is one of them.
  const blanked = blankLiterals(settled);
  const comment = COMMENT.exec(blanked)?.index ?? settled.length;
  const beforeComment = blanked.slice(0, comment);
  const isText = mode === 'output' || insideComment || NO_CODE.test(blanked) || DUMP_ROW.test(blanked) || (!TAG.test(beforeComment) && SENTENCE.test(beforeComment));
  if (!isText) {
    const code = settled.slice(0, comment).replace(WORDS_IN_CODE, (part) => words(part));
    return { text: restore(code + words(settled.slice(comment))), hidden };
  }
  // The quoted texts were looked at above, and stay as they are now.
  let shownText = '';
  let from = 0;
  mapLiterals(settled, true, (_q, inner, closed, start) => {
    shownText += words(settled.slice(from, start), settled.slice(Math.max(0, from - 60), from));
    from = start + inner.length + (closed ? 2 : 1);
    shownText += settled.slice(start, from);
    return null;
  });
  shownText += words(settled.slice(from), settled.slice(Math.max(0, from - 60), from));
  return { text: restore(shownText), hidden };
}

/** Files whose lines are code, where an unquoted value after a name is an expression. */
const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|html?|s?css|py|rb|go|rs|java|kt|scala|swift|php|cs|c|h|cc|cpp|hpp|sql)$/i;
/** Other code. Its named values are redacted as in output, to be safe, but its words are those of code. */
const OTHER_CODE_FILE = /\.(?:sol|lua|exs?|erl|dart|groovy|gradle|clj|hs|zig|pl|pm)$/i;

/**
 * How to redact text from a repository file. Anything not known to be code (`.env`, YAML, shell,
 * properties) is read like output: there `DB_PASSWORD=abc` holds the secret itself, unquoted.
 */
export function modeForFile(filePath: string): RedactionMode {
  return CODE_FILE.test(filePath) ? 'source' : 'output';
}

/** How `hideLiterals` reads the lines of a file. */
export function literalsModeForFile(filePath: string): RedactionMode {
  return OTHER_CODE_FILE.test(filePath) ? 'source' : modeForFile(filePath);
}

/** Merges two redaction lists into at most `max` entries for an evidence record. */
export function mergeRedactions(a: readonly string[], b: readonly string[], max = 20): string[] {
  return [...a, ...b].slice(0, max).map((entry) => (entry.length > 200 ? `${entry.slice(0, 197)}...` : entry));
}
