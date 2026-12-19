export interface ProbeCookie {
  name: string;
  valueLength: number;
  attributes: string[];
  httpOnly: boolean;
  secure: boolean;
  sameSite: string | null;
}

export interface ProbeSignIn {
  status: number;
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

export function runSignInProbe(options: SignInProbeOptions): Promise<ProbeResult>;
