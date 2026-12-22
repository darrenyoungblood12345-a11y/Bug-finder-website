import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentNameFor, personalAgentNameFor } from '../../src/hermes/names.ts';
import { MEMORY_READ_BYTES, STATS_MAX_AGENTS, parseScriptStats } from '../../src/hermes/stats-read.ts';

/**
 * The script the agent image carries for the stats page, run here as it is run in a container
 * (python -I), on a folder that stands in for a user's storage. Needs Python 3 with PyYAML, as
 * the image has; without them these tests are skipped.
 */
const SCRIPT = path.resolve(import.meta.dirname, '../../deploy/hermes/container/read_stats.py');
const python = (() => {
  try {
    execFileSync('python3', ['-I', '-c', 'import yaml'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const OWN = personalAgentNameFor('usr_alice');
const SHOP = agentNameFor('usr_alice', 'prj_shop');
const BLOG = agentNameFor('usr_alice', 'prj_blog');
const MARKER = '.bug-finder-agent';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A user's storage: the folder that is /data in a container, with Hermes' home in it. */
function storage() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-read-stats-'));
  dirs.push(data);
  const profiles = path.join(data, 'hermes', 'profiles');
  fs.mkdirSync(profiles, { recursive: true });
  const agent = (name: string, memory: Record<string, string | Buffer> = {}, marker = true) => {
    const home = path.join(profiles, name);
    fs.mkdirSync(path.join(home, 'memories'), { recursive: true });
    if (marker) fs.writeFileSync(path.join(home, MARKER), '{"version":2}\n');
    for (const [file, text] of Object.entries(memory)) fs.writeFileSync(path.join(home, 'memories', file), text);
    return home;
  };
  const run = (...names: string[]) => spawnSync('python3', ['-I', '-B', SCRIPT, ...names], { env: { PATH: process.env.PATH ?? '', HERMES_HOME: path.join(data, 'hermes') }, encoding: 'utf8', timeout: 30_000 });
  return { data, profiles, agent, run };
}

describe.skipIf(!python)("the container's read script for the stats page", () => {
  it("prints the size of the storage and the memory of the agents named, in the shape the manager checks", () => {
    const s = storage();
    s.agent(OWN, { 'MEMORY.md': 'first\n§\nsecond', 'USER.md': 'likes short answers' });
    s.agent(SHOP, { 'MEMORY.md': 'shop notes' });
    fs.writeFileSync(path.join(s.data, 'hermes', 'state.db'), Buffer.alloc(300_000, 1));

    const done = s.run(OWN, SHOP, BLOG);
    expect(done.status, done.stderr).toBe(0);
    const read = parseScriptStats(done.stdout, [OWN, SHOP, BLOG]);
    expect(read?.agents).toEqual([
      { name: OWN, setUp: true, memory: { 'MEMORY.md': { text: 'first\n§\nsecond', truncated: false }, 'USER.md': { text: 'likes short answers', truncated: false } } },
      { name: SHOP, setUp: true, memory: { 'MEMORY.md': { text: 'shop notes', truncated: false }, 'USER.md': null } },
      { name: BLOG, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } },
    ]);
    // The whole storage is measured, as the cap measures it: the 300 KB beside the agents is in it.
    expect(read?.usedKb).toBeGreaterThanOrEqual(292);
    expect(read?.usedKb).toBeLessThan(1000);
  });

  it('changes nothing in the storage', () => {
    const s = storage();
    s.agent(OWN, { 'MEMORY.md': 'notes' });
    const listing = () => execFileSync('find', [s.data, '-printf', '%p %s %T@\n'], { encoding: 'utf8' });
    const before = listing();
    expect(s.run(OWN, SHOP).status).toBe(0);
    expect(listing()).toBe(before);
  });

  it('cuts a long file, replaces what is not text, and shows no memory of a home that is not set up', () => {
    const s = storage();
    s.agent(OWN, { 'MEMORY.md': 'x'.repeat(MEMORY_READ_BYTES + 100), 'USER.md': Buffer.from([0x61, 0x00, 0x1b, 0xff, 0x0a, 0x62]) });
    s.agent(SHOP, { 'MEMORY.md': 'left by a creation that was cut short' }, false);
    const read = parseScriptStats(s.run(OWN, SHOP).stdout, [OWN, SHOP]);
    expect(read?.agents[0]?.memory['MEMORY.md']).toEqual({ text: 'x'.repeat(MEMORY_READ_BYTES), truncated: true });
    expect(read?.agents[0]?.memory['USER.md']).toEqual({ text: 'a\ufffd\ufffd\ufffd\nb', truncated: false });
    expect(read?.agents[1]).toEqual({ name: SHOP, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } });
  });

  it('follows no link, wherever it is put', () => {
    const s = storage();
    const secret = path.join(s.data, 'secret.txt');
    fs.writeFileSync(secret, 'the container key');
    const other = s.agent(BLOG, { 'MEMORY.md': 'blog notes' });
    const own = s.agent(OWN);
    fs.symlinkSync(secret, path.join(own, 'memories', 'MEMORY.md'));
    fs.symlinkSync('/proc/self/environ', path.join(own, 'memories', 'USER.md'));
    const shop = path.join(s.profiles, SHOP);
    fs.mkdirSync(shop);
    fs.writeFileSync(path.join(shop, MARKER), '{}\n');
    fs.symlinkSync(path.join(other, 'memories'), path.join(shop, 'memories'));

    const done = s.run(OWN, SHOP);
    expect(done.status, done.stderr).toBe(0);
    expect(parseScriptStats(done.stdout, [OWN, SHOP])?.agents).toEqual([
      { name: OWN, setUp: true, memory: { 'MEMORY.md': null, 'USER.md': null } },
      { name: SHOP, setUp: true, memory: { 'MEMORY.md': null, 'USER.md': null } },
    ]);
    expect(done.stdout).not.toMatch(/container key|blog notes|HERMES_HOME/);
  });

  it('does not wait on a pipe put in the place of a memory file', () => {
    const s = storage();
    const own = s.agent(OWN);
    execFileSync('mkfifo', [path.join(own, 'memories', 'MEMORY.md')]);
    const done = s.run(OWN);
    expect(done.status, done.stderr).toBe(0);
    expect(parseScriptStats(done.stdout, [OWN])?.agents[0]?.memory['MEMORY.md']).toBeNull();
  });

  it('refuses names that are not agent names, no names, and too many', () => {
    const s = storage();
    const many = Array.from({ length: STATS_MAX_AGENTS + 1 }, (_, i) => `bf-${String(i).padStart(24, '0')}`);
    for (const names of [[], ['..'], [OWN, '../../etc'], ['default'], many]) {
      const done = s.run(...names);
      expect(done.status, names.join(' ')).toBe(3);
      expect(JSON.parse(done.stdout.trim())).toEqual({ error: 'invalid_name' });
      expect(parseScriptStats(done.stdout, [OWN])).toBeNull();
    }
  });
});
