import { isHarmlessLiteral, isKeyName, isSpokenValue, literalsModeForFile } from '../redact.ts';
import type { Severity } from '../contract.ts';
import type { SourceFile } from '../ports.ts';

/**
 * Finds passwords, keys and tokens that are written into the files of a repository, in any language:
 *  - values in a format that one service gives out (`AKIA…`, `ghp_…`) and private key blocks, by the
 *    format alone;
 *  - values given to a name that says what they are (`DB_PASSWORD=…`, `jwtSecret: '…'`), and passwords in
 *    addresses and connection strings, when the value does not look like a placeholder or a name.
 *
 * A hit says where a value stands and never carries it further than the caller, which must not
 * store it. Every pattern is bounded or starts at a fixed prefix, so reading stays linear in the size of
 * the source, whatever is in it (see `redact.ts`).
 */
export interface SecretHit {
  /** Which rule found it. Part of the finding's key: do not rename one without a new check version. */
  rule: string;
  /** What it looks like, for a sentence: "an AWS access key". */
  what: string;
  severity: Severity;
  /** The setting, variable or field it is given to, when it has one. */
  name: string | null;
  /** 1-based. */
  line: number;
  /** Where the statement about it begins, and where the value itself stands, in the file. */
  from: number;
  start: number;
  end: number;
}

interface TokenRule {
  rule: string;
  what: string;
  severity: Severity;
  /** One of these is in every match. Looked for first, because most files have none. */
  hints: readonly string[];
  pattern: RegExp;
}

