import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_MARKER_FILE, AgentProvisionError, MANAGER_ROUTES, createAgentProvisioner, createManagerServer } from '../../src/hermes/manager.ts';
import type { HermesRun } from '../../src/hermes/manager.ts';
import { agentKeyFor, agentNameFor } from '../../src/hermes/names.ts';
import { KEY_SECRET, MANAGER_SECRET } from './helpers.ts';

const TEMPLATE = 'bugfinder-template';
const TEMPLATE_ENV = [
  '# cloned from the operator template',
  'SOME_SETTING=kept',
  'API_SERVER_ENABLED=true',
  'API_SERVER_KEY=the-gateway-listener-key-000000000000',
  'export API_SERVER_PORT=8642',
  '  API_SERVER_HOST=0.0.0.0',
  'API_SERVER_KEYS_NOTE=kept-too',
  '',
].join('\n');

const TEMPLATE_CONFIG = 'model:\n  provider: custom\nplatform_toolsets:\n  api_server:\n    - memory\n';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A Hermes home with a template profile, and a stand-in for `hermes profile create` that copies it. */
function home(options: { template?: boolean; fail?: boolean; noDir?: boolean; delayMs?: number; copy?: (from: string, to: string) => void } = {}) {
  const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-hermes-'));
  dirs.push(hermesHome);
  const profiles = path.join(hermesHome, 'profiles');
  fs.mkdirSync(profiles, { recursive: true });
  if (options.template !== false) {
    fs.mkdirSync(path.join(profiles, TEMPLATE));
    fs.writeFileSync(path.join(profiles, TEMPLATE, '.env'), TEMPLATE_ENV);
    fs.writeFileSync(path.join(profiles, TEMPLATE, 'SOUL.md'), 'template soul\n');
    fs.writeFileSync(path.join(profiles, TEMPLATE, 'config.yaml'), TEMPLATE_CONFIG);
    fs.mkdirSync(path.join(profiles, TEMPLATE, 'memories'));
    fs.writeFileSync(path.join(profiles, TEMPLATE, 'memories', 'MEMORY.md'), 'something the template was told\n');
    fs.writeFileSync(path.join(profiles, TEMPLATE, 'memories', 'USER.md'), 'somebody else entirely\n');
  }
  const runs: string[][] = [];
  let active = 0;
  let mostActive = 0;
  const run: HermesRun = async (args) => {
    runs.push(args);
    active += 1;
    mostActive = Math.max(mostActive, active);
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    active -= 1;
    if (options.fail) return { code: 1, stdout: '', stderr: 'boom' };
    if (!options.noDir) (options.copy ?? ((from, to) => fs.cpSync(from, to, { recursive: true })))(path.join(profiles, args[4] as string), path.join(profiles, args[2] as string));
    return { code: 0, stdout: 'created', stderr: '' };
  };
  return { hermesHome, profiles, run, runs, mostActive: () => mostActive };
}

const NAME = agentNameFor('usr_alice', 'prj_shop');
const OTHER = agentNameFor('usr_bob', 'prj_shop');

