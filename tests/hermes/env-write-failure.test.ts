import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentProvisioner } from '../../src/hermes/manager.ts';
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
