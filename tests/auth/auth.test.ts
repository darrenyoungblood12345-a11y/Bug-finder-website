import { createHash, createHmac } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { fixedClock } from '../../src/core/clock.ts';
import { openStore } from '../../src/db/index.ts';
import { createAuthService } from '../../src/auth/index.ts';
import { GitHubAuthRequiredError, NotInvitedError, ValidationError } from '../../src/core/errors.ts';
import { createTokenVault } from '../../src/github/token-vault.ts';
import { API, WEB, fakeFetch, json, memoryStore, tempDir, testConfig } from '../github/helpers.ts';
import type { Handler } from '../github/helpers.ts';

const FAKE_ACCESS = 'ghu_FAKEaccessTOKENforTESTSonly0001';
const FAKE_REFRESH = 'ghr_FAKErefreshTOKENforTESTSonly0001';

function fixtureAuth() {
  const { store, clock } = memoryStore();
  const auth = createAuthService({ config: testConfig({ mode: 'fixture', publicBaseUrl: 'http://localhost:3000' }), store, clock });
  return { store, clock, auth };
}

/** Every row of every table in a database file, as one string. */
function dumpDb(file: string): string {
  const db = new Database(file, { readonly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    return JSON.stringify(tables.map((t) => db.prepare(`SELECT * FROM "${t.name}"`).all()));
  } finally {
    db.close();
  }
}

function fileStore() {
  const file = path.join(tempDir('bf-auth'), 'test.db');
  const clock = fixedClock();
  return { file, clock, store: openStore({ path: file, clock }) };
}

describe('sessions', () => {
  it('creates, authenticates and destroys a session; only the hash is stored', () => {
    const { store, clock, file } = fileStore();
    const auth = createAuthService({ config: testConfig({ mode: 'fixture', publicBaseUrl: 'http://localhost:3000' }), store, clock });
    const user = auth.loginFixtureUser('fixture-alex');
    const { cookieValue, session } = auth.createSession(user.id);
    expect(cookieValue).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session.tokenHash).toBe(createHash('sha256').update(cookieValue).digest('hex'));
    expect(session.tokenHash).not.toContain(cookieValue);
    expect(session.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(store.getSession(cookieValue, '2000-01-01T00:00:00.000Z')).toBeNull();
    const raw = dumpDb(file);
    expect(raw).toContain(session.tokenHash);
    expect(raw).not.toContain(cookieValue);

    const authed = auth.authenticate(cookieValue);
    expect(authed?.user.id).toBe(user.id);
    expect(authed?.session.tokenHash).toBe(session.tokenHash);

    auth.destroySession(cookieValue);
    expect(auth.authenticate(cookieValue)).toBeNull();
    store.close();
  });

  it('refuses missing, malformed and unknown cookies', () => {
    const { auth } = fixtureAuth();
    expect(auth.authenticate(undefined)).toBeNull();
    expect(auth.authenticate('')).toBeNull();
    expect(auth.authenticate('not a token')).toBeNull();
    expect(auth.authenticate('A'.repeat(43))).toBeNull();
    expect(() => auth.destroySession('garbage')).not.toThrow();
  });

  it('expires sessions after the TTL and purges them', () => {
    const { store, clock, auth } = fixtureAuth();
    const user = auth.loginFixtureUser('fixture-alex');
    const { cookieValue, session } = auth.createSession(user.id);
    expect(session.expiresAt).toBe(new Date(clock.now().getTime() + 3600_000).toISOString());
    clock.advance(3599_000);
    expect(auth.authenticate(cookieValue)).not.toBeNull();
    clock.advance(2000);
    expect(auth.authenticate(cookieValue)).toBeNull();
    auth.createSession(user.id);
    expect(store.deleteExpiredSessions(clock.now().toISOString())).toBe(0);
  });

  it('returns null when the user row is gone', () => {
    const { store, auth } = fixtureAuth();
    const user = auth.loginFixtureUser('fixture-alex');
    const { cookieValue } = auth.createSession(user.id);
    const original = store.getUser.bind(store);
    store.getUser = (id: string) => (id === user.id ? null : original(id));
    expect(auth.authenticate(cookieValue)).toBeNull();
  });

  it('verifies CSRF tokens', () => {
    const { auth } = fixtureAuth();
    const user = auth.loginFixtureUser('fixture-alex');
    const { session } = auth.createSession(user.id);
    expect(auth.verifyCsrf(session, session.csrfToken)).toBe(true);
    expect(auth.verifyCsrf(session, session.csrfToken.slice(0, -1) + (session.csrfToken.endsWith('A') ? 'B' : 'A'))).toBe(false);
    expect(auth.verifyCsrf(session, session.csrfToken.slice(1))).toBe(false);
    expect(auth.verifyCsrf(session, undefined)).toBe(false);
    expect(auth.verifyCsrf(session, 123)).toBe(false);
    expect(auth.verifyCsrf(session, [session.csrfToken])).toBe(false);
  });
});

describe('cookies', () => {
  it('uses a plain name and no Secure flag over http', () => {
    const { auth } = fixtureAuth();
    expect(auth.cookieName).toBe('bf_session');
    expect(auth.cookieOptions()).toEqual({ httpOnly: true, sameSite: 'lax', secure: false, path: '/', maxAge: 3600 });
  });

  it('uses the __Host- prefix and Secure over https', () => {
    const { store, clock } = memoryStore();
    const auth = createAuthService({ config: testConfig({ mode: 'live' }), store, clock });
    expect(auth.cookieName).toBe('__Host-bf_session');
    expect(auth.cookieOptions().secure).toBe(true);
    expect(auth.beginGitHubLogin().stateCookie.name).toBe('__Host-bf_oauth_state');
  });

  it('state cookie is unprefixed over http', () => {
    const { store, clock } = memoryStore();
    const auth = createAuthService({ config: testConfig({ mode: 'live', publicBaseUrl: 'http://localhost:3000' }), store, clock });
    expect(auth.beginGitHubLogin().stateCookie.name).toBe('bf_oauth_state');
  });
});

describe('fixture sign-in', () => {
  it('lists and signs in fixture users in fixture mode', () => {
    const { auth } = fixtureAuth();
    expect(auth.listFixtureUsers().map((u) => u.login)).toEqual(['fixture-alex', 'fixture-blake']);
    const a = auth.loginFixtureUser('fixture-alex');
    expect(a.isFixture).toBe(true);
    expect(auth.loginFixtureUser('fixture-alex').id).toBe(a.id);
    expect(() => auth.loginFixtureUser('someone-else')).toThrow(ValidationError);
  });

  it('is unavailable in live mode, and GitHub sign-in is unavailable in fixture mode', async () => {
    const { store, clock } = memoryStore();
    const live = createAuthService({ config: testConfig({ mode: 'live' }), store, clock });
    expect(live.listFixtureUsers()).toEqual([]);
    expect(() => live.loginFixtureUser('fixture-alex')).toThrow(ValidationError);
    const { auth } = fixtureAuth();
    expect(() => auth.beginGitHubLogin()).toThrow(ValidationError);
    await expect(auth.completeGitHubLogin({ code: 'x', state: 'y', stateCookieValue: 'z' })).rejects.toThrow(ValidationError);
  });
});

describe('GitHub sign-in', () => {
  const githubOk: Handler = (req) => {
    if (req.url.href === `${WEB}/login/oauth/access_token`) {
      return json({ access_token: FAKE_ACCESS, expires_in: 28800, refresh_token: FAKE_REFRESH, refresh_token_expires_in: 15897600, token_type: 'bearer' });
    }
    if (req.url.href === `${API}/user`) return json({ id: 4242, login: 'example-dev', name: null, extra: 'ignored' });
    return new Response('not found', { status: 404 });
  };

  function live(handler: Handler = githubOk) {
    const { store, clock, file } = fileStore();
    const config = testConfig({ mode: 'live' });
    const gh = fakeFetch(handler);
    const auth = createAuthService({ config, store, clock, fetch: gh.fetch });
    return { store, clock, config, gh, auth, file };
  }

  function stateOf(redirectUrl: string): string {
    return new URL(redirectUrl).searchParams.get('state') ?? '';
  }

  it('redirects to the authorize URL with a signed state cookie', () => {
    const { auth } = live();
    const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
    const url = new URL(redirectUrl);
    expect(`${url.origin}${url.pathname}`).toBe(`${WEB}/login/oauth/authorize`);
    expect(url.searchParams.get('client_id')).toBe('Iv1.fakeclientid');
    expect(url.searchParams.get('redirect_uri')).toBe('https://bugs.example.com/auth/github/callback');
    expect(stateCookie.maxAge).toBe(600);
    expect(stateCookie.value.split('.')[0]).toBe(stateOf(redirectUrl));
  });

  it('completes the round trip and stores the token encrypted', async () => {
    const { auth, gh, store, config, clock, file } = live();
    const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
    const user = await auth.completeGitHubLogin({ code: 'fake-code', state: stateOf(redirectUrl), stateCookieValue: stateCookie.value });
    expect(user.login).toBe('example-dev');
    expect(user.displayName).toBe('example-dev');
    expect(user.githubUserId).toBe(4242);

    const exchange = gh.calls[0]!;
    expect(exchange.method).toBe('POST');
    expect(exchange.headers.get('accept')).toBe('application/json');
    expect(JSON.parse(exchange.body ?? '{}')).toEqual({
      client_id: 'Iv1.fakeclientid',
      client_secret: 'fake-client-secret-value',
      code: 'fake-code',
      redirect_uri: 'https://bugs.example.com/auth/github/callback',
    });
    const userCall = gh.calls[1]!;
    expect(userCall.headers.get('authorization')).toBe(`Bearer ${FAKE_ACCESS}`);
    expect(userCall.headers.get('x-github-api-version')).toBe('2022-11-28');
    expect(userCall.headers.get('user-agent')).toBe('bug-finder-website');

    const row = store.getGitHubToken(user.id);
    expect(row).not.toBeNull();
    const raw = dumpDb(file);
    expect(raw).toContain(row!.accessTokenEnc);
    expect(raw).not.toContain(FAKE_ACCESS);
    expect(raw).not.toContain(FAKE_REFRESH);
    expect(row!.accessTokenEnc).toMatch(/^v1\./);
    expect(row!.accessExpiresAt).toBe(new Date(clock.now().getTime() + 28800_000).toISOString());
    const tokens = createTokenVault({ config, store, clock }).load(user.id);
    expect(tokens?.accessToken).toBe(FAKE_ACCESS);
    expect(tokens?.refreshToken).toBe(FAKE_REFRESH);
  });

  describe('invite list', () => {
    function withList(allowedLogins: string[]) {
      const { store, clock, file } = fileStore();
      const config = testConfig({ mode: 'live', allowedLogins });
      const gh = fakeFetch(githubOk);
      const auth = createAuthService({ config, store, clock, fetch: gh.fetch });
      return { store, clock, config, gh, auth, file };
    }

    it('lets an invited account in, whatever the case GitHub reports', async () => {
      const upper: Handler = (req) => (req.url.href === `${API}/user` ? json({ id: 4242, login: 'Example-Dev', name: null }) : githubOk(req));
      const { store, clock } = fileStore();
      const auth = createAuthService({ config: testConfig({ mode: 'live', allowedLogins: ['example-dev'] }), store, clock, fetch: fakeFetch(upper).fetch });
      const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
      const user = await auth.completeGitHubLogin({ code: 'c', state: stateOf(redirectUrl), stateCookieValue: stateCookie.value });
      expect(user.login).toBe('Example-Dev');
      expect(auth.authenticate(auth.createSession(user.id).cookieValue)?.user.id).toBe(user.id);
    });

    it('turns away an account that is not on the list and keeps nothing about it', async () => {
      const { auth, file } = withList(['someone-else']);
      const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
      await expect(auth.completeGitHubLogin({ code: 'c', state: stateOf(redirectUrl), stateCookieValue: stateCookie.value })).rejects.toThrow(NotInvitedError);
      const raw = dumpDb(file);
      expect(raw).not.toContain('example-dev');
      expect(raw).not.toContain(FAKE_ACCESS);
    });

    it('ends the open sessions of an account that was taken off the list', async () => {
      const { store, clock } = fileStore();
      const open = createAuthService({ config: testConfig({ mode: 'live' }), store, clock, fetch: fakeFetch(githubOk).fetch });
      const { redirectUrl, stateCookie } = open.beginGitHubLogin();
      const user = await open.completeGitHubLogin({ code: 'c', state: stateOf(redirectUrl), stateCookieValue: stateCookie.value });
      const { cookieValue } = open.createSession(user.id);
      expect(open.authenticate(cookieValue)).not.toBeNull();

      const listed = createAuthService({ config: testConfig({ mode: 'live', allowedLogins: ['example-dev'] }), store, clock });
      expect(listed.authenticate(cookieValue)).not.toBeNull();
      const removed = createAuthService({ config: testConfig({ mode: 'live', allowedLogins: ['someone-else'] }), store, clock });
      expect(removed.authenticate(cookieValue)).toBeNull();
    });
  });

  it('refuses tampered, expired, mismatched and missing state', async () => {
    const { auth, gh, clock } = live();
    const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
    const state = stateOf(redirectUrl);
    const [s, issued, sig] = stateCookie.value.split('.') as [string, string, string];

    const attempts = [
      { code: 'c', state, stateCookieValue: undefined },
      { code: 'c', state, stateCookieValue: '' },
      { code: 'c', state, stateCookieValue: `${s}.${issued}.${sig.slice(0, -2)}AA` },
      { code: 'c', state, stateCookieValue: `${s}.${Number(issued) + 1}.${sig}` },
      { code: 'c', state: `${state.slice(0, -1)}${state.endsWith('A') ? 'B' : 'A'}`, stateCookieValue: stateCookie.value },
      { code: '', state, stateCookieValue: stateCookie.value },
      { code: 'c', state: undefined, stateCookieValue: stateCookie.value },
      { code: 'x'.repeat(513), state, stateCookieValue: stateCookie.value },
      { code: ['c'], state, stateCookieValue: stateCookie.value },
    ];
    for (const attempt of attempts) {
      await expect(auth.completeGitHubLogin(attempt)).rejects.toThrow(ValidationError);
    }
    clock.advance(601_000);
    await expect(auth.completeGitHubLogin({ code: 'c', state, stateCookieValue: stateCookie.value })).rejects.toThrow(ValidationError);
    expect(gh.calls).toHaveLength(0);
  });

  it('refuses a non-canonical issuedAtMs even with a valid signature', async () => {
    const { auth, gh, config } = live();
    const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
    const state = stateOf(redirectUrl);
    const [s, issued] = stateCookie.value.split('.') as [string, string, string];
    const resign = (issuedText: string) => createHmac('sha256', config.sessionSecret).update(`${s}.${Number(issuedText)}`).digest('base64url');
    for (const variant of [`0${issued}`, `00${issued}`, `+${issued}`, `${issued}.0`, ` ${issued}`]) {
      const value = `${s}.${variant}.${resign(variant)}`;
      await expect(auth.completeGitHubLogin({ code: 'c', state, stateCookieValue: value })).rejects.toThrow(ValidationError);
    }
    expect(gh.calls).toHaveLength(0);
    // The canonical spelling is still accepted.
    await expect(auth.completeGitHubLogin({ code: 'c', state, stateCookieValue: `${s}.${issued}.${resign(issued)}` })).resolves.toBeTruthy();
  });

  it('a rate limit, 404 or other unexpected status from the token endpoint is unavailable, not a refusal', async () => {
    for (const status of [403, 404, 429, 503]) {
      const { auth } = live((req) => (req.url.pathname === '/login/oauth/access_token' ? json({ message: 'nope' }, status) : json({}, 404)));
      const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
      const err = await auth.completeGitHubLogin({ code: 'c', state: stateOf(redirectUrl), stateCookieValue: stateCookie.value }).catch((e: unknown) => e);
      expect(err, `status ${status}`).not.toBeInstanceOf(GitHubAuthRequiredError);
      expect((err as { code?: string }).code).toBe('github_unavailable');
    }
    for (const status of [400, 401]) {
      const { auth } = live((req) => (req.url.pathname === '/login/oauth/access_token' ? json({ error: 'bad' }, status) : json({}, 404)));
      const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
      await expect(auth.completeGitHubLogin({ code: 'c', state: stateOf(redirectUrl), stateCookieValue: stateCookie.value })).rejects.toThrow(GitHubAuthRequiredError);
    }
  });

  it('accepts state up to 10 minutes old', async () => {
    const { auth, clock } = live();
    const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
    clock.advance(599_000);
    await expect(auth.completeGitHubLogin({ code: 'c', state: stateOf(redirectUrl), stateCookieValue: stateCookie.value })).resolves.toBeTruthy();
  });

  it('turns an error from GitHub into GitHubAuthRequiredError without leaking secrets', async () => {
    const { auth, store } = live((req) =>
      req.url.pathname === '/login/oauth/access_token' ? json({ error: 'bad_verification_code', error_description: 'The code is wrong' }) : json({}, 500),
    );
    const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
    const err = await auth.completeGitHubLogin({ code: 'secret-code-value', state: stateOf(redirectUrl), stateCookieValue: stateCookie.value }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubAuthRequiredError);
    const message = String((err as Error).message);
    expect(message).not.toContain('secret-code-value');
    expect(message).not.toContain('fake-client-secret-value');
    expect(message).not.toContain(stateOf(redirectUrl));
    expect(store.getGitHubToken('anything')).toBeNull();
  });

  it('missing access token is refused', async () => {
    const { auth } = live((req) => (req.url.pathname === '/login/oauth/access_token' ? json({ token_type: 'bearer' }) : json({}, 404)));
    const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
    await expect(auth.completeGitHubLogin({ code: 'c', state: stateOf(redirectUrl), stateCookieValue: stateCookie.value })).rejects.toThrow(GitHubAuthRequiredError);
  });

  it('a GitHub outage is reported as unavailable, not as a sign-in refusal', async () => {
    const { auth } = live(() => {
      throw new TypeError('network down');
    });
    const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
    const err = await auth.completeGitHubLogin({ code: 'c', state: stateOf(redirectUrl), stateCookieValue: stateCookie.value }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(GitHubAuthRequiredError);
    expect((err as { code?: string }).code).toBe('github_unavailable');
  });
});
