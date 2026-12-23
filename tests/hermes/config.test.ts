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
      isolation: 'profiles',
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
      isolation: 'profiles',
      hermesBin: 'hermes',
      hermesHome: '/home/example/.hermes',
      templateProfile: 'bugfinder-template',
      agentKeySecret: null,
      createTimeoutMs: 120_000,
      containers: null,
    });
    expect(
      loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET, HERMES_HOME: '/srv/hermes', HERMES_BIN: '/opt/hermes/bin/hermes', HERMES_TEMPLATE_PROFILE: 'my-template', HERMES_AGENT_KEY_SECRET: KEY_SECRET, AGENT_MANAGER_PORT: '3999', AGENT_MANAGER_HOST: '0.0.0.0', HERMES_CREATE_TIMEOUT_MS: '5000' }),
    ).toEqual({ host: '0.0.0.0', port: 3999, sharedSecret: MANAGER_SECRET, isolation: 'profiles', hermesBin: '/opt/hermes/bin/hermes', hermesHome: '/srv/hermes', templateProfile: 'my-template', agentKeySecret: KEY_SECRET, createTimeoutMs: 5000, containers: null });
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

describe('settings for one container per user', () => {
  const MANAGER = { AGENT_MANAGER_SECRET: MANAGER_SECRET, HOME: '/home/example', AGENT_ISOLATION: 'containers', HERMES_AGENT_KEY_SECRET: KEY_SECRET, MODEL_BASE_URL: 'http://models.example.com:8000/v1', MODEL_NAME: 'example-model', AGENT_DATA_DIR: '/srv/agents' };
  const DOOR = { ...LIVE, AGENT_ISOLATION: 'containers', HERMES_BASE_URL: 'http://127.0.0.1:8643', HERMES_AGENT_KEY_SECRET: KEY_SECRET, AGENT_MANAGER_URL: 'http://127.0.0.1:3200', AGENT_MANAGER_SECRET: MANAGER_SECRET };

  it('is off unless asked for, on the website and on the manager', () => {
    expect(loadAppConfig({ ...LIVE, ...HERMES }).hermes.isolation).toBe('profiles');
    expect(loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET, HOME: '/home/example' })).toMatchObject({ isolation: 'profiles', containers: null });
    // What only containers need is not asked of an install that keeps agents as profiles.
    expect(loadAgentManagerConfig({ AGENT_MANAGER_SECRET: MANAGER_SECRET, HOME: '/home/example', AGENT_ISOLATION: 'profiles' }).containers).toBeNull();
    for (const load of [() => loadAppConfig({ ...LIVE, ...HERMES, AGENT_ISOLATION: 'docker' }), () => loadAgentManagerConfig({ ...MANAGER, AGENT_ISOLATION: 'Containers' })]) {
      expect(load).toThrow(/AGENT_ISOLATION must be "profiles" or "containers"/);
    }
  });

  it('gives the manager its container settings, with careful defaults', () => {
    const config = loadAgentManagerConfig({ ...MANAGER, MODEL_CONTEXT_TOKENS: '65536' });
    expect(config.isolation).toBe('containers');
    expect(config.containers).toEqual({
      dockerBin: 'docker',
      instance: 'bugfinder',
      dataDir: '/srv/agents',
      agentImage: 'bugfinder-agent:0.19.0',
      doorImage: 'bugfinder-door:1',
      doorPort: 8643,
      modelBaseUrl: 'http://models.example.com:8000/v1',
      modelApiKey: null,
      modelName: 'example-model',
      contextTokens: 65_536,
      keySecret: KEY_SECRET,
      idleMs: 600_000,
      maxRunning: 3,
      storageCapMb: 3072,
      memoryMb: 400,
      cpus: 1,
      pidsLimit: 256,
      startTimeoutMs: 60_000,
    });
    expect(
      loadAgentManagerConfig({ ...MANAGER, MODEL_API_KEY: 'example-model-key', DOCKER_BIN: '/usr/bin/docker', AGENT_IMAGE: 'registry.example.com/agents/bugfinder-agent:2', AGENT_DOOR_IMAGE: 'door', AGENT_DOOR_PORT: '9000', AGENT_IDLE_MS: '60000', AGENT_MAX_RUNNING: '5', AGENT_STORAGE_CAP_MB: '1024', AGENT_MEMORY_MB: '512', AGENT_CPUS: '0.5', AGENT_PIDS_LIMIT: '100', AGENT_START_TIMEOUT_MS: '30000' }).containers,
    ).toMatchObject({ modelApiKey: 'example-model-key', dockerBin: '/usr/bin/docker', agentImage: 'registry.example.com/agents/bugfinder-agent:2', doorImage: 'door', doorPort: 9000, idleMs: 60_000, maxRunning: 5, storageCapMb: 1024, memoryMb: 512, cpus: 0.5, pidsLimit: 100, startTimeoutMs: 30_000 });
  });

  it('gives an install a name of its own for Docker, in a shape that is safe there', () => {
    expect(loadAgentManagerConfig({ ...MANAGER, AGENT_INSTANCE: 'staging-2' }).containers?.instance).toBe('staging-2');
    for (const AGENT_INSTANCE of ['Staging', '2nd', '-x', '--privileged', 'a b', 'a/b', 'a_b', 'x'.repeat(32)]) {
      expect(() => loadAgentManagerConfig({ ...MANAGER, AGENT_INSTANCE }), AGENT_INSTANCE).toThrow(/AGENT_INSTANCE must be/);
    }
  });

  it('refuses a manager that could not keep users apart or reach the model', () => {
    const without = (key: keyof typeof MANAGER) => {
      const { [key]: _unused, ...rest } = MANAGER;
      return rest;
    };
    expect(() => loadAgentManagerConfig(without('HERMES_AGENT_KEY_SECRET'))).toThrow(/HERMES_AGENT_KEY_SECRET is required/);
    expect(() => loadAgentManagerConfig(without('MODEL_BASE_URL'))).toThrow(/MODEL_BASE_URL is required/);
    expect(() => loadAgentManagerConfig(without('MODEL_NAME'))).toThrow(/MODEL_NAME is required/);
    expect(() => loadAgentManagerConfig(without('AGENT_DATA_DIR'))).toThrow(/AGENT_DATA_DIR/);
    // The door runs in a container: this machine's loopback address is not the model server there.
    for (const MODEL_BASE_URL of ['http://localhost:8000/v1', 'http://127.0.0.1:8000/v1', 'http://[::1]:8000/v1']) {
      expect(() => loadAgentManagerConfig({ ...MANAGER, MODEL_BASE_URL }), MODEL_BASE_URL).toThrow(/loopback/);
    }
    expect(() => loadAgentManagerConfig({ ...MANAGER, MODEL_BASE_URL: 'http://user:pass@models.example.com/v1' })).toThrow(ConfigError);
  });

  it('refuses anything in a setting that could become a flag or a second argument for Docker', () => {
    for (const bad of ['--privileged', 'image --privileged', '-v /:/host', 'Image:tag', 'image:', 'image:tag:tag', 'image;rm', '']) {
      if (bad !== '') expect(() => loadAgentManagerConfig({ ...MANAGER, AGENT_IMAGE: bad }), bad).toThrow(/AGENT_IMAGE must be the name of a Docker image/);
      if (bad !== '') expect(() => loadAgentManagerConfig({ ...MANAGER, AGENT_DOOR_IMAGE: bad }), bad).toThrow(/AGENT_DOOR_IMAGE must be the name of a Docker image/);
    }
    for (const MODEL_NAME of ['--flag', 'a b', 'name\nother', 'x=y --privileged']) {
      expect(() => loadAgentManagerConfig({ ...MANAGER, MODEL_NAME }), MODEL_NAME).toThrow(ConfigError);
    }
    for (const [key, value] of [['AGENT_CPUS', '0'], ['AGENT_CPUS', 'two'], ['AGENT_CPUS', '1 --privileged'], ['AGENT_MEMORY_MB', '8'], ['AGENT_MEMORY_MB', '400m'], ['AGENT_MAX_RUNNING', '0'], ['AGENT_STORAGE_CAP_MB', '0'], ['AGENT_IDLE_MS', '5'], ['AGENT_DOOR_PORT', '70000'], ['AGENT_PIDS_LIMIT', '-1']] as const) {
      expect(() => loadAgentManagerConfig({ ...MANAGER, [key]: value }), `${key}=${value}`).toThrow(ConfigError);
    }
  });

  it('gives the website the door as its agent host, with the secret the container keys come from', () => {
    expect(loadAppConfig(DOOR).hermes).toEqual({ isolation: 'containers', baseUrl: 'http://127.0.0.1:8643', apiKey: null, agentKeySecret: KEY_SECRET, managerUrl: 'http://127.0.0.1:3200', managerSecret: MANAGER_SECRET, managerTimeoutMs: 150_000 });
  });

  it('refuses a website that would use one key for every container, or has no door', () => {
    const { HERMES_AGENT_KEY_SECRET: _secret, ...noSecret } = DOOR;
    expect(() => loadAppConfig({ ...noSecret, HERMES_API_KEY: SHARED_KEY })).toThrow(/AGENT_ISOLATION is "containers": set HERMES_AGENT_KEY_SECRET/);
    expect(() => loadAppConfig({ ...DOOR, HERMES_API_KEY: SHARED_KEY })).toThrow(/not both/);
    expect(() => loadAppConfig({ ...LIVE, AGENT_ISOLATION: 'containers' })).toThrow(/AGENT_ISOLATION is "containers" but HERMES_BASE_URL is not set/);
  });
});