/** Formats that a service gives its keys, so that the value says by itself what it is. */
const TOKEN_RULES: readonly TokenRule[] = [
  // The key id is no secret by itself. It is reported because the key stands next to it, or is in use elsewhere.
  { rule: 'aws-access-key', what: 'an AWS access key', severity: 'high', hints: ['AKIA', 'ASIA'], pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z2-7]{16}(?![A-Za-z0-9])/g },
  // Installation tokens are `ghs_<app id>_<JWT>` since October 2026.
  { rule: 'github-token', what: 'a GitHub token', severity: 'high', hints: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'], pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,255}|ghs_\d{1,12}_eyJ[\w.-]{40,2000}|github_pat_\w{60,255})/g },
  { rule: 'gitlab-token', what: 'a GitLab token', severity: 'high', hints: ['gl'], pattern: /(?<![A-Za-z0-9])gl(?:pat|oas|dt|rt|rtr|cbt|ptt|ft|imt|agent|wt|soat|ffct)-[\w.-]{20,300}/g },
  { rule: 'slack-token', what: 'a Slack token', severity: 'high', hints: ['xox', 'xapp-'], pattern: /(?<![A-Za-z0-9])(?:xox[abeoprs]-[A-Za-z0-9-]{20,300}|xapp-\d-[A-Z0-9]{5,20}-\d{5,20}-[a-z0-9]{20,100})/g },
  { rule: 'slack-webhook', what: 'a Slack webhook address', severity: 'medium', hints: ['hooks.slack.com/'], pattern: /(?<=https:\/\/)hooks\.slack\.com\/(?:services|workflows|triggers)\/[\w+/-]{30,200}/g },
  { rule: 'discord-webhook', what: 'a Discord webhook address', severity: 'medium', hints: ['/api/webhooks/'], pattern: /(?<=https:\/\/(?:(?:ptb|canary)\.)?)discord(?:app)?\.com\/api\/webhooks\/\d{15,22}\/[\w-]{40,100}/g },
  { rule: 'stripe-live-key', what: 'a live Stripe key', severity: 'high', hints: ['k_live_'], pattern: /(?<![A-Za-z0-9])[rs]k_live_[A-Za-z0-9]{16,250}/g },
  { rule: 'stripe-test-key', what: 'a Stripe key for test mode', severity: 'low', hints: ['k_test_'], pattern: /(?<![A-Za-z0-9])[rs]k_test_[A-Za-z0-9]{16,250}/g },
  { rule: 'stripe-webhook-secret', what: 'a Stripe webhook signing secret', severity: 'medium', hints: ['whsec_'], pattern: /(?<![A-Za-z0-9])whsec_[A-Za-z0-9+/=]{24,200}/g },
  { rule: 'anthropic-key', what: 'an Anthropic key', severity: 'high', hints: ['sk-ant-'], pattern: /(?<![A-Za-z0-9])sk-ant-[a-z0-9]{3,12}-[\w-]{40,300}/g },
  { rule: 'openrouter-key', what: 'an OpenRouter key', severity: 'high', hints: ['sk-or-v1-'], pattern: /(?<![A-Za-z0-9])sk-or-v1-[0-9a-f]{64}/g },
  { rule: 'openai-key', what: 'an OpenAI key', severity: 'high', hints: ['sk-proj-', 'sk-svcacct-', 'sk-admin-', 'T3BlbkFJ'], pattern: /(?<![A-Za-z0-9])sk-(?:(?:proj|svcacct|admin)-[\w-]{40,300}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})/g },
  { rule: 'google-oauth-secret', what: 'a Google OAuth client secret', severity: 'high', hints: ['GOCSPX-'], pattern: /(?<![A-Za-z0-9])GOCSPX-[\w-]{20,60}/g },
  // Some of them are made to be seen (Firebase in a web page), so it is no certain leak.
  { rule: 'google-api-key', what: 'a Google API key', severity: 'low', hints: ['AIza'], pattern: /(?<![A-Za-z0-9])AIza[\w-]{35}(?![\w-])/g },
  { rule: 'npm-token', what: 'an npm token', severity: 'high', hints: ['npm_'], pattern: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g },
  { rule: 'pypi-token', what: 'a PyPI token', severity: 'high', hints: ['pypi-AgEI'], pattern: /(?<![A-Za-z0-9])pypi-AgEI[\w-]{50,1000}/g },
  { rule: 'huggingface-token', what: 'a Hugging Face token', severity: 'high', hints: ['hf_'], pattern: /(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{30,50}(?![A-Za-z0-9_])/g },
  { rule: 'sendgrid-key', what: 'a SendGrid key', severity: 'high', hints: ['SG.'], pattern: /(?<![A-Za-z0-9])SG\.[\w-]{16,32}\.[\w-]{32,64}/g },
  { rule: 'digitalocean-token', what: 'a DigitalOcean token', severity: 'high', hints: ['_v1_'], pattern: /(?<![A-Za-z0-9])do[oprs]_v1_[0-9a-f]{64}/g },
  { rule: 'databricks-token', what: 'a Databricks token', severity: 'high', hints: ['dapi'], pattern: /(?<![A-Za-z0-9])dapi[0-9a-f]{32}(?![0-9A-Za-z])/g },
  { rule: 'shopify-token', what: 'a Shopify token', severity: 'high', hints: ['shp'], pattern: /(?<![A-Za-z0-9])shp(?:at|ca|pa|ss)_[0-9a-fA-F]{32}/g },
  { rule: 'supabase-key', what: 'a Supabase secret key', severity: 'high', hints: ['sb_secret_'], pattern: /(?<![A-Za-z0-9])sb_secret_[\w-]{20,100}/g },
  { rule: 'atlassian-token', what: 'an Atlassian token', severity: 'high', hints: ['ATATT3'], pattern: /(?<![A-Za-z0-9])ATATT3[\w=-]{50,400}/g },
  { rule: 'linear-key', what: 'a Linear key', severity: 'high', hints: ['lin_api_'], pattern: /(?<![A-Za-z0-9])lin_api_[A-Za-z0-9]{32,60}/g },
  { rule: 'telegram-token', what: 'a Telegram bot token', severity: 'high', hints: [':AA'], pattern: /(?<![A-Za-z0-9])\d{8,10}:AA[\w-]{32,33}(?![\w-])/g },
  { rule: 'age-key', what: 'an age secret key', severity: 'high', hints: ['AGE-SECRET-KEY-1'], pattern: /AGE-SECRET-KEY-1[0-9A-Z]{58}/g },
];

