import { isHarmlessLiteral, PLAIN_WORDS } from '../redact.ts';
import { clipTail, plainText } from './common.ts';

/**
 * What may be stored of a line an app printed. The shared redactor removes what looks like a secret;
 * a line can also hold private values that look like nothing in particular: a customer's name, a
 * region, a setting that is one ordinary word. No pattern tells those apart, so what an app printed
 * is not searched for what must go but for what may stay (`outputLine`): the words of a fixed list,
 * error codes, places in the app's own files, loopback addresses, times and versions, and what
 * JavaScript itself names in its messages. All else is hidden. Of an app that did not start, only
 * the lines that say what went wrong are kept at all.
 *
 * `hideOutputValues` is for a line of a repository file that stands inside a longer text. There the
 * words around a value are the author's and stay; quoted texts and words with digits in them go.
 */

const MARK = '[redacted]';
/** Marks put in earlier, which stay: `[marker]`, `[password]`, `[redacted]`, `[redacted private key]`. */
const MARKS = /\[(?:marker|password|redacted[a-z ]{0,20})\]/g;
const MARK_STAND_IN = '\ue001';
/** An apostrophe inside a word (`can't`) opens no quoted text. */
const APOSTROPHE = /(?<=[A-Za-z])'(?=(?:t|s|re|ll|ve|d|m)\b)/g;
const APOSTROPHE_STAND_IN = '\ue000';
/** What stands after the word itself in `can't`, with the apostrophe already replaced. */
const CONTRACTED = /\ue000(?:t|s|re|ll|ve|d|m)\b/g;
/** One that never closes goes to the end, also when the last character is a backslash: a pattern that then fails is tried again from every quote. */
const QUOTED = /"(?:\\[^]|[^"\\])*(?:"|\\?$)|'(?:\\[^]|[^'\\])*(?:'|\\?$)|`(?:\\[^]|[^`\\])*(?:`|\\?$)/g;
const UNQUOTED_WORD = /[^\s,;()[\]{}<>&\ue001]+/g;
/** What stands before the quoted name of a module, a file or a property. */
const NAMES_SOMETHING = /(?:\b(?:module|package|file|directory|folder|property|reading|setting|named|variable|command|open|scandir|stat|mkdir|spawn|import|from)|^)\s{0,3}$/i;
const NAME = /^[@A-Za-z_$.][\w$./@:-]{0,200}$/;
/** `/app/server.js:12:9`, `node:internal/modules/cjs/loader:1080`: a place in a file. */
const FILE_PLACE = /^(?:(?:file:\/\/)?[\w@.+$/-]{0,300}\.[a-z]{1,6}|node:[a-z_/]{1,100})(?::\d{1,7}){0,2}$/i;
const TIME = /^(?:\d{4}-\d\d-\d\d(?:t[\d:.]{4,18}(?:z|[+-]\d\d:?\d\d)?)?|\d\d:\d\d:\d\d(?:[.,]\d{1,9})?z?)$/i;
const PORT = /^:{1,3}\d{1,5}$/;
const COUNTED_BEFORE = /(?:\b(?:port|line|column|pid|errno|code|status|node(?:\.js)?)|NODE_MODULE_VERSION)[ :=]{1,3}$/i;
const LONG_PIECE = /[\w-]{20,}/g;

/** Whether a piece of `text` is as long and as mixed as a key. Letters and digits are looked for apart, so that takes time in proportion to it. */
function isOpaque(text: string): boolean {
  return (text.match(LONG_PIECE) ?? []).some((piece) => /\d/.test(piece) && /[A-Za-z]/.test(piece));
}

function wordMayStay(word: string, before: string): boolean {
  if (!/\d/.test(word)) return true;
  const text = word.replace(/[.:!?]+$/, '');
  if (isOpaque(text)) return false;
  if (isHarmlessLiteral(text) || FILE_PLACE.test(text) || TIME.test(text) || PORT.test(text)) return true;
  return /^-?\d{1,5}$/.test(text) && COUNTED_BEFORE.test(before);
}

/** A line of text in a file, already redacted, without its quoted texts and the words with digits in them. */
export function hideOutputValues(line: string): string {
  const marks = line.match(MARKS) ?? [];
  const text = line.replace(MARKS, MARK_STAND_IN).replace(APOSTROPHE, APOSTROPHE_STAND_IN);
  const words = (part: string, before: string): string =>
    part.replace(UNQUOTED_WORD, (word, at: number) => {
      const equals = word.indexOf('=');
      const [name, value] = equals > 0 ? [word.slice(0, equals + 1), word.slice(equals + 1)] : ['', word];
      // Enough of what stands before to see `port 3000`, and no more: a line can be long.
      const context = `${before.slice(-20)}${part.slice(Math.max(0, at - 20), at)}${name}`.slice(-20);
      return `${wordMayStay(name, '') ? name : `${MARK}=`}${wordMayStay(value, context) ? value : `${/^:?/.exec(value)?.[0]}${MARK}`}`;
    });
  let shown = '';
  let from = 0;
  for (const match of text.matchAll(QUOTED)) {
    shown += words(text.slice(from, match.index), text.slice(Math.max(0, from - 20), from));
    from = match.index + match[0].length;
    const q = match[0][0] as string;
    const closed = match[0].length > 1 && match[0].endsWith(q);
    const inner = match[0].slice(1, closed ? -1 : undefined);
    const isKey = /^\s{0,5}:/.test(text.slice(from, from + 6)) && !/\d/.test(inner);
    const isName = (isKey || NAMES_SOMETHING.test(text.slice(Math.max(0, match.index - 20), match.index))) && NAME.test(inner) && !isOpaque(inner);
    const kept = isName
      ? inner
      : inner
          .split(MARK_STAND_IN)
          .map((part) => (part.trim() === '' || isHarmlessLiteral(part) || (FILE_PLACE.test(part) && !isOpaque(part)) ? part : MARK))
          .join(MARK_STAND_IN);
    shown += `${q}${kept}${closed ? q : ''}`;
  }
  shown += words(text.slice(from), text.slice(Math.max(0, from - 20), from));
  let next = 0;
  return shown.replaceAll(APOSTROPHE_STAND_IN, "'").replaceAll(MARK_STAND_IN, () => marks[next++] ?? MARK);
}

/** On top of PLAIN_WORDS: what apps, Node and its libraries say when they start, fail to, and log a request. */
const DIAGNOSTIC_WORDS = new Set(
  ('about above abort aborted absent accept accepted access according account action active added additional address addresses after again agent ahead all allocate allocation allow allowed also ' +
    'already although amount any anonymous another application apps archive are argument arguments array arrays as assert assertion assign assigned assignment async at attempt attempts available await ' +
    'back backend base based because become before began begin behind being below beside best between beyond big binary bind binding block blocked body boolean boot both branch broken browser buffer build built but byte bytes ' +
    'cache cached call callback called came can cancel cancelled case cause caught certificate chain character characters check checked child choose class clean clear click clone close closed closing code collection column columns command commands commit common compile compiled ' +
    'complete completed component compute condition config configuration configure configured conflict connect connected connecting console constant constructor contain container contains content contents context continue convert copy corrupt count crash crashed create created creating creation critical ' +
    'cwd cycle cyclic data date day days dead debug declaration declare declared default define defined definition deleted dependencies dependency deprecated describe destination destroy detected dev development device different dir directories directory disabled disconnect disconnected disk dist does domain done down driver drop dropped dump duplicate during ' +
    'each early either element emit emitted enable enabled encoded encoding end ended endpoint engine enough ensure enter entity entries entry enum env environment equal escape esm especially even event events ever every exact except exception exec execute executed execution existing exit exited exiting expect expected expects expire explicit export exported exports expression extension external ' +
    'extra fail failing fails fall false fast fatal feature fetch few fields file filename files filesystem filter final finally find finish finished first fix flag flags folder follow following follows forced foreign form format forward free frame from full func function functions future gateway general generate generated gets give given global go going gone gracefully group guard ' +
    'half halt handle handler handlers handling handshake hang happen happened hash have having heap help here high hint home hook host hostname hosts how however http https identifier idle ignore ignored ignoring image immediately implemented import imported imports include included including index indexes info inform information init initial initialization initialize initialized initializing inner input inputs insert ' +
    'inside inspect install installed instance instanceof instead integer interface internal interrupted into introduced invoked issue item items iterable iterator itself job join just keep kill killed kind known language large last later latest launch layer least leave left length less level libraries library like likely limit line lines link linked list listen listened listener listening listens little load loaded loader loading loads local locale lock locked log logged logger logging logs long longer lookup loop lost low ' +
    'made main make makes manager manifest manually many map mapping match matches matching maximum may me mean means memory message messages meta method methods middleware migrate migrated migration migrations minimum minute minutes mismatch miss mode model models module modules more most mount mounted move moved much multiple mutable mysql named names namespace native near need needed needs negative nested network never next nobody node nodejs non none nor normal nothing notice now npm nullish number numbers ' +
    'object objects occurred off offset often ok on once one ones only onto open opened opening operation operations operator option optional options order origin original other others otherwise our out outer output outside over overflow override own owner package packages page panic parallel param parameter parameters parent parse parsed parser parsing part partial parts path paths pattern peer pending per perform permission permissions permitted ' +
    'phase pid ping pipe place platform please plugin plugins point pool port ports position positive possible possibly postgres postgresql prefix prepare present prevent previous primary print printed prior process processed processing product production program project promise properties property protocol prototype provide provided provider proxy query queue quit raised range rather raw reach reached read readable reader readfile reading readonly ready reason receive received reconnect record records recover recovery recursive redis ref refer reference referenced refused regex region register registered registry ' +
    'reject rejected rejection related relative release reload remote remove removed replace replaced report reported repository request requested requests require required requirement requirements requires res reserved resolve resolved resolution resolving resource resources respond responded response responses rest restart restarted restarting result results resume retries retry retrying return returned returns reusing revision role root route router routes routing row rows rule rules run running runs runtime ' +
    'safe same save saved schema scheme scope script scripts search second seconds section see seems select self send sending sent sequence serve server servers service services serving setting settings setup several shape shared should show shown shut shutdown shutting side signal signature simple since single site size skip skipped skipping sleep slow small snapshot so socket some something soon sort source space spawn spec specified specifier specify sql sqlite sqlite3 ssl stack stage stale standard start started starting starts startup stat state statement static status stderr stdin stdout step ' +
    'steps still stop stopped stopping storage store stored stores strategy stream string strings strict structure style sub submit submitted subscribe subsequent success successful successfully such suite supplied support supported supports supposed sure switch symbol sync syntax system table tables tag take taken target task tasks temp template temporary terminated termination test tests than that their them then there these they thing things think those thread though thrown throw throws through thus tick time timed timeout timeouts timer times timestamp title tmp to today together told top total trace transaction transform transport ' +
    'trailing traceback tried trigger triggered tries truncated trying turn two typed types typescript typeof unable unavailable uncaught undeclared under undefined understand unexpected unhandled uninitialized union unique unit unix unless unlink unreachable unresolved unsafe unspecified unsupported until unused up update updated upgrade upload uploaded uploads upon uri url urls usage use used user users uses using utils uv valid validate validated validation validator value values variable variables vendor verify version versions via view views virtual wait waiting want warn warning warnings was watch we web webpack welcome well went were what when where whether which while who whole why wide will window with within without word work worker workers working would wrap writable write writes writing written yaml yes yet yield zero ' +
    'note notes notfound bodyparser bodylength jsonwebtoken dotenv express fastify koa nextjs react vue vite prisma sequelize mongoose mongodb mongo knex helmet morgan winston pino multer bcrypt sharp canvas gyp prebuild postinstall esmodule commonjs cjs mjs utf8 http2 sha256 ipv4 ipv6 tcp udp dns tls eof ast vm fs os ' +
    'against post put patch getaddrinfo relation exist constraint violates tenant customer signer company organization team plan currency country bucket webhook merchant issuer audience realm subject role ' +
    'can isn don doesn didn couldn wouldn shouldn wasn weren aren won hasn haven ' +
    'args argv arg ctx req err msg num str obj fn func cb ptr ip id ids ms sec secs min mins kb mb gb mib gib tmpdir').split(' '),
);

const fixedWord = (word: string): boolean => PLAIN_WORDS.has(word) || DIAGNOSTIC_WORDS.has(word);

/** The codes Node gives errors of the system, and its own (`ERR_MODULE_NOT_FOUND`). Another word in capitals can be a value. */
const ERROR_CODE =
  /^(?:E(?:ACCES|ADDRINUSE|ADDRNOTAVAIL|AFNOSUPPORT|AGAIN|AI_AGAIN|AI_FAIL|AI_NODATA|AI_NONAME|ALREADY|BADENGINE|BADF|BUSY|CANCELED|CHILD|CONNABORTED|CONNREFUSED|CONNRESET|DESTADDRREQ|EXIST|FAULT|FBIG|HOSTDOWN|HOSTUNREACH|INTEGRITY|INTR|INVAL|IO|ISCONN|ISDIR|LIFECYCLE|LOOP|MFILE|MSGSIZE|NAMETOOLONG|NETDOWN|NETUNREACH|NFILE|NOBUFS|NODATA|NODEV|NOENT|NOEXEC|NOLCK|NOMEM|NOSPC|NOSYS|NOTCONN|NOTDIR|NOTEMPTY|NOTFOUND|NOTSOCK|NOTSUP|OPNOTSUPP|PERM|PIPE|PROTO|RANGE|REFUSED|RESOLVE|ROFS|SERVFAIL|SOCKETTIMEDOUT|SRCH|TIMEDOUT|TIMEOUT|USAGE|XDEV)|ERR_[A-Z]+(?:_[A-Z0-9]+){1,8}|MODULE_NOT_FOUND|SQLITE_[A-Z]{2,20}(?:_[A-Z]{2,20})?|SIG[A-Z]{3,6})$/;
/** The name of a setting in the environment, told by its last word: `DATABASE_URL`, `APP_SESSION_SECRET`. */
const SETTING_NAME =
  /^[A-Z][A-Z0-9]{0,30}(?:_[A-Z0-9]{1,30}){0,8}_(?:URL|URI|KEY|KEYS|SECRET|TOKEN|HOST|HOSTNAME|PORT|USER|USERNAME|PASSWORD|PASS|PWD|NAME|ID|PATH|DIR|FILE|ENV|MODE|LEVEL|REGION|BUCKET|DSN|ENDPOINT|TIMEOUT|LIMIT|SIZE|DOMAIN|ORIGIN|ORIGINS|EMAIL|SALT|VERSION|ENABLED|DATABASE|DB|SCHEMA|TTL|HASH|CERT|PROXY|MAX|MIN|MS)$/;
const LOOPBACK = /^(?:(?:https?|wss?):\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1?\]?)(?::\d{1,5})?\/?$/i;
const VERSION = /^[\^~<>=]{0,2}v?\d{1,3}(?:\.\d{1,4}){1,2}(?:-(?:alpha|beta|rc)(?:\.\d{1,3})?)?$/;
/** A file by its ending. The ending has to be known: `tenant.example` is a name too. */
const FILE_ENDING = /\.(?:[cm]?[jt]sx?|json|node|html?|css|scss|ejs|hbs|pug|vue|svelte|sql|sqlite3?|db|ya?ml|toml|ini|env|txt|log|md|sh|py|pem|crt|lock|map|wasm|png|jpe?g|svg|ico)(?::\d{1,7}){0,2}$/i;
const PATH_SHAPE = /^(?:file:\/\/)?[\w@.+$/-]{1,300}(?::\d{1,7}){0,2}$/;
const NODE_PLACE = /^node:[a-z_/]{1,100}(?::\d{1,7}){0,2}$/;
/** Where the lab puts the repository. A path there, or relative to it, is a place in the repository. */
const IN_APP = /^(?:file:\/\/)?\/app\//;

