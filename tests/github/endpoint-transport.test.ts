import { describe, expect, it } from 'vitest';
import { createAuthService } from '../../src/auth/index.ts';
import { ConfigError, isSecureEndpoint, loadAppConfig } from '../../src/config.ts';
import { requestUserToken } from '../../src/github/client.ts';
import { fakeFetch, json, memoryStore, testConfig } from './helpers.ts';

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
  ALLOWED_GITHUB_LOGINS: 'example-dev',
};

describe('GitHub endpoint settings', () => {
  it('refuse plain http to another machine for the API and the OAuth endpoints', () => {
    for (const key of ['GITHUB_API_BASE_URL', 'GITHUB_WEB_BASE_URL']) {
      for (const address of ['http://github.example.com', 'http://192.0.2.10:8080/api/v3', 'http://127.example.com', 'http://localhost.example.com']) {
        expect(() => loadAppConfig({ ...LIVE, [key]: address }), `${key}=${address}`).toThrow(new RegExp(`${key} must start with https://`));
      }
    }
  });

  it('accept https anywhere, and plain http to a loopback address for local stubs', () => {
    const github = loadAppConfig({ ...LIVE, GITHUB_API_BASE_URL: 'https://github.example.com/api/v3/', GITHUB_WEB_BASE_URL: 'http://127.0.0.1:4010' }).github;
    expect(github.apiBaseUrl).toBe('https://github.example.com/api/v3');
    expect(github.webBaseUrl).toBe('http://127.0.0.1:4010');
    for (const address of ['http://localhost:4010', 'http://[::1]:4010', 'http://127.1.2.3']) {
      expect(loadAppConfig({ ...LIVE, GITHUB_API_BASE_URL: address }).github.apiBaseUrl, address).toBe(address);
    }
    expect(loadAppConfig({ ...LIVE }).github).toMatchObject({ apiBaseUrl: 'https://api.github.com', webBaseUrl: 'https://github.com' });
  });

  it('refuse credentials, a query or a fragment in the address', () => {
    for (const address of ['https://user:pass@github.example.com', 'https://github.example.com/?a=b', 'https://github.example.com/#x']) {
      expect(() => loadAppConfig({ ...LIVE, GITHUB_WEB_BASE_URL: address }), address).toThrow(ConfigError);
    }
  });

  it('isSecureEndpoint is false for anything but https or loopback http', () => {
    expect(isSecureEndpoint('https://github.example.com')).toBe(true);
    expect(isSecureEndpoint('http://127.0.0.1:9')).toBe(true);
    expect(isSecureEndpoint('http://github.example.com')).toBe(false);
    expect(isSecureEndpoint('ftp://127.0.0.1')).toBe(false);
    expect(isSecureEndpoint('not a url')).toBe(false);
  });
});

describe('GitHub calls with a configuration built some other way', () => {
  function plainHttpConfig() {
    const base = testConfig({ mode: 'live' });
    return { ...base, github: { ...base.github, webBaseUrl: 'http://github.example.com', apiBaseUrl: 'http://api.example.com' } };
  }

  it('never send the client secret or a refresh token over plain http', async () => {
    const gh = fakeFetch(() => json({ access_token: 'x' }));
    const deps = { config: plainHttpConfig(), fetch: gh.fetch, now: () => new Date() };
    await expect(requestUserToken(deps, { refreshToken: 'ghr_FAKErefreshTOKENforTESTSonly0003' })).rejects.toMatchObject({ code: 'github_unavailable' });
    await expect(requestUserToken(deps, { code: 'c', redirectUri: 'https://bugs.example.com/auth/github/callback' })).rejects.toMatchObject({ code: 'github_unavailable' });
    expect(gh.calls).toEqual([]);
  });
});

describe('sign-in against a loopback stub', () => {
  it('still works over plain http to 127.0.0.1', async () => {
    const base = testConfig({ mode: 'live' });
    const config = { ...base, github: { ...base.github, webBaseUrl: 'http://127.0.0.1:4010', apiBaseUrl: 'http://127.0.0.1:4011' } };
    const gh = fakeFetch((req) => (req.url.port === '4010' ? json({ access_token: 'ghu_FAKEaccessTOKENforTESTSonly0003' }) : json({ id: 7, login: 'example-dev', name: null })));
    const { store, clock } = memoryStore();
    const auth = createAuthService({ config, store, clock, fetch: gh.fetch });
    const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
    const user = await auth.completeGitHubLogin({ code: 'c', state: new URL(redirectUrl).searchParams.get('state') ?? '', stateCookieValue: stateCookie.value });
    expect(user.login).toBe('example-dev');
    expect(gh.calls.map((c) => c.url.origin)).toEqual(['http://127.0.0.1:4010', 'http://127.0.0.1:4011']);
  });
});
