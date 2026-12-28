export interface ProbeCookie {
  name: string;
  valueLength: number;
  /** Standard attributes only (Expires, Max-Age, Domain, Path, Secure, HttpOnly, SameSite, Partitioned, Priority). */
  attributes: string[];
  /** Parts after the first `;` that are not standard attributes. Counted, never recorded. */
  unknownAttributes: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string | null;
}

export interface ProbeSignIn {
  status: number;
  /** Every Set-Cookie header of the response. */
  cookieCount: number;
  /** How many of them lack HttpOnly. */
  withoutHttpOnly: number;
  /** Details of at most 20 cookies, those without HttpOnly first, in response order. */
  cookies: ProbeCookie[];
}

/**
 * The page the sign-in led to (its redirect target, else the root), requested once
 * with the cookies the sign-in set and once without. Status 0 means no response, or that no time
 * was left to ask (see `outOfTime`).
 */
export interface ProbeSession {
  target: 'redirect' | 'root';
  withCookies: number;
  withoutCookies: number;
}

/**
 * The control for a sign-in: the same sign-in once more, with a wrong password. Absent from
 * a probe that made none; the lab then confirms no session.
 */
export interface ProbeWrongPassword {
  /** What the attempt answered. 0 means no response, or no time to ask: nothing after it was asked. */
  status: number;
  /** Whether it set cookies of exactly the names the real sign-in set. */
  sameCookies?: boolean;
  /** The page of `session`, requested with the cookies of this attempt. */
  page?: number;
  /** The page this attempt was itself redirected to, when that is another page of the app. */
  ownPage?: { withCookies: number; withoutCookies: number };
  /** Input probe only: the first declared route, posted with the cookies of this attempt (as `control`). */
  post?: { status: number; toSignIn: boolean };
}

/**
 * The control for the refusal: the right password once more, after the wrong one. Absent when the
 * wrong one got no answer, and from a probe that made none; the lab then confirms no session.
 */
export interface ProbeSignedInAgain {
  /** What the sign-in answered. 0 means no response, or no time to ask. */
  status: number;
  /** The page of `session`, requested with the cookies of this sign-in, when it set any. */
  page?: number;
  /** Input probe only: the first declared route, posted with those cookies (as `control`). */
  post?: { status: number; toSignIn: boolean };
}

export interface ProbeResult {
  reachable: boolean;
  signIn: ProbeSignIn | null;
  /**
   * Present only when the sign-in answered 2xx/3xx, set at least one cookie with a value, and did
   * not redirect to another origin or back to the sign-in page.
   */
  session?: ProbeSession;
  /** Present when `session` is, unless the probe is older than this control. */
  wrongPassword?: ProbeWrongPassword;
  signedInAgain?: ProbeSignedInAgain;
  error: string | null;
  outOfTime?: OutOfTime;
}

/**
 * Set when `endsAt` left the probe less time than it may normally take, and something was not
 * asked, or not waited for as long as usual, because of it. What is missing is then unknown and
 * says nothing about the app.
 */
export type OutOfTime = true;

export interface SignInProbeOptions {
  baseUrl: string;
  username: string;
  password: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** When the probe has to be done (milliseconds since the epoch). Default: after probeTimeMs. */
  endsAt?: number;
  /** Stops waiting for the app (for example when its process has exited). */
  signal?: AbortSignal;
}

export interface InputSignIn {
  path: string;
  usernameField: string;
  passwordField: string;
}

/**
 * What the app answers when it took an entry, as the repository declares it. A redirect (300 to 399)
 * is told by `location`, the path and query it leads to, in which "*" stands for an id (see isId).
 * A page is told by `text`, which 200 always needs, and which shows nothing when the lab sends it
 * itself (see sendsText).
 */
export interface InputAccepted {
  status: number;
  location?: string;
  text?: string;
}

export interface InputSubmission {
  path: string;
  fields: Record<string, string>;
  /** Sent along as they are, also with the control posts. */
  fixed?: Record<string, string>;
  /** Absent when the repository declares none: then no answer shows that an entry was taken. */
  accepted?: InputAccepted;
}

