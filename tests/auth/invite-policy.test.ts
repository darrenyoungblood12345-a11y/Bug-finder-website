import { describe, expect, it } from 'vitest';
import { createAuthService } from '../../src/auth/index.ts';
import { ConfigError, loadAppConfig } from '../../src/config.ts';
import { NotInvitedError } from '../../src/core/errors.ts';
import { API, WEB, fakeFetch, json, memoryStore, testConfig } from '../github/helpers.ts';
import type { Handler } from '../github/helpers.ts';

const LIVE = {
  APP_MODE: 'live',
  PUBLIC_BASE_URL: 'https://bugs.example.com',
  SESSION_SECRET: 'example-session-secret-not-real-0123456789abcdef',
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  GITHUB_APP_SLUG: 'example-app',
  GITHUB_CLIENT_ID: 'example-client-id',
  GITHUB_CLIENT_SECRET: 'example-client-secret-not-real',
  LAB_URL: 'http://lab.example.com',
  LAB_SHARED_SECRET: 'example-shared-secret-not-real-0000000000',
};

const githubOk: Handler = (req) => {
  if (req.url.href === `${WEB}/login/oauth/access_token`) return json({ access_token: 'ghu_FAKEaccessTOKENforTESTSonly0002', token_type: 'bearer' });
  if (req.url.href === `${API}/user`) return json({ id: 4242, login: 'example-dev', name: null });
  return new Response('not found', { status: 404 });
};

function liveAuth(github: { allowedLogins: string[]; anyAccount?: boolean }, store = memoryStore()) {
  const base = testConfig({ mode: 'live', allowedLogins: github.allowedLogins });
  const config = { ...base, github: { ...base.github, anyAccount: github.anyAccount } };
  return { ...store, auth: createAuthService({ config, store: store.store, clock: store.clock, fetch: fakeFetch(githubOk).fetch }) };
}

async function signIn(auth: ReturnType<typeof liveAuth>['auth']) {
  const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
  const state = new URL(redirectUrl).searchParams.get('state') ?? '';
  return auth.completeGitHubLogin({ code: 'c', state, stateCookieValue: stateCookie.value });
}

describe('who may sign in to a live site', () => {
  it('needs an invite list, or "*" to let any account in on purpose', () => {
    expect(() => loadAppConfig({ ...LIVE, APPROVED_REPOS: 'example-org/demo' })).toThrow(ConfigError);
    expect(() => loadAppConfig({ ...LIVE, APPROVED_REPOS: 'example-org/demo', ALLOWED_GITHUB_LOGINS: ' , ' })).toThrow(/ALLOWED_GITHUB_LOGINS is required in live mode/);
    expect(loadAppConfig({ ...LIVE, ALLOWED_GITHUB_LOGINS: ' * ' }).github).toMatchObject({ allowedLogins: [], anyAccount: true });
    expect(loadAppConfig({ ...LIVE, ALLOWED_GITHUB_LOGINS: 'example-dev' }).github).toMatchObject({ allowedLogins: ['example-dev'], anyAccount: false });
    for (const mixed of ['*,example-dev', 'example-dev, *']) {
      expect(() => loadAppConfig({ ...LIVE, ALLOWED_GITHUB_LOGINS: mixed }), mixed).toThrow(/"\*" on its own/);
    }
  });

  it('keeps the live deployment shape starting: a list together with APPROVED_REPOS=*', () => {
    expect(loadAppConfig({ ...LIVE, APPROVED_REPOS: '*', ALLOWED_GITHUB_LOGINS: 'example-dev,second-tester' }).github).toMatchObject({ approveAnyRepo: true, anyAccount: false });
  });

  it('lets nobody in with an empty list, at sign-in and with a session already held', async () => {
    const store = memoryStore();
    const listed = liveAuth({ allowedLogins: ['example-dev'] }, store);
    const user = await signIn(listed.auth);
    const { cookieValue } = listed.auth.createSession(user.id);
    expect(listed.auth.authenticate(cookieValue)?.user.id).toBe(user.id);

    // The operator takes the last tester off the list.
    const emptied = liveAuth({ allowedLogins: [] }, store);
    expect(emptied.auth.authenticate(cookieValue)).toBeNull();
    await expect(signIn(emptied.auth)).rejects.toThrow(NotInvitedError);
  });

  it('lets any account in only when "*" was chosen, and a list always wins over it', async () => {
    const open = liveAuth({ allowedLogins: [], anyAccount: true });
    const user = await signIn(open.auth);
    expect(open.auth.authenticate(open.auth.createSession(user.id).cookieValue)).not.toBeNull();

    const restricted = liveAuth({ allowedLogins: ['someone-else'], anyAccount: true });
    await expect(signIn(restricted.auth)).rejects.toThrow(NotInvitedError);
  });
});
