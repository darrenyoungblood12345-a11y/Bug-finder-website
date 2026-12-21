import { describe, expect, it } from 'vitest';
import { ConfigError, loadAppConfig } from '../../src/config.ts';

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

describe('APPROVED_REPOS', () => {
  it('is a list of owner/name entries by default', () => {
    const github = loadAppConfig({ ...LIVE, APPROVED_REPOS: 'Example-Org/Demo, example-org/second' }).github;
    expect(github.approvedRepos).toEqual(['example-org/demo', 'example-org/second']);
    expect(github.approveAnyRepo).toBe(false);
    expect(loadAppConfig(LIVE).github.approveAnyRepo).toBe(false);
  });

  it('"*" approves every repository, but only together with an invite list', () => {
    const github = loadAppConfig({ ...LIVE, APPROVED_REPOS: ' * ', ALLOWED_GITHUB_LOGINS: 'example-dev' }).github;
    expect(github.approveAnyRepo).toBe(true);
    expect(github.approvedRepos).toEqual([]);
    expect(() => loadAppConfig({ ...LIVE, APPROVED_REPOS: '*', ALLOWED_GITHUB_LOGINS: '' })).toThrow(ConfigError);
    expect(() => loadAppConfig({ ...LIVE, APPROVED_REPOS: '*', ALLOWED_GITHUB_LOGINS: '*' })).toThrow(/not "\*"/);
    expect(() => loadAppConfig({ ...LIVE, APPROVED_REPOS: '*', ALLOWED_GITHUB_LOGINS: ' , ' })).toThrow(ConfigError);
  });

  it('refuses "*" mixed with entries, and patterns', () => {
    for (const bad of ['*,example-org/demo', 'example-org/demo,*', 'example-org/*', '*/*', '**']) {
      expect(() => loadAppConfig({ ...LIVE, APPROVED_REPOS: bad, ALLOWED_GITHUB_LOGINS: 'example-dev' }), bad).toThrow(ConfigError);
    }
  });
});