/** What the app answered to one submission. Status 0 means no response. */
export interface InputAnswer {
  status: number;
  /** Answered with a redirect to the declared sign-in path. */
  toSignIn?: boolean;
  /** Whether it is the declared answer; absent when none is declared. */
  accepted?: boolean;
  /**
   * Path and query of a redirect within the app, when it is short, of plain characters and without a
   * value of the session: with "*" for an id and HIDDEN for a part that could be private (see shownTargets).
   */
  location?: string;
  /** Set when it is the declared address but for a word where a "*" stands for an id. */
  wordForStar?: true;
}

export interface InputProbeResult {
  reachable: boolean;
  /**
   * Null when the app declares no sign-in or the sign-in request got no response. `cookieCount`:
   * cookies kept with a value. `cookieNames`: the names of up to 8 of them, never a value.
   */
  signIn: { status: number; cookieCount: number; cookieNames?: string[] } | null;
  /** When the sign-in request was sent (milliseconds since the epoch), when one was. */
  signInSentAt?: number;
  /**
   * After a sign-in that answered 2xx/3xx and set a cookie: the page it led to, with and without the
   * cookies. Absent when it redirected to another origin or back to the sign-in page.
   */
  session?: ProbeSession;
  /**
   * After the same sign-in: the first declared route posted once without the cookies, with a
   * fixed value and no marker. `toSignIn`: answered with a redirect to the declared sign-in path.
   */
  control?: { status: number; toSignIn: boolean };
  /** After the submissions: the same post with the cookies. */
  controlSignedIn?: { status: number; toSignIn: boolean };
  /** After that: the controls for the sign-in itself. */
  wrongPassword?: ProbeWrongPassword;
  signedInAgain?: ProbeSignedInAgain;
  /** One entry per submission made, in order. Empty when the sign-in failed or set no cookie. */
  submissions: InputAnswer[];
  error: string | null;
  outOfTime?: OutOfTime;
  /** Set when the plan itself was refused (see inputPlanProblem): nothing was sent to the app. */
  invalidPlan?: true;
}

export interface InputProbeOptions {
  baseUrl: string;
  username: string;
  password: string;
  signIn: InputSignIn | null;
  submissions: InputSubmission[];
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** As in SignInProbeOptions. */
  endsAt?: number;
  signal?: AbortSignal;
  /** Called just before the sign-in request is sent. */
  onSignIn?: () => void;
}

/** What the input probe is asked to do. */
export interface InputProbePlan {
  signIn: InputSignIn | null;
  submissions: readonly InputSubmission[];
}

/** The most requests a probe makes once the app answers. `inputs`: null for the sign-in probe. */
export function probeRequests(inputs: InputProbePlan | null): number;

/** The longest a probe takes, all of its controls included. Take the limit around a probe from here. */
export function probeTimeMs(options: { startupTimeoutMs: number; requestTimeoutMs: number; inputs: InputProbePlan | null }): number;

/** `ownMs` while `laterMs` still fits after it in `leftMs`, otherwise at most half of `leftMs`. */
export function stepTimeMs(ownMs: number, leftMs: number, laterMs: number): number;

export function inputPlanProblem(plan: unknown): string | null;

/** What each "*" of `pattern` stands for in `target`, a path and query. Null when it is another address. */
export function matchLocation(pattern: string, target: string): string[] | null;

/** Whether `text` is an id and not a word, next to what the answers to the other entries of the same input have in its place. */
export function isId(text: string, others: readonly string[]): boolean;

/** For each address the entries of one input led to (null: none), whether it is `pattern` with an id for every "*". */
export function matchLocations(pattern: string, targets: ReadonlyArray<string | null>): boolean[];

/** Stands in a reported address for a part that could be private. */
export const HIDDEN: '[hidden]';

/** The addresses that the entries of one input led to, as they may leave the container. `known`: words that the lab was given by the repository. */
export function shownTargets(targets: readonly string[], known: ReadonlySet<string>): string[];

/** Whether an entry or a fixed value of `submissions` has `text` in it, which is written as in HTML. */
export function sendsText(submissions: readonly InputSubmission[], text: string): boolean;

export function runInputProbe(options: InputProbeOptions): Promise<InputProbeResult>;

/** Another password of the same length and kinds of characters, certainly not `password` even to an app that ignores case. */
export function wrongPasswordFor(password: string): string;

export function describeSetCookie(header: string): ProbeCookie;

export function summarizeSetCookies(headers: Iterable<string>): Pick<ProbeSignIn, 'cookieCount' | 'withoutHttpOnly' | 'cookies'>;

export function runSignInProbe(options: SignInProbeOptions): Promise<ProbeResult>;