describe('agent provisioner', () => {
  it('runs exactly one fixed command, cloning the template, and marks the home when it is ready', async () => {
    const h = home();
    const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
    expect(await provisioner.ensure(NAME)).toEqual({ created: true });
    expect(h.runs).toEqual([['profile', 'create', NAME, '--clone-from', TEMPLATE, '--no-alias']]);
    const agentDir = path.join(h.profiles, NAME);
    expect(fs.readFileSync(path.join(agentDir, 'SOUL.md'), 'utf8')).toBe('template soul\n');
    expect(JSON.parse(fs.readFileSync(path.join(agentDir, AGENT_MARKER_FILE), 'utf8'))).toEqual({ version: 1, template: TEMPLATE });
  });

  it("removes the gateway listener's settings from the agent's .env and keeps the rest", async () => {
    const h = home();
    await createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run }).ensure(NAME);
    const file = path.join(h.profiles, NAME, '.env');
    expect(fs.readFileSync(file, 'utf8')).toBe('# cloned from the operator template\nSOME_SETTING=kept\nAPI_SERVER_KEYS_NOTE=kept-too\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // The template itself is left alone.
    expect(fs.readFileSync(path.join(h.profiles, TEMPLATE, '.env'), 'utf8')).toBe(TEMPLATE_ENV);
  });

  it("writes the agent's own key only when keys are per agent", async () => {
    const h = home();
    const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run, agentKeySecret: KEY_SECRET });
    await provisioner.ensure(NAME);
    await provisioner.ensure(OTHER);
    const env = (name: string) => fs.readFileSync(path.join(h.profiles, name, '.env'), 'utf8');
    expect(env(NAME)).toContain(`\nAPI_SERVER_KEY=${agentKeyFor(KEY_SECRET, NAME)}\n`);
    expect(env(OTHER)).toContain(`\nAPI_SERVER_KEY=${agentKeyFor(KEY_SECRET, OTHER)}\n`);
    expect(env(NAME)).not.toContain('the-gateway-listener-key');
    expect(env(NAME).match(/API_SERVER_KEY=/g)).toHaveLength(1);
    expect(env(NAME)).not.toContain(KEY_SECRET);
  });

  it('does nothing the second time', async () => {
    const h = home();
    const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
    await provisioner.ensure(NAME);
    fs.writeFileSync(path.join(h.profiles, NAME, 'memories.md'), 'what the agent learned');
    expect(await provisioner.ensure(NAME)).toEqual({ created: false });
    expect(h.runs).toHaveLength(1);
    expect(fs.readFileSync(path.join(h.profiles, NAME, 'memories.md'), 'utf8')).toBe('what the agent learned');
  });

  it('starts every agent with an empty memory, whatever the template was told', async () => {
    const h = home();
    await createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run }).ensure(NAME);
    const memories = path.join(h.profiles, NAME, 'memories');
    expect(fs.existsSync(path.join(memories, 'MEMORY.md'))).toBe(false);
    expect(fs.existsSync(path.join(memories, 'USER.md'))).toBe(false);
    // The template keeps its own.
    expect(fs.readFileSync(path.join(h.profiles, TEMPLATE, 'memories', 'MEMORY.md'), 'utf8')).toContain('template was told');
  });

  it('finishes a complete copy whose setup was cut short before it was marked, without creating it again', async () => {
    const h = home();
    fs.cpSync(path.join(h.profiles, TEMPLATE), path.join(h.profiles, NAME), { recursive: true });
    const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
    expect(await provisioner.ensure(NAME)).toEqual({ created: false });
    expect(h.runs).toEqual([]);
    expect(fs.readFileSync(path.join(h.profiles, NAME, '.env'), 'utf8')).not.toContain('API_SERVER_KEY=');
    expect(fs.existsSync(path.join(h.profiles, NAME, 'memories', 'USER.md'))).toBe(false);
    expect(fs.existsSync(path.join(h.profiles, NAME, AGENT_MARKER_FILE))).toBe(true);
  });

  it("writes the template's settings and SOUL.md into the home itself, whatever the command left there", async () => {
    // Hermes rewrites the settings file when it clones; a stand-in that mangles it shows the
    // manager does not rely on what the command produced.
    const h = home({ copy: (from, to) => {
      fs.cpSync(from, to, { recursive: true });
      fs.writeFileSync(path.join(to, 'config.yaml'), 'model:\n  provider: custom\n# tool limits lost\n');
      fs.rmSync(path.join(to, 'SOUL.md'));
    } });
    await createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run }).ensure(NAME);
    const agentDir = path.join(h.profiles, NAME);
    expect(fs.readFileSync(path.join(agentDir, 'config.yaml'), 'utf8')).toBe(TEMPLATE_CONFIG);
    expect(fs.readFileSync(path.join(agentDir, 'SOUL.md'), 'utf8')).toBe('template soul\n');
    expect(fs.readdirSync(agentDir).filter((f) => f.endsWith('.new'))).toEqual([]);
  });

  it('brings a half-created home to a known state before marking it ready', async () => {
    // What `hermes profile create` can leave behind when it is killed part-way.
    const leftovers: Array<[string, (dir: string, templateDir: string) => void]> = [
      ['an empty directory', () => undefined],
      ['no settings file', (dir, t) => fs.copyFileSync(path.join(t, 'SOUL.md'), path.join(dir, 'SOUL.md'))],
      ['a settings file cut off before the tool limits', (dir, t) => {
        fs.copyFileSync(path.join(t, 'SOUL.md'), path.join(dir, 'SOUL.md'));
        fs.writeFileSync(path.join(dir, 'config.yaml'), TEMPLATE_CONFIG.slice(0, 25));
      }],
      ['memory and listener settings copied, nothing else', (dir, t) => {
        fs.cpSync(path.join(t, 'memories'), path.join(dir, 'memories'), { recursive: true });
        fs.copyFileSync(path.join(t, '.env'), path.join(dir, '.env'));
      }],
    ];
    for (const [what, leave] of leftovers) {
      const h = home();
      const agentDir = path.join(h.profiles, NAME);
      fs.mkdirSync(agentDir);
      leave(agentDir, path.join(h.profiles, TEMPLATE));
      const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
      expect(await provisioner.ensure(NAME), what).toEqual({ created: false });
      expect(h.runs, what).toEqual([]);
      expect(fs.readFileSync(path.join(agentDir, 'config.yaml'), 'utf8'), what).toBe(TEMPLATE_CONFIG);
      expect(fs.readFileSync(path.join(agentDir, 'SOUL.md'), 'utf8'), what).toBe('template soul\n');
      expect(fs.existsSync(path.join(agentDir, 'memories', 'USER.md')), what).toBe(false);
      expect(fs.readFileSync(path.join(agentDir, '.env'), 'utf8'), what).not.toContain('API_SERVER_KEY=');
      expect(fs.existsSync(path.join(agentDir, AGENT_MARKER_FILE)), what).toBe(true);
    }
  });

  it('leaves no marker when the home cannot be brought to that state', async () => {
    const h = home();
    const agentDir = path.join(h.profiles, NAME);
    fs.mkdirSync(path.join(agentDir, 'config.yaml'), { recursive: true }); // a directory where the settings file belongs
    const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
    await expect(provisioner.ensure(NAME)).rejects.toThrow();
    expect(fs.existsSync(path.join(agentDir, AGENT_MARKER_FILE))).toBe(false);
    // Other agents are not held up by it.
    expect(await provisioner.ensure(OTHER)).toEqual({ created: true });
  });

  it('refuses any name that is not an agent name, before touching anything', async () => {
    const h = home();
    const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
    for (const bad of ['default', TEMPLATE, '../x', `${NAME}/../other`, `--clone-from`, '', `${NAME} --clone-all`]) {
      await expect(provisioner.ensure(bad)).rejects.toMatchObject({ code: 'invalid_name' });
    }
    expect(h.runs).toEqual([]);
    expect(fs.readdirSync(h.profiles)).toEqual([TEMPLATE]);
  });

  it('says so when the template is missing or the command fails, and leaves no marker', async () => {
    const missing = home({ template: false });
    const a = createAgentProvisioner({ hermesHome: missing.hermesHome, templateProfile: TEMPLATE, run: missing.run });
    expect(a.templatePresent()).toBe(false);
    await expect(a.ensure(NAME)).rejects.toMatchObject({ code: 'template_missing' });
    expect(missing.runs).toEqual([]);

    for (const h of [home({ fail: true }), home({ noDir: true })]) {
      const b = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
      expect(b.templatePresent()).toBe(true);
      const error = await b.ensure(NAME).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AgentProvisionError);
      expect((error as AgentProvisionError).code).toBe('create_failed');
      expect((error as Error).message).not.toContain('boom');
      expect(fs.existsSync(path.join(h.profiles, NAME, AGENT_MARKER_FILE))).toBe(false);
    }
  });

  it('creates one home at a time, and a failure does not block the next request', async () => {
    const h = home({ delayMs: 20 });
    const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
    const results = await Promise.all([provisioner.ensure(NAME), provisioner.ensure(OTHER), provisioner.ensure(NAME)]);
    expect(results).toEqual([{ created: true }, { created: true }, { created: false }]);
    expect(h.runs).toHaveLength(2);
    expect(h.mostActive()).toBe(1);

    const failing = home({ fail: true });
    const p = createAgentProvisioner({ hermesHome: failing.hermesHome, templateProfile: TEMPLATE, run: failing.run });
    await expect(p.ensure(NAME)).rejects.toMatchObject({ code: 'create_failed' });
    await expect(p.ensure(OTHER)).rejects.toMatchObject({ code: 'create_failed' });
    expect(failing.runs).toHaveLength(2);
  });

  it('needs a template that has both its settings and its SOUL.md', async () => {
    for (const missing of ['config.yaml', 'SOUL.md']) {
      const h = home();
      fs.rmSync(path.join(h.profiles, TEMPLATE, missing));
      const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
      expect(provisioner.templatePresent()).toBe(false);
      await expect(provisioner.ensure(NAME)).rejects.toMatchObject({ code: 'template_missing' });
      expect(h.runs).toEqual([]);
    }
  });

  it('rejects a template name that is not a profile name, is Hermes\' own default home, or is an agent', () => {
    const h = home();
    expect(() => createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: 'default', run: h.run })).toThrow();
    expect(() => createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: NAME, run: h.run })).toThrow();
    expect(() => createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: '../elsewhere', run: h.run })).toThrow();
    expect(() => createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: '--flag', run: h.run })).toThrow();
  });
});

