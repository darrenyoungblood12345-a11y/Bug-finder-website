import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_MARKER_FILE, MANAGER_ROUTES, PERSONAL_INSTRUCTIONS_FILE, createAgentProvisioner, createManagerServer } from '../../src/hermes/manager.ts';
import type { HermesRun } from '../../src/hermes/manager.ts';
import { agentKeyFor, agentNameFor, personalAgentNameFor } from '../../src/hermes/names.ts';
import { KEY_SECRET, MANAGER_SECRET } from './helpers.ts';

const TEMPLATE = 'bugfinder-template';
const CONFIG = 'platform_toolsets:\n  api_server:\n    - memory\n';
const PROJECT_SOUL = 'project instructions\n';
/** With bytes a text copy could change, to show the file is copied as it is. */
const PERSONAL_SOUL = Buffer.from([...Buffer.from('personal instructions\r\n'), 0xef, 0xbb, 0xbf, 0xff, 0x0a]);
const PROJECT = agentNameFor('usr_alice', 'prj_shop');
const PERSONAL = personalAgentNameFor('usr_alice');

/** So that the read-only directories a test makes can be cleaned up. */
function unlock(dir: string): void {
  fs.chmodSync(dir, 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(path.join(dir, entry.name));
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    unlock(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Copies everything as it is, links and modes included. (`fs.cpSync` ends the process on a link to itself.) */
function clone(from: string, to: string): void {
  execFileSync('cp', ['-a', from, to]);
}

function home(options: { personal?: boolean; agentKeySecret?: string } = {}) {
  const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-personal-'));
  dirs.push(hermesHome);
  const profiles = path.join(hermesHome, 'profiles');
  const template = path.join(profiles, TEMPLATE);
  fs.mkdirSync(path.join(template, 'memories'), { recursive: true });
  fs.writeFileSync(path.join(template, 'config.yaml'), CONFIG);
  fs.writeFileSync(path.join(template, 'SOUL.md'), PROJECT_SOUL);
  fs.writeFileSync(path.join(template, 'memories', 'USER.md'), 'somebody else entirely\n');
  if (options.personal !== false) fs.writeFileSync(path.join(template, PERSONAL_INSTRUCTIONS_FILE), PERSONAL_SOUL);
  const runs: string[][] = [];
  const warnings: string[] = [];
  const run: HermesRun = async (args) => {
    runs.push(args);
    clone(template, path.join(profiles, args[2] as string));
    return { code: 0, stdout: '', stderr: '' };
  };
  const provisioner = createAgentProvisioner({ hermesHome, templateProfile: TEMPLATE, run, agentKeySecret: options.agentKeySecret, logger: { info: () => undefined, warn: (m) => warnings.push(m) } });
  const read = (name: string, file: string) => fs.readFileSync(path.join(profiles, name, file));
  return { profiles, template, runs, warnings, provisioner, read };
}

describe('agent manager: standing instructions by kind of agent', () => {
  it('gives a personal agent the personal instructions and a project agent the project ones, byte for byte', async () => {
    const h = home();
    expect(await h.provisioner.ensure(PERSONAL)).toEqual({ created: true });
    expect(await h.provisioner.ensure(PROJECT)).toEqual({ created: true });
    expect(h.read(PERSONAL, 'SOUL.md').equals(PERSONAL_SOUL)).toBe(true);
    expect(h.read(PROJECT, 'SOUL.md').toString()).toBe(PROJECT_SOUL);
    // The command is the same fixed one for both, and so are the settings and the empty memory.
    expect(h.runs).toEqual([PERSONAL, PROJECT].map((name) => ['profile', 'create', name, '--clone-from', TEMPLATE, '--no-alias']));
    for (const name of [PERSONAL, PROJECT]) {
      expect(h.read(name, 'config.yaml').toString()).toBe(CONFIG);
      expect(fs.existsSync(path.join(h.profiles, name, 'memories', 'USER.md'))).toBe(false);
      expect(fs.existsSync(path.join(h.profiles, name, PERSONAL_INSTRUCTIONS_FILE))).toBe(false);
      expect(fs.existsSync(path.join(h.profiles, name, AGENT_MARKER_FILE))).toBe(true);
    }
    expect(h.read(TEMPLATE, 'SOUL.md').toString()).toBe(PROJECT_SOUL);
    expect(h.read(TEMPLATE, PERSONAL_INSTRUCTIONS_FILE).equals(PERSONAL_SOUL)).toBe(true);
  });

  it('refuses a personal agent when its instructions are missing, and still creates project agents', async () => {
    const h = home({ personal: false });
    await expect(h.provisioner.ensure(PERSONAL)).rejects.toMatchObject({ code: 'personal_instructions_missing', message: expect.stringContaining(PERSONAL_INSTRUCTIONS_FILE) });
    expect(h.runs).toEqual([]);
    expect(fs.existsSync(path.join(h.profiles, PERSONAL))).toBe(false);
    expect(h.warnings.join('\n')).toContain(PERSONAL_INSTRUCTIONS_FILE);
    expect(await h.provisioner.ensure(PROJECT)).toEqual({ created: true });
    expect(h.read(PROJECT, 'SOUL.md').toString()).toBe(PROJECT_SOUL);

    // Adding the file is all it takes; the manager need not be restarted.
    fs.writeFileSync(path.join(h.template, PERSONAL_INSTRUCTIONS_FILE), PERSONAL_SOUL);
    expect(await h.provisioner.ensure(PERSONAL)).toEqual({ created: true });
  });

  it('does not finish a half-created personal home with the project instructions', async () => {
    const h = home({ personal: false });
    fs.cpSync(h.template, path.join(h.profiles, PERSONAL), { recursive: true });
    await expect(h.provisioner.ensure(PERSONAL)).rejects.toMatchObject({ code: 'personal_instructions_missing' });
    expect(fs.existsSync(path.join(h.profiles, PERSONAL, AGENT_MARKER_FILE))).toBe(false);

    fs.writeFileSync(path.join(h.template, PERSONAL_INSTRUCTIONS_FILE), PERSONAL_SOUL);
    expect(await h.provisioner.ensure(PERSONAL)).toEqual({ created: false });
    expect(h.read(PERSONAL, 'SOUL.md').equals(PERSONAL_SOUL)).toBe(true);
  });

  const oddities: Array<[string, (target: string, elsewhere: string) => void]> = [
    ['a directory with content', (target) => {
      fs.mkdirSync(path.join(target, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(target, 'nested', 'notes.md'), 'left over\n');
      // The clone keeps these modes, and a read-only directory does not let go of its content.
      fs.chmodSync(path.join(target, 'nested'), 0o500);
      fs.chmodSync(target, 0o500);
    }],
    ['a link to a directory', (target, elsewhere) => fs.symlinkSync(elsewhere, target)],
    ['a link to nothing', (target, elsewhere) => fs.symlinkSync(path.join(elsewhere, 'missing'), target)],
    ['a link to itself', (target) => fs.symlinkSync(target, target)],
  ];
  it.each(oddities)('creates a project agent, and only that, when the personal instructions are %s', async (_what, put) => {
    // In the template from where it is cloned, and in a home left behind by an earlier attempt.
    for (const leftBehind of [false, true]) {
      const h = home({ personal: false });
      const elsewhere = path.join(h.profiles, '..', 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.writeFileSync(path.join(elsewhere, 'kept.md'), 'kept\n');
      if (leftBehind) {
        clone(h.template, path.join(h.profiles, PROJECT));
        put(path.join(h.profiles, PROJECT, PERSONAL_INSTRUCTIONS_FILE), elsewhere);
      }
      put(path.join(h.template, PERSONAL_INSTRUCTIONS_FILE), elsewhere);

      expect(h.provisioner.templatePresent()).toBe(true);
      expect(h.provisioner.templatePresent('personal')).toBe(false);
      expect(await h.provisioner.ensure(PROJECT)).toEqual({ created: !leftBehind });
      expect(fs.readdirSync(path.join(h.profiles, PROJECT)).sort()).toEqual([AGENT_MARKER_FILE, '.env', 'SOUL.md', 'config.yaml', 'memories'].sort());
      expect(h.read(PROJECT, 'SOUL.md').toString()).toBe(PROJECT_SOUL);
      expect(fs.readFileSync(path.join(elsewhere, 'kept.md'), 'utf8')).toBe('kept\n');
      await expect(h.provisioner.ensure(PERSONAL)).rejects.toMatchObject({ code: 'personal_instructions_missing' });
    }
  });

  it('keeps an existing personal agent as it is when the template changes', async () => {
    const h = home();
    await h.provisioner.ensure(PERSONAL);
    fs.rmSync(path.join(h.template, PERSONAL_INSTRUCTIONS_FILE));
    expect(await h.provisioner.ensure(PERSONAL)).toEqual({ created: false });
    expect(h.read(PERSONAL, 'SOUL.md').equals(PERSONAL_SOUL)).toBe(true);
  });

  it('gives a personal agent its own key, and brings it up to date at start', async () => {
    const h = home({ agentKeySecret: KEY_SECRET });
    await h.provisioner.ensure(PERSONAL);
    const line = `API_SERVER_KEY=${agentKeyFor(KEY_SECRET, PERSONAL)}`;
    expect(h.read(PERSONAL, '.env').toString()).toContain(line);
    fs.writeFileSync(path.join(h.profiles, PERSONAL, '.env'), 'API_SERVER_KEY=old\n');
    expect(await h.provisioner.reconcileAll()).toEqual({ checked: 1, updated: 1, failed: 0 });
    expect(h.read(PERSONAL, '.env').toString()).toContain(line);
  });
});

describe('agent manager service: personal agents', () => {
  const headers = { authorization: `Bearer ${MANAGER_SECRET}` };
  const server = (h: ReturnType<typeof home>) => createManagerServer({ provisioner: h.provisioner, sharedSecret: MANAGER_SECRET });

  it('lets nothing but the name choose the instructions', async () => {
    const h = home();
    const app = server(h);
    const put = (name: string, kind: string) =>
      app.inject({ method: 'PUT', url: `${MANAGER_ROUTES.agent(name)}?kind=${kind}&personal=1`, headers: { ...headers, 'x-agent-kind': kind, 'content-type': 'application/json' }, payload: { kind, instructions: 'mine' } });
    expect((await put(PROJECT, 'personal')).statusCode).toBe(201);
    expect((await put(PERSONAL, 'project')).statusCode).toBe(201);
    expect(h.read(PROJECT, 'SOUL.md').toString()).toBe(PROJECT_SOUL);
    expect(h.read(PERSONAL, 'SOUL.md').equals(PERSONAL_SOUL)).toBe(true);
    await app.close();
  });

  it('reports personal agents on a health route of their own, behind the same secret', async () => {
    for (const personal of [true, false]) {
      const app = server(home({ personal }));
      expect((await app.inject({ method: 'GET', url: MANAGER_ROUTES.personalHealth })).statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url: MANAGER_ROUTES.personalHealth, headers })).json()).toEqual({ ok: personal });
      expect((await app.inject({ method: 'GET', url: MANAGER_ROUTES.health, headers })).json()).toEqual({ ok: true, template_present: true });
      await app.close();
    }
  });

  it('answers 503 with a clear reason when the personal instructions are missing', async () => {
    const app = server(home({ personal: false }));
    const res = await app.inject({ method: 'PUT', url: MANAGER_ROUTES.agent(PERSONAL), headers });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('personal_instructions_missing');
    expect(res.json().error.message).toContain(PERSONAL_INSTRUCTIONS_FILE);
    expect((await app.inject({ method: 'PUT', url: MANAGER_ROUTES.agent(PROJECT), headers })).statusCode).toBe(201);
    await app.close();
  });
});

describe('the shipped personal instructions', () => {
  it('are there under the name the manager looks for, and are not the project ones', () => {
    const deploy = path.join(import.meta.dirname, '..', '..', 'deploy', 'hermes');
    const text = fs.readFileSync(path.join(deploy, PERSONAL_INSTRUCTIONS_FILE), 'utf8');
    expect(text).toContain('for all of their software projects');
    expect(text).not.toMatch(/one of their software projects|this one project/);
  });
});
