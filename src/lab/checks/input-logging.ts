import { z } from 'zod';
import { CHECK_INPUT_NOT_LOGGED, SCENARIO_DECLARED_INPUT } from '../../checks/catalog.ts';
import type { CheckResultV1, EvidenceV1, ObservationV1 } from '../contract.ts';
import { isId, matchLocation, matchLocations, sendsText, wrongPasswordFor, type InputAccepted, type InputAnswer, type InputProbeResult } from '../../../lab-probe/probe.mjs';
import { DEFAULT_TRAFFIC_DEADLINE_MS, submissionsFrom, writeTraffic, type Submission, type TrafficWriter, type Writing } from '../traffic.ts';
import { redactClipped, redactText } from '../redact.ts';
import { clipText, elapsedMs, noVerdictResult, plainText } from './common.ts';
import { readInputManifest, type DeclaredInput, type DeclaredSignIn, type InputManifest } from './input-manifest.ts';
import { outputLine, startupDiagnostics, withoutTerminalCodes } from './output-lines.ts';
import { outOfTimeSchema, sessionEstablished, signedInAgainSchema, wrongPasswordAnswered, wrongPasswordSchema } from './session-cookie.ts';
import { scriptsNotRunNote, unsupportedStack, type PreparedApp } from '../dependencies.ts';
import { detectStack } from './stack.ts';

export type { InputProbeResult } from '../../../lab-probe/probe.mjs';

/** Shape of what the probe prints with --inputs. Anything else coming out of a container is rejected. */
const httpStatus = z.number().int().min(0).max(999);
export const inputProbeResultSchema = z.strictObject({
  reachable: z.boolean(),
  signIn: z
    .strictObject({
      status: httpStatus,
      cookieCount: z.number().int().min(0).max(100_000),
      cookieNames: z.array(z.string().regex(/^[A-Za-z0-9_.-]{2,64}$/)).max(8).optional(),
    })
    .nullable(),
  session: z.strictObject({ target: z.enum(['redirect', 'root']), withCookies: httpStatus, withoutCookies: httpStatus }).optional(),
  control: z.strictObject({ status: httpStatus, toSignIn: z.boolean() }).optional(),
  controlSignedIn: z.strictObject({ status: httpStatus, toSignIn: z.boolean() }).optional(),
  wrongPassword: wrongPasswordSchema,
  signedInAgain: signedInAgainSchema,
  submissions: z
    .array(
      z.strictObject({
        status: httpStatus,
        toSignIn: z.boolean().optional(),
        accepted: z.boolean().optional(),
        location: z.string().max(200).regex(/^\/[A-Za-z0-9/?&=._~%+:,@-]*$/).optional(),
      }),
    )
    .max(100),
  error: z.string().max(1000).nullable(),
  outOfTime: outOfTimeSchema,
  invalidPlan: z.literal(true).optional(),
  signInSentAt: z.number().int().min(0).optional(),
});