const PRIVATE_KEY_BEGIN = /-----BEGIN ((?:[A-Z0-9]{1,12} ){0,3})PRIVATE KEY(?: BLOCK)?-----/g;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
/** How far after its first line the text of a key is looked for: far enough for the headers of an old format. */
const KEY_BODY_REACH = 600;
/** The longest key block that is taken as one value. */
const KEY_BLOCK_MAX = 20_000;

/** A JWT that is itself a key: its payload names the role `service_role`. Others are often made to be seen, or have ended. */
const JWT = /(?<![\w-])eyJ[\w-]{10,500}\.(eyJ[\w-]{10,2000})\.[\w-]{20,1000}/g;

const NAME_CH = 'A-Za-z0-9_$.-';
const NAME = `(?<![${NAME_CH}])[A-Za-z_$][${NAME_CH}]{1,99}`;
const LITERAL = '(["\'`])((?:\\\\.|(?!\\2)[^\\\\\\r\\n]){1,500})\\2';
/** `process.env.X ||`, `os.getenv("X",`: the value after it is what the app runs with when nothing is set. */
const DEFAULT_OF =
  '(?:(?:process\\.env|import\\.meta\\.env|(?:Deno|Bun)\\.env|os\\.environ|os\\.getenv|System\\.getenv|getenv|env|ENV|config)\\b[^\\r\\n;{}]{0,120}?(?:\\|\\||\\?\\?|\\?:|\\bor\\b|,)\\s{0,20})?';
