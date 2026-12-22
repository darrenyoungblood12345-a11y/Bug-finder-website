import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentProvisioner } from '../../src/hermes/manager.ts';
import type { HermesRun } from '../../src/hermes/manager.ts';
import { agentKeyFor, agentNameFor } from '../../src/hermes/names.ts';
import { KEY_SECRET } from './helpers.ts';

const TEMPLATE = 'bugfinder-template';
const ROTATED = 'example-rotated-key-secret-not-real-0000000';
const NAME = agentNameFor('usr_alice', 'prj_shop');
const OTHER = agentNameFor('usr_bob', 'prj_app');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A Hermes home with a template, and a stand-in for `hermes profile create` that copies it. */
function home() {
  const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-rotate-'));
  dirs.push(hermesHome);
  const profiles = path.join(hermesHome, 'profiles');
  fs.mkdirSync(path.join(profiles, TEMPLATE), { recursive: true });
  fs.writeFileSync(path.join(profiles, TEMPLATE, '.env'), 'SOME_SETTING=kept\n');
  fs.writeFileSync(path.join(profiles, TEMPLATE, 'SOUL.md'), 'template soul\n');
  fs.writeFileSync(path.join(profiles, TEMPLATE, 'config.yaml'), 'platform_toolsets:\n  api_server:\n    - memory\n');
  const runs: string[][] = [];
  const run: HermesRun = async (args) => {
    runs.push(args);
    fs.cpSync(path.join(profiles, args[4] as string), path.join(profiles, args[2] as string), { recursive: true });
    return { code: 0, stdout: 'created', stderr: '' };
  };
  const provisioner = (agentKeySecret: string | null) => createAgentProvisioner({ hermesHome, templateProfile: TEMPLATE, run, agentKeySecret });
  const env = (name: string) => fs.readFileSync(path.join(profiles, name, '.env'), 'utf8');
  const remember = (name: string, note: string) => {
    fs.mkdirSync(path.join(profiles, name, 'memories'), { recursive: true });
    fs.writeFileSync(path.join(profiles, name, 'memories', 'MEMORY.md'), note);
  };
  const memory = (name: string) => fs.readFileSync(path.join(profiles, name, 'memories', 'MEMORY.md'), 'utf8');
  return { profiles, runs, provisioner, env, remember, memory };
}

describe('per-agent key rotation', () => {
  it("brings an existing home's key in line with the current secret on ensure, keeping its memory", async () => {
    const h = home();
    await h.provisioner(KEY_SECRET).ensure(NAME);
    h.remember(NAME, 'the user likes short answers\n');
    expect(h.env(NAME)).toContain(`API_SERVER_KEY=${agentKeyFor(KEY_SECRET, NAME)}`);

    const rotated = h.provisioner(ROTATED);
    expect(await rotated.ensure(NAME)).toEqual({ created: false });
    expect(h.env(NAME)).toBe(`SOME_SETTING=kept\nAPI_SERVER_KEY=${agentKeyFor(ROTATED, NAME)}\n`);
    expect(h.env(NAME)).not.toContain(agentKeyFor(KEY_SECRET, NAME));
    expect(h.memory(NAME)).toBe('the user likes short answers\n');
    expect(h.runs).toHaveLength(1);
    expect(fs.statSync(path.join(h.profiles, NAME, '.env')).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(h.profiles, NAME, '.env.new'))).toBe(false);
  });

  it('updates every marked home at start, and leaves homes that are not agents alone', async () => {
    const h = home();
    const before = h.provisioner(KEY_SECRET);
    await before.ensure(NAME);
    await before.ensure(OTHER);
    h.remember(OTHER, 'kept\n');
    fs.mkdirSync(path.join(h.profiles, 'someone-else'));
    fs.writeFileSync(path.join(h.profiles, 'someone-else', '.env'), 'X=1\n');

    const rotated = h.provisioner(ROTATED);
    expect(await rotated.reconcileAll()).toEqual({ checked: 2, updated: 2, failed: 0 });
    expect(h.env(NAME)).toContain(`API_SERVER_KEY=${agentKeyFor(ROTATED, NAME)}`);
    expect(h.env(OTHER)).toContain(`API_SERVER_KEY=${agentKeyFor(ROTATED, OTHER)}`);
    expect(h.memory(OTHER)).toBe('kept\n');
    expect(fs.readFileSync(path.join(h.profiles, 'someone-else', '.env'), 'utf8')).toBe('X=1\n');
    expect(await rotated.reconcileAll()).toEqual({ checked: 2, updated: 0, failed: 0 });
  });

  it('removes a per-agent key from existing homes when the gateway key is shared again', async () => {
    const h = home();
    await h.provisioner(KEY_SECRET).ensure(NAME);
    await h.provisioner(null).ensure(NAME);
    expect(h.env(NAME)).toBe('SOME_SETTING=kept\n');
  });
});
