import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentNameFor, personalAgentNameFor } from '../../src/hermes/names.ts';
import { MEMORY_READ_BYTES, STATS_MAX_AGENTS, STATS_READ_MS, emptyStats, parseScriptStats, readProfileStats, statsAgentNames, statsReply, statsReplySchema } from '../../src/hermes/stats-read.ts';

const OWN = personalAgentNameFor('usr_alice');
const SHOP = agentNameFor('usr_alice', 'prj_shop');
const BLOG = agentNameFor('usr_alice', 'prj_blog');
const BOBS = personalAgentNameFor('usr_bob');
const MARKER = '.bug-finder-agent';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function profiles(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-stats-read-'));
  dirs.push(dir);
  return dir;
}

/** An agent home as the manager leaves it, with these memory files. */
function agentHome(dir: string, name: string, memory: Record<string, string> = {}, options: { marker?: boolean } = {}): string {
  const home = path.join(dir, name);
  fs.mkdirSync(path.join(home, 'memories'), { recursive: true });
  if (options.marker !== false) fs.writeFileSync(path.join(home, MARKER), '{"version":1}\n');
  for (const [file, text] of Object.entries(memory)) fs.writeFileSync(path.join(home, 'memories', file), text);
  return home;
}

describe('the names of a stats read', () => {
  it('takes one agent name or a list of them', () => {
    expect(statsAgentNames(OWN)).toEqual([OWN]);
    expect(statsAgentNames([OWN, SHOP])).toEqual([OWN, SHOP]);
  });

  it('refuses anything that is not a short list of different agent names', () => {
    const many = Array.from({ length: STATS_MAX_AGENTS + 1 }, (_, i) => `bf-${String(i).padStart(24, '0')}`);
    expect(statsAgentNames(many.slice(0, STATS_MAX_AGENTS))).toHaveLength(STATS_MAX_AGENTS);
    for (const bad of [undefined, null, '', [], many, [OWN, OWN], 'default', 'bugfinder-template', '../etc', `${OWN}/..`, [OWN, '--rm'], [OWN, 7], { agent: OWN }, 'bfu-0123456789abcdef01234567', `${OWN}\n`]) {
      expect(statsAgentNames(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("what the container's read script printed", () => {
  const line = (body: unknown) => `${JSON.stringify(body)}\n`;
  const file = (text: string, truncated = false) => ({ text, truncated });

  it('gives the size and each agent asked about, in the order asked', () => {
    const out = line({
      used_kb: 1520,
      at_least_kb: null,
      agents: {
        [SHOP]: { set_up: true, memory: { 'MEMORY.md': file('shop notes'), 'USER.md': null } },
        [OWN]: { set_up: true, memory: { 'MEMORY.md': file('a\n§\nb'), 'USER.md': file('likes short answers', true) } },
      },
    });
    expect(parseScriptStats(out, [OWN, SHOP, BLOG])).toEqual({
      usedKb: 1520,
      complete: true,
      agents: [
        { name: OWN, setUp: true, memory: { 'MEMORY.md': file('a\n§\nb'), 'USER.md': file('likes short answers', true) } },
        { name: SHOP, setUp: true, memory: { 'MEMORY.md': file('shop notes'), 'USER.md': null } },
        // Not in the answer: reads as not set up, with no memory.
        { name: BLOG, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } },
      ],
    });
  });

  it('keeps apart what is all of the storage, what is part of it, and what was not measured or read', () => {
    const agents = { [OWN]: { set_up: true, memory: { 'MEMORY.md': file('notes'), 'USER.md': null } } };
    const own = [{ name: OWN, setUp: true, memory: { 'MEMORY.md': file('notes'), 'USER.md': null } }];
    expect(parseScriptStats(line({ used_kb: null, at_least_kb: 40, agents }), [OWN])).toEqual({ usedKb: 40, complete: false, agents: own });
    expect(parseScriptStats(line({ used_kb: null, at_least_kb: null, agents }), [OWN])).toEqual({ usedKb: null, complete: false, agents: own });
    expect(parseScriptStats(line({ used_kb: 1520, at_least_kb: null, agents: null }), [OWN])).toEqual({ usedKb: 1520, complete: true, agents: null });
    // Nothing at all was read: no answer.
    expect(parseScriptStats(line({ used_kb: null, at_least_kb: null, agents: null }), [OWN])).toBeNull();
  });

  it('takes the size of an older image, which keeps a failed measurement to itself, for the least there is', () => {
    const out = line({ used_kb: 1520, agents: { [OWN]: { set_up: true, memory: { 'MEMORY.md': file('notes'), 'USER.md': null } } } });
    expect(parseScriptStats(out, [OWN])).toEqual({ usedKb: 1520, complete: false, agents: [{ name: OWN, setUp: true, memory: { 'MEMORY.md': file('notes'), 'USER.md': null } }] });
  });

  it('takes only the last line, and nothing about an agent that was not asked about', () => {
    const out = `a warning some tool printed\n${line({ used_kb: 7, agents: { [BOBS]: { set_up: true, memory: { 'MEMORY.md': file("bob's notes"), 'USER.md': null } }, [OWN]: { set_up: false, memory: { 'MEMORY.md': file('left behind'), 'USER.md': null } } } })}`;
    const read = parseScriptStats(out, [OWN]);
    expect(read?.agents).toEqual([{ name: OWN, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } }]);
    expect(JSON.stringify(read)).not.toContain('bob');
    expect(JSON.stringify(read)).not.toContain('left behind');
  });

  it('keeps control characters out of what reaches a page', () => {
    const out = line({ used_kb: 1, agents: { [OWN]: { set_up: true, memory: { 'MEMORY.md': file('one\ttab\nline\u0000\u001b[31m\u007f'), 'USER.md': null } } } });
    expect(parseScriptStats(out, [OWN])?.agents?.[0]?.memory['MEMORY.md']?.text).toBe('one\ttab\nline\ufffd\ufffd[31m\ufffd');
  });

  it('reads anything else as no answer', () => {
    const good = { used_kb: 1, agents: { [OWN]: { set_up: true, memory: { 'MEMORY.md': null, 'USER.md': null } } } };
    for (const out of [
      '',
      'not json',
      line({ error: 'invalid_name' }),
      line([good]),
      line({ ...good, used_kb: -1 }),
      line({ ...good, used_kb: 1.5 }),
      line({ ...good, used_kb: '1' }),
      line({ ...good, used_kb: null, at_least_kb: 'some' }),
      line({ used_kb: 1 }),
      line({ used_kb: 1, agents: { [OWN]: { set_up: 'yes', memory: { 'MEMORY.md': null, 'USER.md': null } } } }),
      line({ used_kb: 1, agents: { [OWN]: { set_up: true, memory: { 'MEMORY.md': 'plain text' } } } }),
      line({ used_kb: 1, agents: { [OWN]: { set_up: true, memory: { 'MEMORY.md': file('x'.repeat(MEMORY_READ_BYTES * 4 + 1)), 'USER.md': null } } } }),
    ]) {
      expect(parseScriptStats(out, [OWN]), out.slice(0, 60)).toBeNull();
    }
  });

  it('is not fooled by an agent named like something every object has', () => {
    const out = line({ used_kb: 1, agents: {} });
    expect(parseScriptStats(out, ['constructor', '__proto__'])?.agents?.map((a) => a.setUp)).toEqual([false, false]);
  });
});

describe('reading agent homes without containers', () => {
  it('reads the memory of the agents named and adds up the size of their homes', async () => {
    const dir = profiles();
    agentHome(dir, OWN, { 'MEMORY.md': 'first\n§\nsecond', 'USER.md': 'likes short answers' });
    agentHome(dir, SHOP, { 'MEMORY.md': 'shop notes' });
    fs.writeFileSync(path.join(dir, SHOP, 'state.db'), Buffer.alloc(200_000, 1));
    agentHome(dir, BOBS, { 'MEMORY.md': "bob's notes" });

    const read = await readProfileStats(dir, [OWN, SHOP, BLOG]);
    expect(read.agents).toEqual([
      { name: OWN, setUp: true, memory: { 'MEMORY.md': { text: 'first\n§\nsecond', truncated: false }, 'USER.md': { text: 'likes short answers', truncated: false } } },
      { name: SHOP, setUp: true, memory: { 'MEMORY.md': { text: 'shop notes', truncated: false }, 'USER.md': null } },
      { name: BLOG, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } },
    ]);
    // The 200 KB file is in the sum; nobody else's home is.
    expect(read.complete).toBe(true);
    expect(read.usedKb).toBeGreaterThanOrEqual(196);
    expect(read.usedKb).toBeLessThan(400);
    expect(JSON.stringify(read)).not.toContain('bob');
    expect(await readProfileStats(dir, [BLOG])).toEqual(emptyStats([BLOG]));
  });

  it('shows no memory of a home that was never finished, but counts what it holds', async () => {
    const dir = profiles();
    agentHome(dir, OWN, { 'MEMORY.md': "the template's memory, copied along" }, { marker: false });
    const read = await readProfileStats(dir, [OWN]);
    expect(read.agents?.[0]).toEqual({ name: OWN, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } });
    expect(read.usedKb).toBeGreaterThan(0);
  });

  it('says so when a folder could not be listed, and still reads the memory', async () => {
    const dir = profiles();
    const own = agentHome(dir, OWN, { 'MEMORY.md': 'notes' });
    const closed = path.join(own, 'closed');
    fs.mkdirSync(closed);
    fs.writeFileSync(path.join(closed, 'big.db'), Buffer.alloc(300_000, 1));
    const list = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((target: string) => {
      if (target === closed) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return list(target);
    }) as typeof fs.readdirSync);
    const read = await readProfileStats(dir, [OWN]);
    expect(read.complete).toBe(false);
    expect(read.usedKb).toBeGreaterThan(0);
    expect(read.usedKb).toBeLessThan(200);
    expect(read.agents?.[0]?.memory['MEMORY.md']?.text).toBe('notes');
  });

  it('says so when there is too much to count, and still reads the memory', async () => {
    const dir = profiles();
    const own = agentHome(dir, OWN, { 'MEMORY.md': 'notes' });
    const list = fs.readdirSync;
    const look = fs.lstatSync;
    const file = look(path.join(own, 'memories', 'MEMORY.md'));
    const names = Array.from({ length: 500_001 }, (_, i) => `f${i}`);
    vi.spyOn(fs, 'readdirSync').mockImplementation(((target: string) => (target === own ? names : list(target))) as typeof fs.readdirSync);
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: string, options: fs.StatSyncOptions) => (/\/f\d+$/.test(target) ? file : look(target, options))) as typeof fs.lstatSync);
    const read = await readProfileStats(dir, [OWN]);
    expect([read.complete, read.agents?.[0]?.memory['MEMORY.md']?.text]).toEqual([false, 'notes']);
    expect(read.usedKb).toBeGreaterThan(0);
  });

  it('stops adding up when the time of a read is over or nobody waits for it, and does not call that all', async () => {
    const dir = profiles();
    const own = agentHome(dir, OWN, { 'MEMORY.md': 'notes' });
    for (let i = 0; i < 20; i += 1) fs.writeFileSync(path.join(own, `f${i}`), Buffer.alloc(8192, 1));
    const whole = await readProfileStats(dir, [OWN]);
    expect(whole.complete).toBe(true);

    let looks = 0;
    const late = await readProfileStats(dir, [OWN], undefined, () => ((looks += 1) <= 10 ? 0 : STATS_READ_MS - 1000));
    expect([late.complete, late.agents?.[0]?.memory['MEMORY.md']?.text]).toEqual([false, 'notes']);
    expect(late.usedKb).toBeGreaterThan(0);
    expect(late.usedKb).toBeLessThan(whole.usedKb!);

    expect(await readProfileStats(dir, [OWN], AbortSignal.abort())).toMatchObject({ usedKb: 0, complete: false });
  });

  it('lets the manager do other work while it adds up', async () => {
    const dir = profiles();
    const own = agentHome(dir, OWN, { 'MEMORY.md': 'notes' });
    for (let i = 0; i < 250; i += 1) fs.writeFileSync(path.join(own, `f${i}`), '');
    let turns = 0;
    let done = false;
    const other = () => {
      if (done) return;
      turns += 1;
      setImmediate(other);
    };
    setImmediate(other);
    await readProfileStats(dir, [OWN]);
    done = true;
    expect(turns).toBeGreaterThanOrEqual(2);
  });

  it('says that the memory could not be read, not that there is none, and still gives the size', async () => {
    const dir = profiles();
    const own = agentHome(dir, OWN, { 'MEMORY.md': 'notes' });
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: string, flags: number) => {
      if (target === path.join(own, 'memories', 'MEMORY.md')) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      return open(target, flags);
    }) as typeof fs.openSync);
    const read = await readProfileStats(dir, [OWN]);
    expect(read.agents).toBeNull();
    expect([read.complete, (read.usedKb ?? 0) > 0]).toEqual([true, true]);
  });

  it('does not take a missing folder of agent homes for a user without agents', async () => {
    const dir = profiles();
    await expect(readProfileStats(path.join(dir, 'not-mounted'), [OWN])).rejects.toThrow(/not there/);
  });

  it('cuts a file that is longer than what a read takes, and says so', async () => {
    const dir = profiles();
    agentHome(dir, OWN, { 'MEMORY.md': 'x'.repeat(MEMORY_READ_BYTES + 500), 'USER.md': 'y'.repeat(MEMORY_READ_BYTES) });
    const [agent] = (await readProfileStats(dir, [OWN])).agents ?? [];
    expect(agent?.memory['MEMORY.md']).toEqual({ text: 'x'.repeat(MEMORY_READ_BYTES), truncated: true });
    expect(agent?.memory['USER.md']).toEqual({ text: 'y'.repeat(MEMORY_READ_BYTES), truncated: false });
  });

  it('never follows a link: not in the place of a memory file, of the memories folder, or of the home', async () => {
    const dir = profiles();
    const secret = path.join(dir, 'secret.txt');
    fs.writeFileSync(secret, 'the gateway key');
    const elsewhere = agentHome(dir, BOBS, { 'MEMORY.md': "bob's notes", 'USER.md': 'about bob' });

    // A link where a memory file should be.
    const own = agentHome(dir, OWN, { 'USER.md': 'about alice' });
    fs.symlinkSync(secret, path.join(own, 'memories', 'MEMORY.md'));
    // A link where the memories folder should be.
    const shop = path.join(dir, SHOP);
    fs.mkdirSync(shop);
    fs.writeFileSync(path.join(shop, MARKER), '{}\n');
    fs.symlinkSync(path.join(elsewhere, 'memories'), path.join(shop, 'memories'));
    // A link where the home should be.
    fs.symlinkSync(elsewhere, path.join(dir, BLOG));

    const read = await readProfileStats(dir, [OWN, SHOP, BLOG]);
    expect(read.agents).toEqual([
      { name: OWN, setUp: true, memory: { 'MEMORY.md': null, 'USER.md': { text: 'about alice', truncated: false } } },
      { name: SHOP, setUp: true, memory: { 'MEMORY.md': null, 'USER.md': null } },
      { name: BLOG, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } },
    ]);
    expect(JSON.stringify(read)).not.toMatch(/gateway key|bob/);
  });

  it('reads a folder or a pipe in the place of a memory file as no file, without waiting on it', async () => {
    const dir = profiles();
    const own = agentHome(dir, OWN);
    fs.mkdirSync(path.join(own, 'memories', 'MEMORY.md'));
    const [agent] = (await readProfileStats(dir, [OWN])).agents ?? [];
    expect(agent?.memory).toEqual({ 'MEMORY.md': null, 'USER.md': null });
  });

  it('ignores a name that is not an agent name, whatever is on the disk under it', async () => {
    const dir = profiles();
    fs.mkdirSync(path.join(dir, 'bugfinder-template', 'memories'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bugfinder-template', MARKER), '{}');
    fs.writeFileSync(path.join(dir, 'bugfinder-template', 'memories', 'MEMORY.md'), 'template memory');
    expect(await readProfileStats(dir, ['bugfinder-template', '..'])).toEqual({ usedKb: 0, complete: true, agents: [
      { name: 'bugfinder-template', setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } },
      { name: '..', setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } },
    ] });
  });
});

