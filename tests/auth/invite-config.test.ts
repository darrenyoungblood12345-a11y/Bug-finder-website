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

describe('invite list setting', () => {
  it('is required in live mode: an empty list does not let every GitHub account sign in', () => {
    for (const empty of [undefined, '', ' , ']) {
      expect(() => loadAppConfig({ ...LIVE, ALLOWED_GITHUB_LOGINS: empty }), String(empty)).toThrow(/ALLOWED_GITHUB_LOGINS is required in live mode/);
    }
    expect(loadAppConfig({ APP_MODE: 'fixture' }).github).toMatchObject({ allowedLogins: [], anyAccount: false });
  });

  it('reads a comma-separated list and lower-cases it', () => {
    expect(loadAppConfig({ ...LIVE, ALLOWED_GITHUB_LOGINS: 'Example-Dev, second-tester ,x' }).github.allowedLogins).toEqual(['example-dev', 'second-tester', 'x']);
  });

  it('refuses entries that are not GitHub user names', () => {
    for (const bad of ['example dev', 'owner/name', '-leading', 'a'.repeat(40), 'name@example.com', 'https://github.com/someone']) {
      expect(() => loadAppConfig({ ...LIVE, ALLOWED_GITHUB_LOGINS: `good-name,${bad}` }), bad).toThrow(ConfigError);
    }
  });
});
