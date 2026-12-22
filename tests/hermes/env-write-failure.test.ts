import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_MARKER_FILE, createAgentProvisioner } from '../../src/hermes/manager.ts';
import type { HermesRun } from '../../src/hermes/manager.ts';
import { agentNameFor } from '../../src/hermes/names.ts';
import { KEY_SECRET } from './helpers.ts';

const TEMPLATE = 'bugfinder-template';
const ROTATED = 'example-rotated-key-secret-not-real-0000000';
const NAME = agentNameFor('usr_alice', 'prj_shop');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("writing an agent's .env", () => {
  it('leaves no staged file holding the key behind when the rename fails', async () => {
    const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-envfail-'));
    dirs.push(hermesHome);
    const profiles = path.join(hermesHome, 'profiles');
    fs.mkdirSync(path.join(profiles, TEMPLATE), { recursive: true });
    fs.writeFileSync(path.join(profiles, TEMPLATE, '.env'), 'SOME_SETTING=kept\n');
    fs.writeFileSync(path.join(profiles, TEMPLATE, 'SOUL.md'), 'template soul\n');
    fs.writeFileSync(path.join(profiles, TEMPLATE, 'config.yaml'), 'platform_toolsets:\n  api_server:\n    - memory\n');
    const run: HermesRun = async (args) => {
      fs.cpSync(path.join(profiles, args[4] as string), path.join(profiles, args[2] as string), { recursive: true });
      return { code: 0, stdout: 'created', stderr: '' };
    };
    const provisioner = (secret: string) => createAgentProvisioner({ hermesHome, templateProfile: TEMPLATE, run, agentKeySecret: secret });
    await provisioner(KEY_SECRET).ensure(NAME);

    // Something in the way of the rename: .env is now a directory that is not empty.
    const env = path.join(profiles, NAME, '.env');
    fs.rmSync(env);
    fs.mkdirSync(env);
    fs.writeFileSync(path.join(env, 'in-the-way'), 'x');

    await expect(provisioner(ROTATED).ensure(NAME)).rejects.toThrow();
    expect(fs.existsSync(`${env}.new`)).toBe(false);
    expect(fs.readdirSync(path.join(profiles, NAME)).join('\n')).not.toContain('.env.new');
  });
});

describe('an .env that is there but cannot be read', () => {
  /** A home that is set up, with a setting and a memory of its own. */
  async function settled() {
    const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-envread-'));
    dirs.push(hermesHome);
    const profiles = path.join(hermesHome, 'profiles');
    fs.mkdirSync(path.join(profiles, TEMPLATE), { recursive: true });
    fs.writeFileSync(path.join(profiles, TEMPLATE, 'SOUL.md'), 'template soul\n');
    fs.writeFileSync(path.join(profiles, TEMPLATE, 'config.yaml'), 'platform_toolsets:\n  api_server:\n    - memory\n');
    const run: HermesRun = async (args) => {
      fs.cpSync(path.join(profiles, args[4] as string), path.join(profiles, args[2] as string), { recursive: true });
      return { code: 0, stdout: 'created', stderr: '' };
    };
    const warnings: string[] = [];
    const provisioner = (secret: string) =>
      createAgentProvisioner({ hermesHome, templateProfile: TEMPLATE, run, agentKeySecret: secret, logger: { info: () => undefined, warn: (m) => warnings.push(m) } });
    await provisioner(KEY_SECRET).ensure(NAME);
    const home = path.join(profiles, NAME);
    const env = path.join(home, '.env');
    fs.appendFileSync(env, 'PRIVATE_SETTING=only-here\n');
    fs.mkdirSync(path.join(home, 'memories'), { recursive: true });
    fs.writeFileSync(path.join(home, 'memories', 'MEMORY.md'), 'likes short answers\n');
    return { provisioner, warnings, home, env, before: fs.readFileSync(env, 'utf8') };
  }

  /** Makes one fs call fail for one path. The tests may run as root, whom no file mode keeps out. */
  function failing(method: 'readFileSync' | 'renameSync', target: string, code: string) {
    const original = fs[method] as (...args: unknown[]) => unknown;
    return vi.spyOn(fs, method as 'readFileSync').mockImplementation(((...args: unknown[]) => {
      if (args[0] === target) throw Object.assign(new Error(`${code}: injected`), { code });
      return original(...args);
    }) as never);
  }

  it.each(['EACCES', 'EIO', 'EMFILE'])('is left as it is on %s, and the home is reported as failed', async (code) => {
    const h = await settled();
    const spy = failing('readFileSync', h.env, code);
    try {
      expect(await h.provisioner(ROTATED).reconcileAll()).toEqual({ checked: 1, updated: 0, failed: 1 });
      await expect(h.provisioner(ROTATED).ensure(NAME)).rejects.toThrow(code);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(h.env, 'utf8')).toBe(h.before);
    expect(h.warnings.join('\n')).toContain(NAME);
    expect(fs.existsSync(`${h.env}.new`)).toBe(false);
    // Once it can be read again it is brought up to date, with its own settings kept.
    expect(await h.provisioner(ROTATED).reconcileAll()).toEqual({ checked: 1, updated: 1, failed: 0 });
    expect(fs.readFileSync(h.env, 'utf8')).toContain('PRIVATE_SETTING=only-here');
  });

  it('is left as it is when it is a link that leads to itself, without any injected failure', async () => {
    const h = await settled();
    fs.rmSync(h.env);
    fs.symlinkSync('.env', h.env);
    expect(await h.provisioner(ROTATED).reconcileAll()).toEqual({ checked: 1, updated: 0, failed: 1 });
    expect(fs.lstatSync(h.env).isSymbolicLink()).toBe(true);
  });

  it('is written when it is really not there', async () => {
    const h = await settled();
    fs.rmSync(h.env);
    expect(await h.provisioner(ROTATED).reconcileAll()).toEqual({ checked: 1, updated: 1, failed: 0 });
    expect(fs.readFileSync(h.env, 'utf8')).toMatch(/^API_SERVER_KEY=/);
  });

  it('keeps the old file, and reports the home as failed, when the new one cannot be put in its place', async () => {
    const h = await settled();
    const spy = failing('renameSync', `${h.env}.new`, 'EIO');
    try {
      expect(await h.provisioner(ROTATED).reconcileAll()).toEqual({ checked: 1, updated: 0, failed: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(h.env, 'utf8')).toBe(h.before);
    expect(fs.existsSync(`${h.env}.new`)).toBe(false);
  });

  it('does not take a home for a new one, and clear its memory, because its marker could not be looked at', async () => {
    const h = await settled();
    // A link that leads to itself stands for a marker that is there and cannot be read.
    const marker = path.join(h.home, AGENT_MARKER_FILE);
    fs.rmSync(marker);
    fs.symlinkSync(AGENT_MARKER_FILE, marker);
    await expect(h.provisioner(KEY_SECRET).ensure(NAME)).rejects.toThrow();
    expect((await h.provisioner(KEY_SECRET).reconcileAll()).failed).toBe(1);
    expect(fs.readFileSync(path.join(h.home, 'memories', 'MEMORY.md'), 'utf8')).toBe('likes short answers\n');
    expect(fs.readFileSync(h.env, 'utf8')).toBe(h.before);
  });
});