/** `password = "…"`, `'password' => '…'`, `password: string = '…'`, `password[] = "…"`, `password == "…"`. */
const QUOTED_VALUE = new RegExp(
  `(${NAME})(?:["'\`]\\]?|\\[\\d{0,5}\\])?(?:\\s{0,5}:\\s{0,5}&?[A-Za-z_'][\\w.<>|&' ]{0,40}(?==))?\\s{0,20}(?::=|=>|[=!]==?|=|:)\\s{0,20}${DEFAULT_OF}[A-Za-z@]{0,2}${LITERAL}`,
  'dg',
);
/** `define('DB_PASSWORD', '…')`, `headers.set('x-api-key', '…')`, `os.getenv("TOKEN", "…")`. */
const NAME_THEN_VALUE = new RegExp(
  `(?<![A-Za-z0-9_$])(?:define|append|header|env|fetch|getenv|putenv|(?:get|set)[A-Za-z]{0,20})\\s?\\(\\s{0,20}["'](${NAME})["']\\s{0,5},\\s{0,20}${LITERAL}`,
  'dg',
);
/** `jwt.sign(claims, '…')`: whoever knows this value can sign in as anybody. */
const JWT_CALL = new RegExp(`\\bjwt\\.(?:sign|verify|encode|decode)\\([^\\r\\n]{0,300}?,\\s{0,20}${DEFAULT_OF}(?=(["'\`]))${LITERAL}`, 'dg');
/** `DB_PASSWORD=…`, `password: …`, `- POSTGRES_PASSWORD=…`, `ENV DB_PASSWORD …`: a setting without quotes, alone on its line. */
const UNQUOTED_VALUE = new RegExp(`^[ \\t]{0,40}(?:(?:export|set|-|ENV|ARG)[ \\t]{1,10}){0,2}(${NAME})(?:[ \\t]{0,10}[=:][ \\t]{0,10}|(?<=ENV[ \\t]{1,10}\\S{1,100})[ \\t]{1,10})([^\\s"'\`#]{1,500})[ \\t]{0,40}(?:#[^\\r\\n]*)?\\r?$`, 'dgm');
/** `<password>…</password>` in XML. */
const ELEMENT_VALUE = new RegExp(`<(${NAME})>\\s{0,20}([^<>\\s]{1,500})\\s{0,20}</`, 'dg');
/** `Password=…;` in a connection string. The words around it are looked for afterwards. */
const CONNECTION_PASSWORD = /(?<![A-Za-z0-9_])(password|pwd)[ ]{0,3}=[ ]{0,3}([^;"'\s<>{}]{1,200})(?=[;"'])/dgi;
const CONNECTION_WORDS = /(?:^|[;"'\s])(?:server|data source|host|user id|uid|user|username|database|initial catalog)\s{0,3}=/i;
const CONNECTION_REACH = 300;
/** `scheme://user:password@host`. A password may hold an `@`, so the last one before the next slash ends it. */
const URL_PASSWORD = /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s/:@'"`<>]{0,100}):([^\s/'"`<>]{1,200})@([\w.-]{1,200})/dgi;
/** `Bearer …` written out in a header. */
const BEARER = /\b(Bearer )([\w.~+/-]{20,1000}={0,2})/g;

const SECRETISH = /pass|pwd|passphrase|secret|token|key|credential|auth/i;

/** The words of a name, in small letters, joined by dashes: `dbPassword`, `DB_PASSWORD` and `db.password` are `db-password`. */
function wordsOfName(name: string): string {
  return name
    .slice(-100)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join('-');
}

/** What may follow the word that says it: `SECRET_KEY_BASE`, `DB_PASSWORD_PROD`, `password2`. */
const NAME_TAIL = '(?:-?\\d{1,3})?(?:-(?:base|value|default|dev|development|prod|production|staging|live|main|primary|old|new))?$';
const PASSWORD_NAME = new RegExp(`(?:^|-)(?:password|passwd|passwort|pwd|passphrase|passcode|pass|dbpass|dbpassword|userpassword|rootpassword|requirepass)${NAME_TAIL}`);
/** Names whose value is always meant to be secret, whatever it looks like. */
const SECRET_NAME = new RegExp(`(?:^|-)(?:secret|secret-key|secretkey|secret-token|(?:jwt|session|cookie|signing|encryption|hmac|master)-(?:secret|key)|secretkeybase)${NAME_TAIL}`);
const TOKEN_NAME = new RegExp(`(?:^|-)(?:token|authtoken|accesstoken|credentials?|(?:api|app|access|private|encryption|signing|master|auth|account|service|role|client|shared|webhook|license|storage|admin|deploy)-key|apikey|accesskey|privatekey)${NAME_TAIL}`);
/** Any other key: only a value that is random through and through counts. */
const KEY_NAME = new RegExp(`(?:^|-)key${NAME_TAIL}`);
/** Names of what is made to be seen, or is no secret. */
const HARMLESS_NAME =
  /(?:^|-)(?:(?:public|publishable|pub|anon|csrf|xsrf|placeholder|fake|dummy|mock|example|sample|next-page|continuation|pagination|cursor)(?:-|$)|(?:site|measurement|cache|partition|sort|primary|foreign|query|react|row|item|object|idempotency|i18n|translation|page)-key|(?:next|request|client|change|action|grant|input|output)-token)/;

type NameKind = 'password' | 'secret' | 'token' | 'key';

function kindOfName(name: string): NameKind | null {
  if (!SECRETISH.test(name)) return null;
  const words = wordsOfName(name);
  if (HARMLESS_NAME.test(words)) return null;
  if (PASSWORD_NAME.test(words)) return 'password';
  if (SECRET_NAME.test(words)) return 'secret';
  if (TOKEN_NAME.test(words)) return 'token';
  return KEY_NAME.test(words) ? 'key' : null;
}

const NAMED: Record<NameKind, { rule: string; what: string }> = {
  password: { rule: 'named-password', what: 'a password' },
  secret: { rule: 'named-secret', what: 'a secret' },
  token: { rule: 'named-token', what: 'a key or token' },
  key: { rule: 'named-key', what: 'a key' },
};

/** A sign for a value, or words that say that the real one goes there. */
const PLACEHOLDER =
  /^[<{[($%]|[$#%]?\{[^{}]{1,80}\}|\$\(|<[^<>]{1,80}>|\*{3}|x{4}|\.{3}|…|change[-_ ]?(?:me|this|it)|^your|[-_ ]your[-_ ]|example|placeholder|replace|insert[-_ ]|todo|dummy|fake|redacted|goes[-_ ]?here|^(?:some|any|enter|set|use|add|put)[-_ ]|not[-_ ]?set|^(?:n\/a|none|null|nil|undefined|true|false|unset|empty|disabled|enabled|required|optional)$|^(?:op|vault|secret|ssm|arn|aws|gcp|azurekeyvault|file|env|awsps|awssm):/i;
/** Settings of a database or a service on a developer's own machine, as its manual gives them. */
const COMMON_DEFAULTS = new Set(['postgres', 'postgresql', 'mysql', 'mariadb', 'mongo', 'mongodb', 'redis', 'rabbitmq', 'guest', 'minio', 'minioadmin', 'elastic', 'root', 'admin', 'user', 'test', 'testing', 'dev', 'develop', 'local', 'default', 'docker', 'pass', 'password', 'secret']);
/** Secrets that manuals give in their first example and that apps are then run with. Everybody knows them. */
const SAMPLE_SECRETS = new Set(['keyboard cat', 'shhhhh', 'shhhhhared-secret']);

/** An app password as Google shows it: four groups of four letters. */
const APP_PASSWORD = /^[a-z]{4}(?: [a-z]{4}){3}$/;

/** Letters and digits that follow one another: `abcdefghij`, `0123456789`. */
function longestSequence(text: string): number {
  let longest = 1;
  let run = 1;
  for (let i = 1; i < text.length; i++) {
    run = text.charCodeAt(i) === text.charCodeAt(i - 1) + 1 ? run + 1 : 1;
    if (run > longest) longest = run;
  }
  return longest;
}

/** Whether a value in the format of a key was typed in and not given out: `ghp_xxxxxxxx`, `AKIAIOSFODNN7EXAMPLE`. */
function isMadeUp(value: string): boolean {
  if (/example|x{6}|placeholder|redacted|your[-_]|\.{3}|\*{3}|(.)\1{7}/i.test(value) || longestSequence(value) >= 8) return true;
  return new Set(value.slice(-24)).size < 8;
}

/** Bits of information in a character, by how often each one occurs. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= (count / text.length) * Math.log2(count / text.length);
  return bits;
}

/** Random through and through: long hex digits, or letters and digits in a mixture that no name has. */
export function isRandom(value: string): boolean {
  if (value.length < 20 || !/^[\w+/=.~-]+$/.test(value) || !/[0-9]/.test(value) || !/[A-Za-z]/.test(value)) return false;
  const body = value.replace(/^[A-Za-z]{1,8}[_-](?:[A-Za-z]{1,8}[_-])?/, '');
  if (/^[0-9a-f]+$/i.test(body)) return body.length >= 24 && entropy(body.toLowerCase()) >= 3;
  // A slug (`release-2026-notes-for-users`) has its digits in pieces of their own.
  const mixed = body.split(/[^A-Za-z0-9]+/).some((part) => part.length >= 12 && /[A-Za-z]+\d+[A-Za-z]+\d/.test(part));
  return mixed && entropy(body) >= 3.3;
}

/** Whether a value that is given to such a name looks like the real one. */
function looksReal(value: string, kind: NameKind, where: { quoted: boolean; code: boolean; envFile: boolean }): boolean {
  const text = value.trim();
  if (SAMPLE_SECRETS.has(text)) return kind === 'secret';
  if (kind === 'password' && APP_PASSWORD.test(text)) return true;
  if (text.length < 6 || /\s/.test(text)) return false;
  if (kind === 'key') return isRandom(text) && !isMadeUp(text);
  // Without quotes these are an anchor or a tag of YAML.
  if (!where.quoted && /^[!&*@]/.test(text)) return false;
  if (PLACEHOLDER.test(text) || COMMON_DEFAULTS.has(text.toLowerCase()) || isKeyName(text) || isHarmlessLiteral(text)) return false;
  // An address, a route, the name of a setting (`GITHUB_TOKEN`), a text of the interface (`auth.password.label2`) or an expression.
  if (/:\/\/|^[./~]|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$|^(?:process|import|os|self|this)\.|\(\)?$|\\/.test(text)) return false;
  if (longestSequence(text) >= 12 || /^(.)\1*$/.test(text)) return false;
  if (kind === 'password') return isSpokenValue(text) || (/^\d{6,}$/.test(text) && (where.quoted || where.envFile)) || (where.envFile && text.length >= 8);
  if (isRandom(text)) return true;
  if (kind === 'token') return text.length >= 16 && isSpokenValue(text) && entropy(text) >= 3.2;
  if (isSpokenValue(text)) return text.length >= 8;
  // A few words joined by dashes are a weak secret, but they are what the app signs its sessions with.
  return text.length >= 8 && (where.envFile || (where.quoted && where.code && /[a-z][-_ ][a-z]/i.test(text)));
}

/** Files in which a made-up password is expected. A key in the format of a service is still reported there, one step lower. */
const EXAMPLE_DIR = /(?:^|\/)(?:tests?|__tests__|__mocks__|__fixtures__|mocks?|specs?|e2e|cypress|fixtures?|test-?data|testing|examples?|samples?|docs?|documentation|locales?|i18n|lang|translations?|messages)\//i;
const EXAMPLE_FILE = /(?:^|\/)(?:test_[^/]*|conftest)\.py$|[._-](?:tests?|spec|examples?|samples?|template|tmpl|dist|defaults|stories)(?:\.[A-Za-z0-9]{1,8}){0,2}$|(?:^|[/._-])(?:examples?|samples?)[._-]|\.(?:md|mdx|markdown|rst|adoc|txt|log|csv|tsv|snap|ipynb|po|pot|svg|map|diff|patch)$/i;
/** Files made of settings, where a value needs no quotes. In others an unquoted value is most often an expression. */
const SETTINGS_FILE = /\.(?:ya?ml|ini|properties|conf|config|cfg|cnf|toml|tfvars|sh|bash|zsh|npmrc|yarnrc|pypirc|netrc|service|envrc|credentials)$|(?:^|\/)(?:Dockerfile|Containerfile|credentials)(?:\.[\w-]+)?$|\.dockerfile$/i;
const ENV_FILE = /(?:^|\/)(?:\.env(?:\.[\w-]+)*|[\w-]+\.env|\.envrc|\.dev\.vars)$/i;

export function isExamplePath(filePath: string): boolean {
  return EXAMPLE_DIR.test(filePath) || EXAMPLE_FILE.test(filePath);
}

/** The setting that a value in a known format is given to, read backwards from it. */
const NAME_BEFORE = new RegExp(`(${NAME})["'\`]?\\]?\\s{0,20}(?::=|=>|=|:)\\s{0,20}(?:["'\`]|Bearer |token ){0,2}$`);

function lineStarts(content: string): number[] {
  const starts = [0];
  // The same line ends as the other source checks count.
  for (const match of content.matchAll(/\r\n|\r|\n/g)) starts.push(match.index + match[0].length);
  return starts;
}

/** The 0-based line that `at` is on. */
function lineAt(starts: readonly number[], at: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((starts[middle] as number) <= at) low = middle;
    else high = middle - 1;
  }
  return low;
}

function isServiceRoleToken(payload: string): boolean {
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof claims === 'object' && claims !== null && (claims as { role?: unknown }).role === 'service_role';
  } catch {
    return false;
  }
}

/** Where a group of a match with indices stands in the file. */
function placeOf(match: RegExpExecArray, group: number): [number, number] {
  return match.indices?.[group] ?? [match.index, match.index + match[0].length];
}

const LOWER: Record<Severity, Severity> = { high: 'medium', medium: 'low', low: 'low', info: 'info' };

/** Every place in one file that a rule matches, from top to bottom, at most `maxHits`. Two never share a value. */
export function findSecrets(file: SourceFile, maxHits = Number.POSITIVE_INFINITY): SecretHit[] {
  const { content } = file;
  const example = isExamplePath(file.path);
  let starts: number[] | null = null;
  const hits: SecretHit[] = [];
  const add = (hit: Omit<SecretHit, 'line'>): void => {
    // Rules that say more come first, and `token = "ghp_…"` is one secret and not two.
    if (hits.some((known) => hit.start < known.end && known.start < hit.end)) return;
    hits.push({ ...hit, severity: example ? LOWER[hit.severity] : hit.severity, line: lineAt((starts ??= lineStarts(content)), hit.start) + 1 });
  };
  const full = (): boolean => hits.length >= maxHits;
  /** A value in a known format, with the name it is given to on its line. */
  const addToken = (rule: Pick<TokenRule, 'rule' | 'what' | 'severity'>, start: number, end: number): void => {
    const line = Math.max(content.lastIndexOf('\n', start - 1), content.lastIndexOf('\r', start - 1)) + 1;
    const windowStart = Math.max(line, start - 200);
    const before = NAME_BEFORE.exec(content.slice(windowStart, start));
    add({ rule: rule.rule, what: rule.what, severity: rule.severity, name: before?.[1] ?? null, from: before ? windowStart + before.index : start, start, end });
  };

  if (content.includes('PRIVATE KEY')) {
    for (const match of content.matchAll(PRIVATE_KEY_BEGIN)) {
      if (full()) break;
      const bodyAt = match.index + match[0].length;
      // Quotes, `\n` and the joins of a key in code do not count, nor do the headers of an old format.
      const body = content.slice(bodyAt, bodyAt + KEY_BODY_REACH).replace(/\\[nr]|["'`+,\s\\]/g, '').replace(/^(?:Proc-Type:4,?ENCRYPTED|DEK-Info:[\w-]{1,30},?[0-9A-F]{8,64}|Version:[^=]{0,100}|Comment:[^=]{0,100})+/i, '');
      const [text = ''] = /^[A-Za-z0-9+/=]{0,80}/.exec(body) ?? [];
      // `startsWith('-----BEGIN PRIVATE KEY-----')`, and a sample with nothing in it.
      if (text.length < 40 || new Set(text).size < 12) continue;
      const close = PRIVATE_KEY_END.exec(content.slice(bodyAt, bodyAt + KEY_BLOCK_MAX));
      const end = close ? bodyAt + close.index + close[0].length : Math.min(content.length, bodyAt + KEY_BODY_REACH);
      const locked = /ENCRYPTED/.test(match[1] ?? '') || /Proc-Type: 4,ENCRYPTED/.test(content.slice(bodyAt, bodyAt + 100));
      addToken({ rule: 'private-key', what: locked ? 'a private key that is locked with a password' : 'a private key', severity: locked ? 'medium' : 'high' }, match.index, end);
    }
  }
  for (const rule of TOKEN_RULES) {
    if (full()) break;
    if (!rule.hints.some((hint) => content.includes(hint))) continue;
    for (const match of content.matchAll(rule.pattern)) {
      if (full()) break;
      if (!isMadeUp(match[0])) addToken(rule, match.index, match.index + match[0].length);
    }
  }
  if (content.includes('eyJ')) {
    for (const match of content.matchAll(JWT)) {
      if (full()) break;
      if (isServiceRoleToken(match[1] as string)) addToken({ rule: 'supabase-key', what: 'a Supabase service role key', severity: 'high' }, match.index, match.index + match[0].length);
    }
  }

  // Below, what a value looks like decides. In tests, examples and documents such values are made up.
  if (!example) {
    const code = literalsModeForFile(file.path) === 'source';
    const envFile = ENV_FILE.test(file.path);
    /** The first group of a match is the name, and group `valueAt` the value. */
    const addNamed = (pattern: RegExp, valueAt: number, quoted: boolean): void => {
      for (const match of content.matchAll(pattern)) {
        if (full()) break;
        const name = match[1] as string;
        const value = match[valueAt] as string;
        const kind = kindOfName(name);
        if (kind === null || !looksReal(value, kind, { quoted, code, envFile })) continue;
        const [start, end] = placeOf(match, valueAt);
        // In a comment it is the manual that is quoted, and nothing is run with it.
        if (SAMPLE_SECRETS.has(value) && /^[ \t]*(?:\*|\/[/*]|#)/.test(content.slice(content.lastIndexOf('\n', start) + 1, start))) continue;
        const severity = envFile || (isRandom(value) && (kind === 'password' || kind === 'secret')) ? 'high' : 'medium';
        add({ ...NAMED[kind], severity, name, from: placeOf(match, 1)[0], start, end });
      }
    };
    if (SECRETISH.test(content) || content.includes('jwt.')) {
      addNamed(QUOTED_VALUE, 3, true);
      addNamed(NAME_THEN_VALUE, 3, true);
      if (envFile || SETTINGS_FILE.test(file.path)) addNamed(UNQUOTED_VALUE, 2, false);
      if (!code) addNamed(ELEMENT_VALUE, 2, true);
      for (const match of content.matchAll(JWT_CALL)) {
        if (full()) break;
        const value = match[3] as string;
        if (!looksReal(value, 'secret', { quoted: true, code, envFile })) continue;
        const [start, end] = placeOf(match, 3);
        add({ rule: 'jwt-secret', what: 'a secret that signs tokens', severity: 'medium', name: null, from: match.index, start, end });
      }
      for (const match of content.matchAll(CONNECTION_PASSWORD)) {
        if (full()) break;
        const [start, end] = placeOf(match, 2);
        const before = content.slice(Math.max(0, match.index - CONNECTION_REACH), match.index).split('\n').at(-1) ?? '';
        const after = content.slice(end, end + CONNECTION_REACH).split('\n')[0] ?? '';
        if (!(CONNECTION_WORDS.test(before) || CONNECTION_WORDS.test(after)) || !looksReal(match[2] as string, 'password', { quoted: true, code, envFile })) continue;
        add({ rule: 'connection-password', what: 'a password in a connection string', severity: 'high', name: match[1] as string, from: match.index, start, end });
      }
    }
    if (content.includes('://')) {
      for (const match of content.matchAll(URL_PASSWORD)) {
        if (full()) break;
        const [, , user = '', password = '', host = ''] = match;
        const local = /^(?:localhost$|127\.|0\.0\.0\.0$|[^.]*$)/i.test(host);
        if (password === user || PLACEHOLDER.test(password) || PLACEHOLDER.test(host)) continue;
        // On another machine an ordinary word is a password too.
        const isWord = password.length >= 8 && !isKeyName(password) && !COMMON_DEFAULTS.has(password.toLowerCase());
        if (!looksReal(password, 'password', { quoted: true, code, envFile }) && (local || !isWord)) continue;
        const [start, end] = placeOf(match, 3);
        add({ rule: 'url-password', what: 'a password in an address', severity: local ? 'medium' : 'high', name: null, from: match.index, start, end });
      }
    }
    if (content.includes('Bearer ')) {
      for (const match of content.matchAll(BEARER)) {
        if (full()) break;
        const token = match[2] as string;
        if (isRandom(token) && !isMadeUp(token)) addToken({ rule: 'bearer-token', what: 'an access token', severity: 'medium' }, match.index + (match[1] as string).length, match.index + match[0].length);
      }
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}