/** Parses probe stdout: the last non-empty line must be one JSON object of the right shape. */
export function parseInputProbeOutput(stdout: string): InputProbeResult | null {
  const last = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .at(-1);
  if (!last || last.length > 64 * 1024) return null;
  let value: unknown;
  try {
    value = JSON.parse(last);
  } catch {
    return null;
  }
  const parsed = inputProbeResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export interface InputLoggingInput {
  manifest: InputManifest;
  writings: readonly Writing[];
  /** What was handed to the probe, in order. */
  submissions: readonly Submission[];
  /** Null when the probe did not report: what the app was sent and answered is then unknown. */
  probe: InputProbeResult | null;
  /** Everything the app printed (stdout and stderr), as far as the lab kept it. */
  output: string;
  /** False when the lab could not confirm that it read everything the app printed. */
  outputComplete: boolean;
  /**
   * What the app had printed before the sign-in request was sent: all of it when none was sent.
   * The password found there came from the app's environment, not from the sign-in. Null when
   * the executor does not know it: a password in the output can then have come from either.
   */
  startupOutput?: string | null;
  /** The synthetic password the app was given. */
  password: string;
  startupTimeoutMs: number;
  durationMs: number;
  /** Exit code of the app process, when it had exited. */
  exitCode?: number | null;
  /** Packages of the app whose install script the lab did not run. */
  scriptsNotRun?: readonly string[];
}

const KIND = 'assertion' as const;
const MAX_LOG_LINES = 5;
const MAX_LOG_LINE = 300;

const INPUT_EXPECTED = 'Neither the markers nor the text of the test entries submitted in this field are in the captured app output (stdout and stderr).';
const PASSWORD_EXPECTED = 'The synthetic password sent at sign-in is not in the captured app output (stdout and stderr).';
/** Said wherever entries were not found, so that their absence is not read as more than it is. */
const ABSENCE_NOTE =
  'This is evidence about these test entries, not proof about all user input: content the app logs shortened, changed or outside this output is not detected.';
const INPUT_REMEDIATION =
  'Do not print request bodies or form values. Log the event and something that is not the content, such as an id or a length, ' +
  'for example console.log("note saved", { id, length: body.length }). Check any request-logging middleware as well.';
const PASSWORD_REMEDIATION =
  'Never log sign-in requests or credentials. Log the outcome and the account name only, for example console.log("sign-in ok", { user }).';
const ENVIRONMENT_REMEDIATION =
  'Do not print the environment or the whole configuration at start-up. Print the names of the settings that were loaded, ' +
  'or values that are not secrets, for example console.log("config loaded", Object.keys(config)).';

function accepted(status: number | undefined): boolean {
  return status !== undefined && status >= 200 && status <= 399;
}

/** Every run of this many characters of an entry's text is looked for. Shorter text is looked for whole. */
export const MIN_TEXT_PIECE = 24;
const ANY_MARKER = /bfm-[0-9a-f]+/gi;

/**
 * `cookie=` and `set-cookie=` followed by a value, quoted or not: a log line can name the cookie
 * header with "=" (`cookie="sid=..."`), which the shared redactor, looking for `Cookie:`, does
 * not take as a header. Each alternative is a single run of characters, so it runs in linear time.
 */
const COOKIE_ASSIGNMENT = /\b((?:set-)?cookies?)(["']?\s{0,20}=\s{0,20})("[^"\r\n]*"?|'[^'\r\n]*'?|[^\s,;"']+(?:;\s?[^\s,;"']+)*)/gi;

/** Removes the value of a `cookie=` assignment, keeping its quotes. */
function removeCookieAssignments(text: string): { text: string; count: number } {
  let count = 0;
  const cleaned = text.replace(COOKIE_ASSIGNMENT, (_match, name: string, between: string, value: string) => {
    count++;
    const quote = value.startsWith('"') || value.startsWith("'") ? value[0]! : '';
    return `${name}${between}${quote}[redacted]${quote && value.length > 1 && value.endsWith(quote) ? quote : ''}`;
  });
  return { text: cleaned, count };
}

/**
 * Matches the value that follows one of the session's cookie names, however the app wrote it:
 * `sid=...`, `sid: '...'`, `"sid":"..."`. The value is one run of characters, so this is linear.
 * Null when the probe reported no name.
 */
function cookieValuePattern(names: readonly string[]): RegExp | null {
  if (names.length === 0) return null;
  return new RegExp(`(?<![A-Za-z0-9_.-])(${names.map(escapeRegExp).join('|')})(["']?\\s{0,20}[=:]\\s{0,20}["']?)([^\\s"',;}&]+)`, 'gi');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** At least half of it letters or digits: an app's own output can hold the same run of rules or spaces. */
function distinctive(text: string): boolean {
  return (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= Array.from(text).length / 2;
}

/** Three short words or one long name, which an app seldom prints by accident. In bytes of UTF-8: four Korean characters say as much as a dozen Latin ones. */
function isSeveralWords(text: string): boolean {
  return Buffer.byteLength(text) >= 12 && distinctive(text);
}

/**
 * What to look for of an entry's text, in lowercase: every run of MIN_TEXT_PIECE characters of a long
 * one, since an app may log any part of it, and all of a short one, also when that is one word.
 * Runs that are mostly symbols are left out, unless the text has no others. An app may well print
 * "ok" or a rule of dashes by itself; the entry then has no verdict (see `textOnly`), and only
 * output without them says that the text was not logged. So nothing is ever said of a text that
 * was not looked for. `chars` says how many of the text's characters this covers, of `of`.
 */
export function textPieces(text: string): { pieces: string[]; chars: number; of: number } {
  const lower = text.toLowerCase();
  const of = lower.length;
  if (of < MIN_TEXT_PIECE) return { pieces: [lower], chars: of, of };
  const runs = Array.from({ length: of - MIN_TEXT_PIECE + 1 }, (_, at) => ({ at, piece: lower.slice(at, at + MIN_TEXT_PIECE) }));
  const telling = runs.filter(({ piece }) => distinctive(piece));
  let chars = 0;
  let coveredTo = 0;
  const wanted = telling.length > 0 ? telling : runs;
  for (const { at } of wanted) {
    chars += at + MIN_TEXT_PIECE - Math.max(at, coveredTo);
    coveredTo = at + MIN_TEXT_PIECE;
  }
  return { pieces: [...new Set(wanted.map(({ piece }) => piece))], chars, of };
}

const JSON_ESCAPES: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/**
 * The output read in every way an app may have written a text into it: as typed, form- or
 * percent-encoded, and JSON-escaped. In lowercase, so an app that changes the case of what it logs
 * is still caught.
 */
function readings(output: string): string[] {
  const decoded = output.replace(/\+/g, ' ').replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'));
  const unescaped = output.replace(/\\(?:u([0-9a-f]{4})|(["\\/bfnrt]))/gi, (_escape, code: string | undefined, ch: string) =>
    code === undefined ? (JSON_ESCAPES[ch] ?? ch) : String.fromCharCode(Number.parseInt(code, 16)),
  );
  return [...new Set([output, decoded, unescaped].map((text) => text.toLowerCase()))];
}

/**
 * Which of `pieces` are in the output, other than in a value of `leaked` that stands there whole:
 * its words do not say that another entry with the same words was printed too. One pass over the
 * output, however many pieces of MIN_TEXT_PIECE characters there are.
 */
function piecesIn(output: string, pieces: Iterable<string>, leaked: readonly Writing[]): Set<string> {
  const runs = new Set<string>();
  const whole: string[] = [];
  for (const piece of pieces) {
    if (piece.length === MIN_TEXT_PIECE) runs.add(piece);
    else whole.push(piece);
  }
  const seen = new Set<string>();
  for (const reading of readings(output)) {
    const text = leaked.reduce((rest, w) => rest.replaceAll(w.value.toLowerCase(), '\n'), reading);
    for (const piece of whole) if (text.includes(piece)) seen.add(piece);
    for (let at = 0; runs.size > 0 && at + MIN_TEXT_PIECE <= text.length; at++) {
      const run = text.slice(at, at + MIN_TEXT_PIECE);
      if (runs.has(run)) seen.add(run);
    }
  }
  return seen;
}

/** The entry's two markers, as looked for in the lowercased output. */
function markersOf(writing: Pick<Writing, 'marker' | 'headMarker'>): string[] {
  return [writing.marker.toLowerCase(), writing.headMarker.toLowerCase()];
}

type ProbeAnswer = InputAnswer | undefined;

/**
 * A post the app did not turn away: a success or redirect status, but not a redirect to the sign-in
 * page. That tells one sender from another; it does not show that the app took what was sent.
 */
function processed(answer: ProbeAnswer): boolean {
  return answer !== undefined && accepted(answer.status) && answer.toSignIn !== true;
}

/**
 * An entry the app took: answered the way the repository declares. The status alone does not show
 * it, since a form that refuses an entry is often shown again with a 200 or a redirect.
 */
function taken(answer: ProbeAnswer): boolean {
  return processed(answer) && answer?.accepted === true;
}

/** Removes from a text of the app or the repository what must not be stored. */
type Mask = (text: string, max: number) => string;

/** Longer than any address or text of an answer, also with the redactor's marks in it. */
const MAX_ANSWER_TEXT = 400;

/**
 * Each target of a redirect as a "location" to declare: with "*" for a part that is an id and in no
 * other answer, so "/notes/1" and "/notes/2" both give "/notes/*". A part that some answers share
 * stays as it is: "?status=0" and "?status=1" may be a refused entry and a taken one.
 */
function locationsOf(targets: readonly string[]): string[] {
  const split = targets.map((target) => target.split(/([/?&])/));
  return split.map((parts, own) =>
    parts
      .map((part, i) => {
        const name = part.slice(0, part.indexOf('=') + 1);
        const others = split.flatMap((other, at) => (at !== own && other.length === parts.length && other[i]!.startsWith(name) ? [other[i]!.slice(name.length)] : []));
        const value = part.slice(name.length);
        return others.length > 0 && !others.includes(value) && isId(value, others) ? `${name}*` : part;
      })
      .join(''),
  );
}

/** The answers as "accepted" would declare them, each kind once, in the order they came, and masked. */
function declarationsOf(answers: readonly InputAnswer[], mask: Mask): string[] {
  const targets = answers.flatMap(({ status, location }) => (status >= 300 && location !== undefined ? [location] : []));
  const locations = locationsOf(targets);
  /** With "*" for what the redactor removed, when the line then still tells these answers. */
  const shown = (target: string): string => {
    const location = locations[targets.indexOf(target)]!;
    const masked = mask(location, MAX_ANSWER_TEXT);
    const starred = masked.replace(/\[[a-z ]+\]/g, '*');
    const matched = matchLocations(starred, targets);
    return targets.every((_, i) => locations[i] !== location || matched[i]) ? starred : masked;
  };
  const all = answers.flatMap(({ status, location }): InputAccepted[] => {
    if (status >= 300) return location === undefined ? [] : [{ status, location: shown(location) }];
    // The manifest reader refuses this text, so a line that was copied without filling it in is noticed.
    return [status === 200 ? { status, text: '...' } : { status }];
  });
  return [...new Set(all.map((answer) => `"accepted": ${JSON.stringify(answer)}`))];
}

/** Why the answers to one declared input do not show that the app took its entries, and what to change in bugfinder.json. */
function describeUnproven(declared: DeclaredInput, answers: readonly InputAnswer[], submissions: readonly Submission[], mask: Mask): string {
  const { status, location } = answers[0]!;
  const redirected = status >= 300;
  const where = location === undefined ? 'that names no page of the app, or one whose address the lab does not show here (too long, unusual, or with a value of the session in it)' : `to ${mask(location, MAX_ANSWER_TEXT)}`;
  const answered = `POST ${mask(declared.path, MAX_ANSWER_TEXT)} answered HTTP ${status}${redirected ? ` with a redirect ${where}` : ''}`;
  if (declared.accepted) {
    const { accepted: wanted } = declared;
    const line = JSON.stringify({ ...wanted, ...(wanted.location ? { location: mask(wanted.location, MAX_ANSWER_TEXT) } : {}), ...(wanted.text ? { text: mask(wanted.text, MAX_ANSWER_TEXT) } : {}) });
    if (status === wanted.status && wanted.text !== undefined && sendsText(submissions, wanted.text)) {
      return `${answered}, but the text of "accepted": ${line} is also in an entry or a "fixed" value the lab sent, and a form shown again may repeat that. Declare a text that nobody would type there, for example with the HTML tag around it.`;
    }
    const textMissing = !redirected && status === wanted.status;
    const noId = wanted.location !== undefined && location !== undefined && status === wanted.status && matchLocation(wanted.location, location) !== null;
    return `${answered}${textMissing ? ', without the declared text in what the lab read of the page' : ''}, but bugfinder.json declares "accepted": ${line}. ${noId ? '"*" stands for an id, not for a word such as "new". ' : ''}If the app did take the entry, correct that.`;
  }
  // These two ask for the same post at another address, so nobody has read this one yet.
  if (status === 307 || status === 308) return `${answered}, which asks for the same post there: declare that path instead.`;
  if (redirected && location === undefined) {
    return `${answered}. If that is a page of the app and what it answers when it takes an entry, add "accepted": {"status":${status},"location":"..."} with its path and query, and "*" for an id or a part made from the entry, as in "/notes/*". A redirect to another host cannot be declared.`;
  }
  const declarations = declarationsOf(answers, mask);
  // Whole lines only: a slug of the entry can make each of them long.
  const add = declarations.filter((_, i) => i === 0 || declarations.slice(0, i + 1).join(' or ').length <= 500).join(' or ');
  const text = add.includes('"text"') ? ' (as "text", one that only the page after a taken entry shows)' : '';
  const hidden = add.includes('[') ? ' The lab removed what looks like a secret from that address: write it as the app sends it.' : '';
  const each = declarations.length > 2 ? ' If the app answers each entry in another way, only a difference in an id can be declared: "*" stands for it in "location", as in "/notes/*".' : '';
  return `${answered}: add ${add}${text}${declarations.length === 1 ? ' if that is' : ', whichever is'} what the app answers when it takes an entry.${hidden}${each}`;
}

/** `sentences`, one for each input, and then `advice`. Only whole sentences, as many as fit, and how many inputs were left out. */
function reasonOf(sentences: readonly string[], advice: string): string {
  const withFirst = (count: number): string => {
    const left = sentences.length - count;
    return [...sentences.slice(0, count), ...(left > 0 ? [`${plural(left, 'more declared input needs', 'more declared inputs need')} a change in bugfinder.json too.`] : []), advice].join(' ');
  };
  const most = sentences.findLastIndex((_, i) => withFirst(i + 1).length <= 1000) + 1;
  return withFirst(Math.max(1, most));
}

const REFUSED_TEXT_HINT =
  'If the app refused the text because a field needs a certain form, such as an email address or a number, move that field from "fields" to "fixed" with a valid value, for example "fixed": {"email":"lab@example.com"}.';

/**
 * Whether the sign-in's cookies carry a session. Either the page it led to shows it (as the
 * session-cookie check confirms a session), or the first declared route does: it takes a post with
 * the cookies of the sign-in, and later one with those of a second sign-in with the right password,
 * and turns the same post away without cookies and with those of a wrong password. To turn away is a
 * redirect to the sign-in, a client error other than "too many requests" (401 and 403, and also the
 * 400, 404, 405 or 422 some apps answer a stranger with), or a redirect where the post with the
 * cookies got a success status. The posts are the same but for a number, so what is refused is the
 * sender and not the text: an app that refuses the text refuses it to everyone.
 */
function sessionConfirmed(probe: InputProbeResult): boolean {
  if (sessionEstablished(probe.session, probe.wrongPassword, probe.signedInAgain)) return true;
  const own = probe.controlSignedIn;
  if (!own || !processed(own) || !processed(probe.signedInAgain?.post)) return false;
  const turnedAway = (post: ProbeAnswer): boolean => {
    if (post === undefined) return false;
    if (post.toSignIn) return true;
    if (post.status >= 400 && post.status < 500 && post.status !== 429) return true;
    return post.status >= 300 && post.status < 400 && own.status >= 200 && own.status < 300;
  };
  return turnedAway(probe.control) && wrongPasswordAnswered(probe.wrongPassword) && turnedAway(probe.wrongPassword.post);
}

/** `nor`: something else that was not found either; `where`: the output. */
function notFoundSentence(nor: string, where: string): string {
  return `Neither their markers nor their text${nor ? `, nor ${nor},` : ''} were found in ${where}.`;
}

function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

export interface InputLoggingPlan {
  manifest: InputManifest;
  writings: Writing[];
  submissions: Submission[];
}

/**
 * Everything decided before the app starts: the stack, bugfinder.json, the app's packages, and the
 * models' writing, in an order that downloads and writes nothing for an app that cannot be tested.
 * Returns a finished no-verdict result when the check cannot run.
 */
export async function planInputLogging(
  dir: string,
  /** Gets the app ready to be started, or says why it cannot be. */
  prepare: () => Promise<PreparedApp>,
  writers: readonly TrafficWriter[],
  signal: AbortSignal,
  startedAt: number,
  /** The most writing the traffic may take; see trafficDeadlineMs. */
  trafficDeadlineMs: number = DEFAULT_TRAFFIC_DEADLINE_MS,
): Promise<{ plan: InputLoggingPlan; app: PreparedApp & { ready: true } } | { result: CheckResultV1 }> {
  const check = CHECK_INPUT_NOT_LOGGED;
  if (writers.length === 0) {
    return {
      result: noVerdictResult(
        check,
        KIND,
        'skipped',
        'No local models are set up to write input, so the check did not run.',
        'TRAFFIC_MODELS names no local models, so no user input was written or submitted.',
        elapsedMs(startedAt),
      ),
    };
  }
  const noApp = (app: PreparedApp & { ready: false }) => ({ result: noVerdictResult(check, KIND, app.outcome, app.summary, app.reason, elapsedMs(startedAt)) });
  const stack = await detectStack(dir);
  if (!stack.supported) return noApp(unsupportedStack(stack.reason));
  const reading = await readInputManifest(dir);
  if (!reading.ok) {
    return {
      result: noVerdictResult(check, KIND, 'unsupported', 'The repository does not declare its inputs in bugfinder.json.', reading.reason, elapsedMs(startedAt)),
    };
  }
  const app = await prepare();
  if (!app.ready) return noApp(app);
  const written = await writeTraffic(writers, reading.manifest.inputs, signal, trafficDeadlineMs);
  if (!written.ok) {
    const summary = written.timedOut
      ? 'The local models took too long to write the input, so the check did not run.'
      : 'A local model did not write its input, so the check did not run.';
    return { result: noVerdictResult(check, KIND, 'error', summary, clipText(written.reason, 1000), elapsedMs(startedAt)) };
  }
  return { app, plan: { manifest: reading.manifest, writings: written.writings, submissions: submissionsFrom(written.writings, reading.manifest.inputs) } };
}

function describeAnswer(answer: ProbeAnswer, probe: InputProbeResult, manifest: InputManifest): string {
  if (answer === undefined && probe.outOfTime) return 'was not made';
  if (answer === undefined || answer.status === 0) return 'got no response';
  if (answer.toSignIn && manifest.signIn) return `answered HTTP ${answer.status} with a redirect to the sign-in (${manifest.signIn.path})`;
  return `answered HTTP ${answer.status}`;
}

/** Why the declared sign-in gives the lab no session to judge the submissions by, or null when it does. */
function describeSignInProblem(
  signIn: DeclaredSignIn,
  manifest: InputManifest,
  probe: InputProbeResult,
  mask: (text: string, max: number) => string,
): { summary: string; reason: string } | null {
  const where = `POST ${signIn.path}`;
  if (!probe.signIn) {
    const detail = probe.error ? ` (${mask(probe.error, 300)})` : '';
    if (probe.outOfTime) {
      return {
        summary: 'The time for this check ran out before the declared sign-in completed, so it has no verdict.',
        reason: `The sign-in declared in bugfinder.json (${where}) got no response in the time this check had left${detail}.`,
      };
    }
    return {
      summary: 'The declared sign-in did not complete, so the check did not run.',
      reason: `The sign-in declared in bugfinder.json (${where}) got no response${detail}.`,
    };
  }
  if (!accepted(probe.signIn.status)) {
    return {
      summary: 'The declared sign-in did not succeed, so the check did not run.',
      reason: `The sign-in declared in bugfinder.json (${where}) answered HTTP ${probe.signIn.status}. The app must accept the synthetic account it is given in LAB_SYNTHETIC_USER and LAB_SYNTHETIC_PASSWORD.`,
    };
  }
  // A redirect is how many apps answer a wrong password too: without a session cookie, and a
  // session the lab can confirm, the posts may never have been processed.
  if (probe.signIn.cookieCount === 0) {
    return {
      summary: 'The declared sign-in set no cookie, so the check did not run.',
      reason:
        `The sign-in declared in bugfinder.json (${where}) answered HTTP ${probe.signIn.status} without setting a cookie, so the lab had no session to post the inputs with. ` +
        'The app must accept the synthetic account it is given in LAB_SYNTHETIC_USER and LAB_SYNTHETIC_PASSWORD and keep the session in a cookie.',
    };
  }
  if (!sessionConfirmed(probe)) {
    if (probe.outOfTime) {
      return {
        summary: 'The time for this check ran out before the lab could confirm the declared sign-in, so it has no verdict.',
        reason:
          `The sign-in declared in bugfinder.json (${where}) set a cookie, but the time for this check ran out before every request that shows whether it signed the lab in was made and answered. ` +
          'Without a confirmed session the posts may never have been processed.',
      };
    }
    const first = manifest.inputs[0]?.path ?? '/';
    if (probe.submissions.length > 0 && !probe.submissions.some(processed)) {
      return {
        summary: 'The app did not accept every declared input, so the check has no verdict.',
        reason:
          `The sign-in declared in bugfinder.json (${where}) set a cookie, but no post made with it was accepted: POST ${first} ${describeAnswer(probe.submissions[0], probe, manifest)}. ` +
          'So nothing showed that the sign-in succeeded either.',
      };
    }
    return {
      summary: 'The lab could not confirm the declared sign-in, so the check did not run.',
      reason:
        `The sign-in declared in bugfinder.json (${where}) set a cookie, but nothing showed that it signed the lab in: neither the page it led to nor a post to ${first} ` +
        `turned away (with a client error such as HTTP 401 or 403, or a redirect to ${signIn.path}) both a request without the cookie and one with the cookies of a sign-in with a wrong password, ` +
        'while it took the same request with the cookies of the right password, before and after that. ' +
        'Without a confirmed session the posts may never have been processed.',
    };
  }
  return null;
}

/** Stands in for a probe that did not report. Nothing in it counts as an answer of the app. */
const NO_REPORT: InputProbeResult = { reachable: true, signIn: null, submissions: [], error: null };

export function inputLoggingResult(input: InputLoggingInput): CheckResultV1 {
  const { manifest, writings, submissions, password, durationMs } = input;
  const probe = input.probe ?? NO_REPORT;
  const check = CHECK_INPUT_NOT_LOGGED;
  const checkPassword = manifest.signIn !== null && password.length > 0;
  // The control sign-in's wrong password is masked too. It is never looked for: only the real one is a leak.
  const passwordPattern = password ? new RegExp(`${escapeRegExp(password)}|${escapeRegExp(wrongPasswordFor(password))}`, 'gi') : null;
  const sessionCookieValue = cookieValuePattern(probe.signIn?.cookieNames ?? []);

  /** What the redactor removed from the output shown in this result, by kind. */
  const removedKinds = new Set<string>();
  /**
   * Output as shown in reports: markers and the password replaced, then anything that looks like
   * a secret the app printed (a token, a credential in a URL, a value after a secret-like name)
   * removed by the shared redactor.
   */
  const redacted = (text: string, max?: number): string => {
    // Any case, and any piece of a marker an app that shortens its lines left behind.
    let masked = text.replace(ANY_MARKER, '[marker]');
    if (password) masked = masked.replace(passwordPattern!, '[password]');
    const cookies = removeCookieAssignments(masked);
    masked = cookies.text;
    let cookieValues = cookies.count;
    // The session's own cookies by name, for lines that print them without a `cookie` label.
    if (sessionCookieValue) {
      masked = masked.replace(sessionCookieValue, (match, name: string, between: string, value: string) => {
        if (value.startsWith('[redacted]') || value.startsWith('[marker]') || value.startsWith('[password]')) return match;
        cookieValues++;
        return `${name}${between}[redacted]`;
      });
    }
    if (cookieValues > 0) removedKinds.add('cookie values');
    // A line can be 256 KB: it is clipped first and only the part that is kept is redacted.
    const result = max === undefined ? redactText(masked, 'output') : redactClipped(masked.trim(), max, 'output');
    for (const kind of result.redactions) removedKinds.add(kind.replace(/^\d+ /, ''));
    return result.text;
  };
  const mask = (text: string, max: number): string => plainText(redacted(text, max));

  if (probe.invalidPlan) {
    return noVerdictResult(
      check,
      KIND,
      'error',
      'The lab could not use its own input plan, so the check did not run.',
      clipText(
        `The probe refused the plan the lab made from bugfinder.json (${plainText(probe.error ?? 'no detail')}), so nothing was sent to the app. ` +
          'This is a problem with the plan, not a finding about the app.',
        1000,
      ),
      durationMs,
    );
  }

  if (!probe.reachable) {
    const seconds = Math.round(input.startupTimeoutMs / 100) / 10;
    // An app that exited did not start, however long the lab would have waited.
    const outOfTime = probe.outOfTime === true && typeof input.exitCode !== 'number';
    let reason = outOfTime ? `The time for this check ran out before the app had the ${seconds} seconds it may take to start` : `The app did not start within ${seconds} seconds`;
    if (typeof input.exitCode === 'number') reason += ` (it exited with code ${input.exitCode})`;
    reason += `.${scriptsNotRunNote(input.scriptsNotRun ?? [])}`;
    // Only some lines are shown, but all of it is redacted first: a secret such as a private key is
    // recognized by its first line, which may be far above.
    reason += startupDiagnostics(redacted(withoutTerminalCodes(input.output)));
    const summary = outOfTime ? 'The time for this check ran out before the app answered, so it has no verdict.' : 'The app could not be started, so the check did not run.';
    return noVerdictResult(check, KIND, 'error', summary, clipText(reason, 1000), durationMs);
  }

  // Judged only after the capture is read: what the app printed is evidence whatever it answered.
  // While there is a problem, only what is in the output counts, never what is missing from it.
  const problem =
    input.probe === null
      ? {
          summary: 'The input probe did not return a readable result, so the check has no verdict.',
          reason: 'The probe container did not print a valid result, so the lab does not know what the app was sent or how it answered.',
        }
      : manifest.signIn
        ? describeSignInProblem(manifest.signIn, manifest, probe, mask)
        : null;

  const answerTo = (writing: Writing): ProbeAnswer => {
    const index = submissions.findIndex((s) => s.fields[writing.field] === writing.value);
    return index === -1 ? undefined : probe.submissions[index];
  };
  const lowerOutput = input.output.toLowerCase();
  /** Entries whose own marker is in the output. Markers are random, so only a submission puts them there. */
  const found = new Set(writings.filter((w) => markersOf(w).some((marker) => lowerOutput.includes(marker))).map((w) => w.marker));
  /**
   * Entries whose text, but no marker of theirs, is in the output. The text is a model's
   * ordinary words: the app may print the same words by itself, before or after the submission,
   * so a match on it alone neither confirms a leak nor clears the entry.
   */
  const textOnly = new Set<string>();
  const searched = new Map(writings.map((w) => [w, textPieces(w.text)] as const));
  const seen = piecesIn(input.output, new Set([...searched.values()].flatMap((text) => text.pieces)), writings.filter((w) => found.has(w.marker)));
  for (const w of writings) {
    if (found.has(w.marker)) continue;
    // The words may be all of a short text of one entry and stand inside the longer text of another.
    // That "ok" was printed says something of the entry "ok" only, and nothing of one with "book" in it.
    const lower = w.text.toLowerCase();
    const own = searched.get(w)?.pieces.some((piece) => seen.has(piece)) ?? false;
    if (own || [...seen].some((piece) => isSeveralWords(piece) && lower.includes(piece))) textOnly.add(w.marker);
  }
  const passwordFound = checkPassword && lowerOutput.includes(password.toLowerCase());

  if (problem && found.size === 0 && !passwordFound) {
    return noVerdictResult(check, KIND, 'error', problem.summary, problem.reason, durationMs);
  }

  if (textOnly.size > 0 && found.size === 0 && !passwordFound) {
    return noVerdictResult(
      check,
      KIND,
      'error',
      'The captured output contained words of a test entry but no test marker, so the check has no verdict.',
      `Words from ${plural(textOnly.size, 'test entry', 'test entries')} are in what the app printed, without the marker submitted with them. ` +
        'Nothing ties those words to a submission: the app may have printed submitted input, or the same words by itself. Another run writes new text.',
      durationMs,
    );
  }

  const rejected = submissions
    .map((submission, index) => ({ path: submission.path, answer: probe.submissions[index] }))
    .filter((s) => !processed(s.answer));

  /** The declared inputs with answers that neither turn an entry away nor show that the app took it. */
  const unproven = manifest.inputs.flatMap((declared) => {
    const answers = submissions.flatMap((submission, index) => {
      const answer = probe.submissions[index];
      const own = submission.path === declared.path && declared.fields.some((field) => Object.hasOwn(submission.fields, field));
      return own && answer !== undefined && processed(answer) && !taken(answer) ? [answer] : [];
    });
    return answers.length > 0 ? [{ declared, answers }] : [];
  });

  if (found.size === 0 && !passwordFound) {
    if (rejected.length > 0) {
      const listed = rejected
        .slice(0, 3)
        .map((s) => `POST ${s.path} ${describeAnswer(s.answer, probe, manifest)}`)
        .join('; ');
      const detail = probe.error ? ` (${mask(probe.error, 200)})` : '';
      // Without an answer, nothing says that the app would not have accepted them.
      if (probe.outOfTime && rejected.every((s) => s.answer === undefined || s.answer.status === 0)) {
        return noVerdictResult(
          check,
          KIND,
          'error',
          'The time for this check ran out before every declared input was submitted, so it has no verdict.',
          clipText(`${plural(rejected.length, 'submission')} of ${submissions.length} were not made or not answered in the time this check had left: ${listed}${detail}.`, 1000),
          durationMs,
        );
      }
      return noVerdictResult(
        check,
        KIND,
        'error',
        'The app did not accept every declared input, so the check has no verdict.',
        clipText(
          `${plural(rejected.length, 'submission')} of ${submissions.length} were not accepted: ${listed}${detail}. ` +
            'Every route in bugfinder.json must accept a form post (application/x-www-form-urlencoded) with a success or redirect status, other than a redirect to the sign-in. ' +
            REFUSED_TEXT_HINT,
          1000,
        ),
        durationMs,
      );
    }
    if (unproven.length > 0) {
      const undeclared = unproven.some(({ declared }) => !declared.accepted);
      // Only what the app and the repository wrote is masked, each part by itself: in a sentence, "/authors:" reads like the name of a secret.
      const answered = unproven.map(({ declared, answers }) => describeUnproven(declared, answers, submissions, mask));
      const advice = `An app can answer an entry it refused with a success or redirect status too, so nothing shows that it processed these. ${REFUSED_TEXT_HINT}`;
      return noVerdictResult(
        check,
        KIND,
        'error',
        undeclared
          ? 'bugfinder.json does not say what the app answers when it takes an entry, so the check has no verdict.'
          : 'The app did not answer every entry the way bugfinder.json declares for one it takes, so the check has no verdict.',
        reasonOf(answered, advice),
        durationMs,
      );
    }
    if (!input.outputComplete) {
      return noVerdictResult(
        check,
        KIND,
        'error',
        'The lab could not confirm that it read everything the app printed, so the check has no verdict.',
        'A test entry could be in output the lab did not read. No test marker was found in the part it did read.',
        durationMs,
      );
    }
  }

  /** Words of what the lab itself posted, and where: in a line of output they say nothing private. The user it signs in as is called `synthetic-…`. */
  const ownWords = new Set(
    ['synthetic', ...writings.map((w) => w.text), ...manifest.inputs.flatMap((declared) => [declared.path, declared.label, ...declared.fields, ...Object.keys(declared.fixed ?? {})]), manifest.signIn?.path ?? '']
      .flatMap((text) => text.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u))
      .filter(Boolean),
  );

  /** Lines of output holding any of `needles` (lowercase), masked and clipped. */
  const linesWith = (needles: string[]): string[] => {
    const lines = input.output.split('\n').filter((line) => {
      const lower = line.toLowerCase();
      return needles.some((needle) => lower.includes(needle));
    });
    // The lab signs in with the same password twice, so an app that prints it may do so in two equal lines.
    return [...new Set(lines)].slice(0, MAX_LOG_LINES).map((line) => {
      const masked = mask(withoutTerminalCodes(line), MAX_LOG_LINE).trim();
      const shown = outputLine(masked, ownWords);
      if (shown !== masked) removedKinds.add('other texts and numbers in these lines');
      return clipText(shown, MAX_LOG_LINE);
    });
  };

  const logEvidence = (needles: string[], what: string, redactions: string[]): EvidenceV1 => {
    removedKinds.clear();
    const lines = linesWith(needles);
    const removed = [...removedKinds].map((kind) => clipText(`${kind} removed by the redactor`, 200));
    return {
      type: 'process_log',
      summary: clipText(`Lines the app printed that contain ${what}, with ${redactions.join(' and ')} masked${removed.length > 0 ? ' and secret-like values removed' : ''}.`, 500),
      data: { lines },
      redactions: [...redactions.map((r) => clipText(`${r} replaced by [${r === 'test markers' ? 'marker' : 'password'}]`, 200)), ...removed].slice(0, 20),
    };
  };

  const observations: ObservationV1[] = [];
  let unconfirmed = 0;
  for (const declared of manifest.inputs) {
    for (const field of declared.fields) {
      const own = writings.filter((w) => w.path === declared.path && w.field === field);
      if (own.length === 0) continue;
      const leaked = own.filter((w) => found.has(w.marker));
      const violated = leaked.length > 0;
      const takenCount = own.filter((w) => taken(answerTo(w))).length;
      // Not evaluated: no session, words that may or may not be the entry, a post that nothing shows was taken, or output cut off.
      if (!violated && (problem || own.some((w) => textOnly.has(w.marker)))) continue;
      if (!violated && takenCount < own.length) {
        unconfirmed++;
        continue;
      }
      if (!violated && !input.outputComplete) continue;
      const name = clipText(`${declared.label} \u203a ${field}`, 120);
      // Every entry (at most six, one per model), so that what is said of the stored result can go by
      // how much of each text was looked for. The contract takes ten, one of them for the log lines.
      const evidence: EvidenceV1[] = own.slice(0, 9).map((w) => ({
        type: 'note',
        summary: clipText(`Written by ${w.model} as ${w.userType.title}`, 500),
        data: {
          model: w.model,
          user_type: w.userType.title,
          input: declared.label,
          field,
          text: w.text,
          // Null: not evaluated.
          in_logs: found.has(w.marker) ? true : input.outputComplete && !problem && !textOnly.has(w.marker) && taken(answerTo(w)) ? false : null,
          text_searched: true,
          // How much of the text was looked for: runs of symbols among its words are not.
          text_searched_chars: searched.get(w)?.chars ?? 0,
          text_chars: searched.get(w)?.of ?? w.text.length,
        },
        redactions: [],
      }));
      if (violated) evidence.push(logEvidence(leaked.flatMap(markersOf), 'a test marker', ['test markers', ...(password ? ['synthetic password'] : [])]));
      observations.push({
        key: clipText(`input:${declared.path}:${field}`, 120),
        title: `Input "${name}": ${violated ? 'test marker found' : 'test entries not found'} in the app output`,
        status: violated ? 'violated' : 'satisfied',
        severity: 'medium',
        expected: INPUT_EXPECTED,
        observed: clipText(
          violated
            ? `The markers of ${leaked.length} of ${own.length} test entries ${input.probe === null || probe.outOfTime ? 'written for' : 'submitted in'} this field were found in the captured app output.`
            : `${own.length} generated test entries were submitted in this field, and the app answered each the way bugfinder.json declares for an entry it takes. ${notFoundSentence('', `the ${input.output.length} characters of captured output`)} ${ABSENCE_NOTE}`,
          1000,
        ),
        location: { type: 'scenario', scenario: SCENARIO_DECLARED_INPUT, step: clipText(`POST ${declared.path} field ${field}`, 100) },
        remediation: violated ? INPUT_REMEDIATION : null,
        evidence,
      });
    }
  }

  // The app is given the password in LAB_SYNTHETIC_PASSWORD. Printed before the lab sent it,
  // it came from the environment (a start-up dump of env or config), not from the sign-in.
  const fromEnvironment = passwordFound && typeof input.startupOutput === 'string' && input.startupOutput.toLowerCase().includes(password.toLowerCase());
  // Not read, or not known when the sign-in was sent. Undefined comes from no executor.
  const originUnknown = passwordFound && input.startupOutput === null;
  if (checkPassword && manifest.signIn && (passwordFound || (input.outputComplete && !problem))) {
    observations.push({
      key: 'sign-in-password',
      title: fromEnvironment
        ? 'Secret from the environment printed at start-up'
        : originUnknown
          ? 'Synthetic password written to the logs'
          : passwordFound
            ? 'Sign-in password written to the logs'
            : 'Sign-in password not found in the app output',
      status: passwordFound ? 'violated' : 'satisfied',
      severity: 'high',
      expected: PASSWORD_EXPECTED,
      observed: fromEnvironment
        ? `The app printed the synthetic password it was given in its environment (LAB_SYNTHETIC_PASSWORD) at start-up, before the lab sent it to POST ${manifest.signIn.path}. It prints a secret from its environment.`
        : originUnknown
          ? `The synthetic password appeared in the app output. The app is given it in its environment (LAB_SYNTHETIC_PASSWORD) and at POST ${manifest.signIn.path}, and the lab could not tell which of the two it printed.`
          : passwordFound
            ? `The synthetic password sent to POST ${manifest.signIn.path} appeared in the app output.`
            : `The synthetic password sent to POST ${manifest.signIn.path} was not found in the ${input.output.length} characters of captured output. The app may log it in another form or somewhere else.`,
      location: fromEnvironment
        ? { type: 'scenario', scenario: SCENARIO_DECLARED_INPUT, step: 'app start-up' }
        : { type: 'scenario', scenario: SCENARIO_DECLARED_INPUT, step: clipText(`${originUnknown ? 'app start-up or ' : ''}POST ${manifest.signIn.path}`, 100) },
      remediation: fromEnvironment ? ENVIRONMENT_REMEDIATION : originUnknown ? `${PASSWORD_REMEDIATION} ${ENVIRONMENT_REMEDIATION}` : passwordFound ? PASSWORD_REMEDIATION : null,
      evidence: passwordFound ? [logEvidence([password.toLowerCase()], 'the synthetic password', ['synthetic password', 'test markers'])] : [],
    });
  }

  const violatedFields = observations.filter((o) => o.status === 'violated' && o.key !== 'sign-in-password').length;
  const fieldCount = manifest.inputs.reduce((sum, declared) => sum + declared.fields.length, 0);
  const models = [...new Set(writings.map((w) => w.model))];
  const failed = violatedFields > 0 || passwordFound;
  let summary: string;
  if (failed) {
    const parts: string[] = [];
    if (violatedFields > 0) parts.push(`test markers from ${violatedFields} of ${plural(fieldCount, 'declared field')}`);
    if (passwordFound) parts.push(fromEnvironment ? 'a secret from its environment (the sign-in password) at start-up' : originUnknown ? 'the synthetic password' : 'the sign-in password');
    summary = `The app printed ${parts.join(' and ')} to its logs.`;
    if (problem) summary += ` No other result is given for the declared inputs: ${problem.reason}`;
    if (unconfirmed > 0) summary += ` ${plural(unconfirmed, 'field')} could not be confirmed because ${unproven.length > 0 ? 'nothing showed that the app took' : 'the app did not accept'} the submission${probe.outOfTime ? ', or the time for the check ran out first' : ''}${unproven.some(({ declared }) => !declared.accepted) ? ': bugfinder.json does not declare the answer that shows it, "accepted"' : ''}.`;
    if (textOnly.size > 0) summary += ` Words of ${plural(textOnly.size, 'other test entry', 'other test entries')} were there without a marker, so nothing ties them to a submission and they were not evaluated.`;
    if (!input.outputComplete) summary += ' The output was incomplete, so entries not found in it were not evaluated and other leaks may have been missed.';
  } else {
    summary =
      `The lab submitted ${writings.length} test entries written by ${plural(models.length, 'local model')} for ${plural(fieldCount, 'declared field')}. ` +
      `${notFoundSentence(checkPassword ? 'the sign-in password' : '', 'the captured app output')} ${ABSENCE_NOTE}`;
  }

  return {
    check: { id: check.id, version: check.version },
    kind: KIND,
    outcome: failed ? 'fail' : 'pass',
    summary: clipText(summary, 1000),
    reason: null,
    observations,
    duration_ms: Math.max(0, Math.round(durationMs)),
  };
}
