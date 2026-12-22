import { describe, expect, it } from 'vitest';
import { ConfigError, loadAgentManagerConfig, loadAppConfig } from '../../src/config.ts';
import { KEY_SECRET, MANAGER_SECRET, SHARED_KEY } from './helpers.ts';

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
const HERMES = { HERMES_BASE_URL: 'http://hermes.example.com:8642', HERMES_API_KEY: SHARED_KEY, AGENT_MANAGER_URL: 'http://agents.example.com:3200', AGENT_MANAGER_SECRET: MANAGER_SECRET };

describe('agent settings of the website', () => {
  it('has no agents unless an agent host is named, and never in fixture mode', () => {
    expect(loadAppConfig(LIVE).hermes.baseUrl).toBeNull();
    expect(loadAppConfig({ ...HERMES }).hermes).toMatchObject({ baseUrl: null, apiKey: null, managerUrl: null, managerSecret: null });
  });

  it('refuses half a set-up instead of quietly using the bare model', () => {
    for (const key of ['HERMES_API_KEY', 'HERMES_AGENT_KEY_SECRET', 'AGENT_MANAGER_URL', 'AGENT_MANAGER_SECRET']) {
      const env = { ...LIVE, [key]: (HERMES as Record<string, string>)[key] ?? KEY_SECRET };
      expect(() => loadAppConfig(env), key).toThrow(new RegExp(`${key} is set but HERMES_BASE_URL is not`));
    }
    const { HERMES_BASE_URL: _unused, ...rest } = HERMES;
    expect(() => loadAppConfig({ ...LIVE, ...rest })).toThrow(/are set but HERMES_BASE_URL is not/);
  });

  it('reads the gateway and manager settings in live mode', () => {
    expect(loadAppConfig({ ...LIVE, ...HERMES }).hermes).toEqual({
      baseUrl: 'http://hermes.example.com:8642',
      apiKey: SHARED_KEY,
      agentKeySecret: null,
      managerUrl: 'http://agents.example.com:3200',
      managerSecret: MANAGER_SECRET,
      managerTimeoutMs: 150_000,
    });
    const perAgent = loadAppConfig({ ...LIVE, ...HERMES, HERMES_API_KEY: '', HERMES_AGENT_KEY_SECRET: KEY_SECRET, AGENT_MANAGER_TIMEOUT_MS: '2000' }).hermes;
    expect(perAgent).toMatchObject({ apiKey: null, agentKeySecret: KEY_SECRET, managerTimeoutMs: 2000 });
  });

  it('refuses to start with half a setup', () => {
    const bad: Array<Record<string, string>> = [
      { HERMES_API_KEY: '' },
      { AGENT_MANAGER_URL: '' },
      { AGENT_MANAGER_SECRET: '' },
      { AGENT_MANAGER_SECRET: 'short' },
      { HERMES_AGENT_KEY_SECRET: 'short' },
      { HERMES_BASE_URL: 'http://hermes.example.com:8642/v1' },
      { HERMES_BASE_URL: 'ftp://hermes.example.com' },
      { HERMES_BASE_URL: 'http://someone:secret@hermes.example.com:8642' },
      { HERMES_BASE_URL: 'http://hermes.example.com:8642/?x=1' },
      { HERMES_BASE_URL: 'http://hermes.example.com:8642/#part' },
      { AGENT_MANAGER_URL: 'http://someone@agents.example.com:3200' },
      { HERMES_API_KEY: 'too-short' },
      { HERMES_AGENT_KEY_SECRET: KEY_SECRET }, // together with HERMES_API_KEY: which one applies would be a guess
    ];
    expect(() => loadAppConfig({ ...LIVE, ...HERMES })).not.toThrow();
    for (const change of bad) expect(() => loadAppConfig({ ...LIVE, ...HERMES, ...change })).toThrow(/HERMES_|AGENT_MANAGER_/);
  });
});

describe('agent manager settings', () => {
  it('reads its settings, with safe defaults', () => {
    expect(loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET, HOME: '/home/example' })).toEqual({
      host: '127.0.0.1',
      port: 3200,
      sharedSecret: MANAGER_SECRET,
      hermesBin: 'hermes',
      hermesHome: '/home/example/.hermes',
      templateProfile: 'bugfinder-template',
      agentKeySecret: null,
      createTimeoutMs: 120_000,
    });
    expect(
      loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET, HERMES_HOME: '/srv/hermes', HERMES_BIN: '/opt/hermes/bin/hermes', HERMES_TEMPLATE_PROFILE: 'my-template', HERMES_AGENT_KEY_SECRET: KEY_SECRET, AGENT_MANAGER_PORT: '3999', AGENT_MANAGER_HOST: '0.0.0.0', HERMES_CREATE_TIMEOUT_MS: '5000' }),
    ).toEqual({ host: '0.0.0.0', port: 3999, sharedSecret: MANAGER_SECRET, hermesBin: '/opt/hermes/bin/hermes', hermesHome: '/srv/hermes', templateProfile: 'my-template', agentKeySecret: KEY_SECRET, createTimeoutMs: 5000 });
  });

  it('refuses a missing or short secret, a missing home and a template name that is not a profile name', () => {
    expect(() => loadAgentManagerConfig({ HOME: '/home/example' })).toThrow(ConfigError);
    expect(() => loadAgentManagerConfig({ AGENT_MANAGER_SECRET: 'short', HOME: '/home/example' })).toThrow(ConfigError);
    expect(() => loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET })).toThrow(ConfigError);
    expect(() => loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET, HOME: '/home/example', HERMES_TEMPLATE_PROFILE: '../other' })).toThrow(ConfigError);
    expect(() => loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET, HOME: '/home/example', HERMES_TEMPLATE_PROFILE: '--clone-all' })).toThrow(ConfigError);
    // Hermes' own default home has every tool: it is never a template for agents.
    expect(() => loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET, HOME: '/home/example', HERMES_TEMPLATE_PROFILE: 'default' })).toThrow(ConfigError);
    expect(() => loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET, HOME: '/home/example', HERMES_TEMPLATE_PROFILE: 'bf-0123456789abcdef01234567' })).toThrow(ConfigError);
    expect(() => loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET, HOME: '/home/example', HERMES_TEMPLATE_PROFILE: 'bfp-0123456789abcdef01234567' })).toThrow(ConfigError);
  });
});