describe('agent manager service', () => {
  function server(options: Parameters<typeof home>[0] = {}) {
    const h = home(options);
    const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
    return { h, app: createManagerServer({ provisioner, sharedSecret: MANAGER_SECRET }) };
  }
  const auth = { authorization: `Bearer ${MANAGER_SECRET}` };

  it('needs the shared secret for everything, including unknown routes and unreadable requests', async () => {
    const { h, app } = server();
    const attempts: Array<{ method: 'GET' | 'PUT' | 'POST' | 'DELETE'; url: string }> = [
      { method: 'GET', url: MANAGER_ROUTES.health },
      { method: 'PUT', url: MANAGER_ROUTES.agent(NAME) },
      { method: 'GET', url: '/nothing-here' },
      { method: 'PUT', url: '/v1/agents/%E0%A4%A' },
    ];
    for (const attempt of attempts) {
      for (const headers of [{}, { authorization: 'Bearer wrong-secret-of-the-same-length-000000000000' }, { authorization: MANAGER_SECRET }, { authorization: `bearer ${MANAGER_SECRET}x` }]) {
        const res = await app.inject({ ...attempt, headers });
        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual({ error: { code: 'unauthorized', message: 'A valid bearer token is required.' } });
      }
    }
    expect(h.runs).toEqual([]);
    await app.close();
  });

  it('creates an agent once and reports whether it was new', async () => {
    const { h, app } = server();
    const first = await app.inject({ method: 'PUT', url: MANAGER_ROUTES.agent(NAME), headers: auth });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual({ name: NAME, created: true });
    const second = await app.inject({ method: 'PUT', url: MANAGER_ROUTES.agent(NAME), headers: auth });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ name: NAME, created: false });
    expect(h.runs).toHaveLength(1);
    await app.close();
  });

  it('accepts nothing but an agent name: no paths, flags, templates or other profiles', async () => {
    const { h, app } = server();
    for (const bad of ['default', TEMPLATE, '..', '%2e%2e%2f%2e%2e', `${NAME}%2F..%2Fdefault`, '--clone-all', `${NAME}%20--clone-all`, `${NAME.toUpperCase()}`, `${NAME}%00`]) {
      const res = await app.inject({ method: 'PUT', url: `/v1/agents/${bad}`, headers: auth });
      expect([400, 404]).toContain(res.statusCode);
    }
    // The request cannot choose a template or pass options: a body and query are ignored.
    const res = await app.inject({ method: 'PUT', url: `${MANAGER_ROUTES.agent(NAME)}?template=default&clone_all=1`, headers: { ...auth, 'content-type': 'application/json' }, payload: { template: 'default', args: ['--clone-all'] } });
    expect(res.statusCode).toBe(201);
    expect(h.runs).toEqual([['profile', 'create', NAME, '--clone-from', TEMPLATE, '--no-alias']]);
    expect(fs.readdirSync(h.profiles).sort()).toEqual([NAME, TEMPLATE].sort());
    await app.close();
  });

  it('has no way to read, list, change or delete an agent', async () => {
    const { app } = server();
    await app.inject({ method: 'PUT', url: MANAGER_ROUTES.agent(NAME), headers: auth });
    for (const method of ['GET', 'DELETE', 'POST', 'PATCH'] as const) {
      expect((await app.inject({ method, url: MANAGER_ROUTES.agent(NAME), headers: auth })).statusCode).toBe(404);
    }
    expect((await app.inject({ method: 'GET', url: '/v1/agents', headers: auth })).statusCode).toBe(404);
    await app.close();
  });

  it('answers 503 without details when the template is missing or creation fails', async () => {
    const missing = server({ template: false });
    const health = await missing.app.inject({ method: 'GET', url: MANAGER_ROUTES.health, headers: auth });
    expect(health.json()).toEqual({ ok: false, template_present: false });
    const res = await missing.app.inject({ method: 'PUT', url: MANAGER_ROUTES.agent(NAME), headers: auth });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('template_missing');
    await missing.app.close();

    const failing = server({ fail: true });
    expect((await failing.app.inject({ method: 'GET', url: MANAGER_ROUTES.health, headers: auth })).json()).toEqual({ ok: true, template_present: true });
    const failed = await failing.app.inject({ method: 'PUT', url: MANAGER_ROUTES.agent(NAME), headers: auth });
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: { code: 'create_failed', message: 'The agent home could not be created.' } });
    expect(failed.body).not.toContain('boom');
    expect(failed.body).not.toContain(failing.h.hermesHome);
    await failing.app.close();
  });

  it('will not start with a short secret', () => {
    const h = home();
    const provisioner = createAgentProvisioner({ hermesHome: h.hermesHome, templateProfile: TEMPLATE, run: h.run });
    expect(() => createManagerServer({ provisioner, sharedSecret: 'too-short' })).toThrow();
  });
});
