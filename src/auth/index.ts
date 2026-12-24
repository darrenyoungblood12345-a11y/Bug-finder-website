import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { FIXTURE_USERS } from '../../fixtures/manifest.ts';
import { ConfigError, githubIssuer } from '../config.ts';
import type { AppConfig } from '../config.ts';
import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import { AccountNotConfirmedError, GitHubAuthRequiredError, NotInvitedError, ValidationError } from '../core/errors.ts';
import type { AuthService, AuthenticatedRequest, Store } from '../core/ports.ts';
import type { Session, User } from '../core/types.ts';
import { API_TIMEOUT_MS, apiHeaders, githubUnavailable, requestUserToken, requireSecureEndpoint } from '../github/client.ts';
import { createTokenVault } from '../github/token-vault.ts';

export { githubIssuer } from '../config.ts';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const STATE_MAX_AGE_SECONDS = 600;
const STATE_CLOCK_SKEW_MS = 60_000;
const MAX_PARAM_LENGTH = 512;
const PURGE_INTERVAL_MS = 60_000;

const githubUserSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1).max(100),
  name: z.string().max(1000).nullable().optional(),
});

function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function isHttps(url: string): boolean {
  return url.toLowerCase().startsWith('https:');
}

export function createAuthService(deps: { config: AppConfig; store: Store; clock?: Clock; fetch?: typeof fetch }): AuthService {
  const { config, store } = deps;
  const clock = deps.clock ?? systemClock;
  const doFetch = deps.fetch ?? globalThis.fetch;
  const secure = isHttps(config.publicBaseUrl);
  const live = config.mode === 'live';
  const cookieName = secure ? '__Host-bf_session' : 'bf_session';
  const stateCookieName = secure ? '__Host-bf_oauth_state' : 'bf_oauth_state';
  const redirectUri = `${config.publicBaseUrl}/auth/github/callback`;
  const inviteList = new Set(config.github.allowedLogins);
  const anyAccount = config.github.anyAccount === true && inviteList.size === 0;
  /**
   * Only listed accounts get in, unless the operator chose "*". An empty list lets nobody in:
   * taking the last tester off the list must lock them out, not open the site.
   */
  const invited = (login: string): boolean => anyAccount || inviteList.has(login.toLowerCase());
  const issuer = githubIssuer(config.github.apiBaseUrl);
  if (live) {
    // Users are matched by GitHub's numeric account id, which is only unique within one GitHub
    // instance. A database that met one instance must never take accounts from another.
    const bound = store.bindGitHubIssuer(issuer);
    if (bound !== issuer) {
      throw new ConfigError(
        `This database belongs to the GitHub instance at ${bound}, but GITHUB_API_BASE_URL is now ${issuer}. GitHub account ids are only unique within one instance, so existing users could be matched to other people. Set GITHUB_API_BASE_URL back, or give the new instance its own DATA_DIR. If ${bound} was a mistake at the first start and nobody has signed in since, run src/github/confirm-instance.ts (see the README).`,
      );
    }
  }
  const vault = createTokenVault({ config, store, clock });
  let lastPurgeMs = Number.NEGATIVE_INFINITY;

  function signState(state: string, issuedAtMs: number): string {
    return createHmac('sha256', config.sessionSecret).update(`${state}.${issuedAtMs}`).digest('base64url');
  }

  function purgeExpired(nowMs: number): void {
    if (nowMs - lastPurgeMs < PURGE_INTERVAL_MS) return;
    lastPurgeMs = nowMs;
    store.deleteExpiredSessions(new Date(nowMs).toISOString());
  }

  function verifyState(state: string, cookieValue: string | undefined): boolean {
    if (typeof cookieValue !== 'string' || cookieValue.length > 1024) return false;
    const parts = cookieValue.split('.');
    if (parts.length !== 3) return false;
    const [cookieState, issuedText, signature] = parts as [string, string, string];
    // Canonical digits only (no leading zeros), so a state cookie has exactly one valid spelling.
    if (!/^(?:0|[1-9]\d{0,15})$/.test(issuedText)) return false;
    const issuedAtMs = Number(issuedText);
    if (!safeEqual(signature, signState(cookieState, issuedAtMs))) return false;
    const ageMs = clock.now().getTime() - issuedAtMs;
    if (ageMs > STATE_MAX_AGE_SECONDS * 1000 || ageMs < -STATE_CLOCK_SKEW_MS) return false;
    return safeEqual(cookieState, state);
  }

  function saneParam(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_PARAM_LENGTH;
  }

  async function fetchGitHubUser(accessToken: string): Promise<z.infer<typeof githubUserSchema>> {
    requireSecureEndpoint(config.github.apiBaseUrl);
    let response: Response;
    try {
      response = await doFetch(`${config.github.apiBaseUrl}/user`, {
        headers: apiHeaders(accessToken),
        redirect: 'error',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch {
      throw githubUnavailable();
    }
    if (response.status === 401) throw new GitHubAuthRequiredError('GitHub did not accept the sign-in. Please sign in again.');
    if (!response.ok) throw githubUnavailable();
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw githubUnavailable('GitHub returned an unreadable response.');
    }
    const parsed = githubUserSchema.safeParse(json);
    if (!parsed.success) throw githubUnavailable('GitHub returned an unexpected response.');
    return parsed.data;
  }

  return {
    mode: config.mode,
    cookieName,

    cookieOptions() {
      return { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: config.sessionTtlSeconds };
    },

    createSession(userId) {
      const now = clock.now();
      purgeExpired(now.getTime());
      const cookieValue = randomToken();
      const session: Session = {
        tokenHash: sha256Hex(cookieValue),
        userId,
        csrfToken: randomToken(),
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + config.sessionTtlSeconds * 1000).toISOString(),
      };
      store.insertSession(session);
      return { cookieValue, session };
    },

    authenticate(cookieValue): AuthenticatedRequest | null {
      if (typeof cookieValue !== 'string' || !TOKEN_PATTERN.test(cookieValue)) return null;
      const session = store.getSession(sha256Hex(cookieValue), clock.now().toISOString());
      if (session === null) return null;
      const user = store.getUser(session.userId);
      if (user === null) return null;
      // An account taken off the invite list loses its open sessions too.
      if (live && !invited(user.login)) return null;
      return { user, session };
    },

    destroySession(cookieValue) {
      if (typeof cookieValue !== 'string' || !TOKEN_PATTERN.test(cookieValue)) return;
      store.deleteSession(sha256Hex(cookieValue));
    },

    verifyCsrf(session, token) {
      if (typeof token !== 'string' || typeof session.csrfToken !== 'string') return false;
      return safeEqual(token, session.csrfToken);
    },

    beginGitHubLogin() {
      if (!live || config.github.clientId === null) throw new ValidationError('GitHub sign-in is not available in this mode');
      const state = randomToken();
      const issuedAtMs = clock.now().getTime();
      const params = new URLSearchParams({ client_id: config.github.clientId, redirect_uri: redirectUri, state });
      return {
        redirectUrl: `${config.github.webBaseUrl}/login/oauth/authorize?${params.toString()}`,
        stateCookie: { name: stateCookieName, value: `${state}.${issuedAtMs}.${signState(state, issuedAtMs)}`, maxAge: STATE_MAX_AGE_SECONDS },
      };
    },

    async completeGitHubLogin(input): Promise<User> {
      if (!live) throw new ValidationError('GitHub sign-in is not available in this mode');
      const { code, state, stateCookieValue } = input;
      if (!saneParam(code) || !saneParam(state) || !verifyState(state, stateCookieValue)) {
        throw new ValidationError('The sign-in request was invalid or has expired. Please try again.');
      }
      const tokens = await requestUserToken({ config, fetch: doFetch, now: () => clock.now() }, { code, redirectUri });
      const githubUser = await fetchGitHubUser(tokens.accessToken);
      // Checked before anything about the account is stored: no user row, no token.
      if (!invited(githubUser.login)) throw new NotInvitedError();
      // The operator can correct the instance on record while this process still asks the wrong one,
      // whose account numbers would then be matched to people of the right one.
      if (store.bindGitHubIssuer(issuer) !== issuer) throw new AccountNotConfirmedError('This site is being moved to the right GitHub address and has to be restarted first. Please try again later.');
      const displayName = (githubUser.name?.trim() || githubUser.login).slice(0, 100);
      const user = store.upsertGitHubUser({ githubUserId: githubUser.id, login: githubUser.login, displayName });
      vault.save(user.id, tokens);
      return user;
    },

    listFixtureUsers() {
      if (live) return [];
      return FIXTURE_USERS.map((u) => ({ login: u.login, displayName: u.displayName }));
    },

    loginFixtureUser(login) {
      if (live) throw new ValidationError('Fixture sign-in is not available in live mode');
      const fixtureUser = FIXTURE_USERS.find((u) => u.login === login);
      if (!fixtureUser) throw new ValidationError('Unknown fixture user');
      return store.ensureFixtureUser({ login: fixtureUser.login, displayName: fixtureUser.displayName });
    },
  };
}