describe('a stats read on the wire', () => {
  const agents = [{ name: OWN, setUp: true, memory: { 'MEMORY.md': { text: 'notes', truncated: false }, 'USER.md': null } }];

  it('goes out in a shape the website accepts back', () => {
    const reply = statsReply('containers', { usedKb: 1520, complete: true, agents }, 3072, '2026-12-22T14:00:00.000Z');
    expect(reply).toEqual({
      isolation: 'containers',
      storage: { used_kb: 1520, at_least_kb: null, cap_mb: 3072, measured_at: '2026-12-22T14:00:00.000Z' },
      agents: [{ name: OWN, set_up: true, memory: { 'MEMORY.md': { text: 'notes', truncated: false }, 'USER.md': null } }],
    });
    expect(statsReplySchema.parse(JSON.parse(JSON.stringify(reply)))).toEqual(reply);
    expect(statsReplySchema.parse(statsReply('profiles', emptyStats([OWN]), null, '2026-12-22T14:00:00.000Z')).storage.cap_mb).toBeNull();
  });

  it('never carries a part under the name of the whole, where an older website would take it for that', () => {
    const wire = (read: Parameters<typeof statsReply>[1]) => {
      const reply = statsReply('containers', read, 3072, '2026-12-22T14:00:00.000Z');
      expect(statsReplySchema.parse(JSON.parse(JSON.stringify(reply)))).toEqual(reply);
      return [reply.storage.used_kb, reply.storage.at_least_kb, reply.agents === null];
    };
    expect(wire({ usedKb: 40, complete: false, agents })).toEqual([null, 40, false]);
    expect(wire({ usedKb: null, complete: false, agents })).toEqual([null, null, false]);
    expect(wire({ usedKb: 1520, complete: true, agents: null })).toEqual([1520, null, true]);
  });
});
