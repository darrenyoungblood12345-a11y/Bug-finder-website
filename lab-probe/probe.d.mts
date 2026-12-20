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

export interface ProbeResult {
  reachable: boolean;
  signIn: ProbeSignIn | null;
  error: string | null;
}

export interface SignInProbeOptions {
  baseUrl: string;
  username: string;
  password: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Stops waiting for the app (for example when its process has exited). */
  signal?: AbortSignal;
}

export interface InputSignIn {
  path: string;
  usernameField: string;
  passwordField: string;
}

export interface InputSubmission {
  path: string;
  fields: Record<string, string>;
}

export interface InputProbeResult {
  reachable: boolean;
  /** Null when the app declares no sign-in or the sign-in request got no response. */
  signIn: { status: number; cookieCount: number } | null;
  /** One entry per submission made, in order. Status 0 means no response. Empty when sign-in failed. */
  submissions: Array<{ status: number }>;
  error: string | null;
}

export interface InputProbeOptions {
  baseUrl: string;
  username: string;
  password: string;
  signIn: InputSignIn | null;
  submissions: InputSubmission[];
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  signal?: AbortSignal;
}

export function inputPlanProblem(plan: unknown): string | null;

export function runInputProbe(options: InputProbeOptions): Promise<InputProbeResult>;

export function describeSetCookie(header: string): ProbeCookie;

export function summarizeSetCookies(headers: Iterable<string>): Pick<ProbeSignIn, 'cookieCount' | 'withoutHttpOnly' | 'cookies'>;

export function runSignInProbe(options: SignInProbeOptions): Promise<ProbeResult>;