/** Every word of a name written in one piece (`readFileSync`, `not-found`) is one of `known`. A number in it has two digits at most. */
function madeOf(text: string, known: (word: string) => boolean): boolean {
  const words = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  return words.every((word) => /^\d{1,2}$/.test(word) || known(word));
}

/** A file of the repository or of Node, or a path every part of which is an ordinary word (`/data/db.sqlite`). */
function isPlace(text: string, known: (word: string) => boolean): boolean {
  if (NODE_PLACE.test(text)) return true;
  if (!PATH_SHAPE.test(text) || isOpaque(text)) return false;
  if (FILE_ENDING.test(text) && (IN_APP.test(text) || !/^(?:file:\/\/)?\//.test(text))) return true;
  return text.includes('/') && madeOf(text.replace(/(?::\d{1,7}){1,2}$/, ''), known);
}

/** What JavaScript says of the code itself. The names in it are the app's own, as is the place where it was thrown. */
const NAME_IN_CODE = String.raw`[A-Za-z_$][\w$]{0,60}(?:\.[A-Za-z_$][\w$]{0,60}){0,6}`;
const ABOUT_CODE = new RegExp(
  String.raw`^(?:Uncaught )?(?:ReferenceError|TypeError|SyntaxError|RangeError): (?:${NAME_IN_CODE}(?:\(\.\.\.\))? is not (?:defined|iterable|a function|a constructor)|Cannot access '${NAME_IN_CODE}' before initialization|Identifier '${NAME_IN_CODE}' has already been declared|Cannot (?:read|set) properties of (?:undefined|null) \((?:reading|setting) '${NAME_IN_CODE}'\))(?=$|[\s.])`,
);
const FRAME = new RegExp(String.raw`^at (?:async )?(?:new )?(?:${NAME_IN_CODE}|(?:${NAME_IN_CODE}\.)?<anonymous>)(?: \[as ${NAME_IN_CODE}\])? \(((?:file:\/\/)?[^\s()]{1,400})\)$`);
/** What stands before the quoted name of a module, or a path. */
const NAMES_A_MODULE = /(?:\bCannot find (?:module|package)|\brequested module|\bimported from)\s{1,3}$/;
const MODULE_NAME = /^(?:@?[A-Za-z][\w.-]{0,80}(?:\/[\w.@-]{1,80}){0,8}|\.{1,2}(?:\/[\w.@-]{1,80}){1,12}|\/app(?:\/[\w.@-]{1,80}){1,12}|node:[a-z_/]{1,60})$/;
const MODULE_FROM_PLACE = /\bimported from\s{1,3}$/;

/**
 * A line of app output, already redacted, with only what may stay (see above). `known` has the
 * words in it that the lab knows itself, in lowercase: those of the paths and fields it posted to
 * and of the text it submitted.
 */
export function outputLine(line: string, known: ReadonlySet<string> = new Set()): string {
  const isKnown = (word: string): boolean => fixedWord(word) || known.has(word);
  const marks = line.match(MARKS) ?? [];
  const text = line.replace(MARKS, MARK_STAND_IN).replace(APOSTROPHE, APOSTROPHE_STAND_IN);

  const wordStays = (word: string, before: string): boolean => {
    const bare = word.replace(/^[-*>#@~$|]{1,3}(?=[A-Za-z/.])/, '').replace(/[.:!?]+$/, '');
    if (!/[\p{L}\p{N}]/u.test(bare)) return true;
    if (isOpaque(bare)) return false;
    if (/^[A-Za-z]{1,2}$/.test(bare) || /^\d{1,2}$/.test(bare)) return true;
    if (ERROR_CODE.test(bare) || SETTING_NAME.test(bare) || LOOPBACK.test(bare) || LOOPBACK.test(word) || TIME.test(bare) || VERSION.test(bare) || PORT.test(bare)) return true;
    if (/^\d{1,5}$/.test(bare)) return COUNTED_BEFORE.test(before);
    if (isPlace(bare, isKnown)) return true;
    const parts = bare.replace(CONTRACTED, '').split(':');
    return !bare.includes('/') && parts.every((part) => /^[\p{L}\p{M}\p{N}_.-]*$/u.test(part) && madeOf(part, isKnown));
  };
  const words = (part: string, before: string): string =>
    part.replace(UNQUOTED_WORD, (word, at: number) => {
      const equals = word.indexOf('=');
      const [name, value] = equals > 0 ? [word.slice(0, equals), word.slice(equals + 1)] : ['', word];
      const context = `${before.slice(-20)}${part.slice(Math.max(0, at - 20), at)}${name === '' ? '' : `${name}=`}`.slice(-20);
      const head = name === '' ? '' : `${wordStays(name, '') ? name : MARK}=`;
      return `${head}${value === '' || wordStays(value, context) ? value : `${/^:?/.exec(value)?.[0]}${MARK}`}`;
    });

  const about = ABOUT_CODE.exec(text)?.[0] ?? '';
  if (about !== '' && !isOpaque(about)) return restore(about + rest(text.slice(about.length), about));
  const frame = FRAME.exec(text);
  if (frame && !isOpaque(text.slice(0, text.lastIndexOf('('))) && isPlace(frame[1] as string, isKnown)) return restore(text);
  return restore(rest(text, ''));

  function rest(of: string, before: string): string {
    let shown = '';
    let from = 0;
    for (const match of of.matchAll(QUOTED)) {
      shown += words(of.slice(from, match.index), from === 0 ? before : of.slice(Math.max(0, from - 20), from));
      from = match.index + match[0].length;
      const q = match[0][0] as string;
      const closed = match[0].length > 1 && match[0].endsWith(q);
      const inner = match[0].slice(1, closed ? -1 : undefined);
      const ahead = of.slice(Math.max(0, match.index - 40), match.index);
      const isModule = NAMES_A_MODULE.test(ahead) && MODULE_NAME.test(inner) && !isOpaque(inner) && (!MODULE_FROM_PLACE.test(ahead) || isPlace(inner, isKnown));
      shown += `${q}${isModule ? inner : words(inner, '')}${closed ? q : ''}`;
    }
    return shown + words(of.slice(from), from === 0 ? before : of.slice(Math.max(0, from - 20), from));
  }
  function restore(shown: string): string {
    let next = 0;
    return shown
      .replaceAll(APOSTROPHE_STAND_IN, "'")
      .replace(/\[redacted\](?:\s{1,5}\[redacted\](?![=:]))+/g, MARK)
      .replaceAll(MARK_STAND_IN, () => marks[next++] ?? MARK);
  }
}

/** Colours and other control sequences of a terminal, which would hide where a word starts. */
const TERMINAL_CODES = /\u001b\[[0-9;?]{0,20}[A-Za-z]/g;
const SAYS_WHAT_WENT_WRONG =
  /(?:error|exception)\b|\b(?:fail(?:ed|s|ure)?|fatal|panic|cannot|can't|could not|couldn't|unable|missing|required|not found|no such|is not|not defined|not set|invalid|unexpected|denied|refused|in use|unsupported|unknown|must|aborted|killed|out of memory|E[A-Z]{4,20})\b/i;
const STACK_FRAME = /^\s*at\s\S/;
/** Frames kept of one stack: the message above them says more than how it got there. */
const FRAMES_KEPT = 2;
const DIAGNOSTICS_MAX = 500;
/** Longest line looked at. The end of a longer one is not shown. */
const LINE_MAX = 1000;

/** The output of an app that did not start, before `redact`: without the codes of a terminal. */
export function withoutTerminalCodes(output: string): string {
  return output.replace(TERMINAL_CODES, '');
}

/**
 * A sentence with the lines that say why an app did not start, for the reason of a result, or ''
 * when it printed nothing. `redacted` is its output, redacted as a whole.
 */
export function startupDiagnostics(redacted: string): string {
  const lines = redacted.split('\n').filter((line) => line.trim() !== '');
  if (lines.length === 0) return '';
  const kept: string[] = [];
  let frames = 0;
  for (const [i, line] of lines.entries()) {
    const text = line.slice(0, LINE_MAX);
    const frame = STACK_FRAME.test(text);
    frames = frame ? frames + 1 : 0;
    // Node prints the line of source an error was thrown from, with carets below it.
    const isSource = /^\s*[\^~]+\s*$/.test(text) || /^\s*[\^~]+\s*$/.test(lines[i + 1] ?? '');
    if (isSource || (frame ? frames > FRAMES_KEPT : !SAYS_WHAT_WENT_WRONG.test(text))) continue;
    kept.push(plainText(outputLine(text.trim())));
  }
  const rest = lines.length - kept.length;
  const others = `${rest} ${kept.length > 0 ? 'other ' : ''}line${rest === 1 ? '' : 's'}`;
  if (kept.length === 0) return ` It printed ${others}, not shown because nothing in ${rest === 1 ? 'it' : 'them'} reads as an error.`;
  return ` Errors in its last output (values that may be private removed): ${clipTail(kept.join(' | '), DIAGNOSTICS_MAX)}${rest > 0 ? ` (${others} not shown)` : ''}`;
}
