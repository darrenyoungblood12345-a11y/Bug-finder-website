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

export function describeSetCookie(header: string): ProbeCookie;

export function summarizeSetCookies(headers: Iterable<string>): Pick<ProbeSignIn, 'cookieCount' | 'withoutHttpOnly' | 'cookies'>;

export function runSignInProbe(options: SignInProbeOptions): Promise<ProbeResult>;
