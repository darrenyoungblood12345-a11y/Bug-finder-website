import { describe, expect, it } from 'vitest';
import { loadAppConfig, loadWorkerConfig } from '../../src/config.ts';

const LIVE = {
  APP_MODE: 'live',
  PUBLIC_BASE_URL: 'https://bugs.example.com',
  SESSION_SECRET: 'example-session-secret-not-real-0123456789abcdef',
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  GITHUB_APP_SLUG: 'example-app',
  GITHUB_CLIENT_ID: 'example-client-id',
  GITHUB_CLIENT_SECRET: 'example-client-secret-not-real',
  LAB_URL: 'http://lab.example.com',
  ALLOWED_GITHUB_LOGINS: 'example-dev',
};

function outcome(load: () => unknown): string {
  try {
    load();
    return 'accepted';
  } catch (err) {
    return (err as Error).message;
  }
}

describe('LAB_SHARED_SECRET', () => {
  it('is accepted or refused the same way, with the same message, by the live website and the worker', () => {
    for (const secret of [undefined, '', '   ', 'short-secret', 'x'.repeat(31), 'x'.repeat(32), 'example-shared-secret-not-real-0000000000']) {
      const website = outcome(() => loadAppConfig({ ...LIVE, LAB_SHARED_SECRET: secret }));
      const worker = outcome(() => loadWorkerConfig({ LAB_SHARED_SECRET: secret }));
      expect(website === 'accepted', String(secret)).toBe(worker === 'accepted');
      if (website !== 'accepted') expect(website.replace('in live mode', 'for the lab worker'), String(secret)).toBe(worker);
    }
    expect(outcome(() => loadAppConfig({ ...LIVE, LAB_SHARED_SECRET: 'short-secret' }))).toBe('LAB_SHARED_SECRET must be at least 32 characters');
  });

  it('is not needed in fixture mode', () => {
    expect(loadAppConfig({}).lab.sharedSecret).toBeNull();
    expect(loadAppConfig({ LAB_SHARED_SECRET: 'short' }).lab.sharedSecret).toBeNull();
  });
});
