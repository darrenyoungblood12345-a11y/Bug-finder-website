import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContainerError } from '../../src/hermes/containers.ts';
import type { ContainerProvisioner } from '../../src/hermes/containers.ts';
import { AGENT_MARKER_FILE, MANAGER_ROUTES, createAgentProvisioner, createManagerServer } from '../../src/hermes/manager.ts';
import { agentNameFor, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { STATS_MAX_AGENTS, emptyStats, statsReplySchema } from '../../src/hermes/stats-read.ts';
import { MANAGER_SECRET } from './helpers.ts';

const ALICE = userContainerNameFor('usr_alice');
const OWN = personalAgentNameFor('usr_alice');
const SHOP = agentNameFor('usr_alice', 'prj_shop');
const BOBS = personalAgentNameFor('usr_bob');
const auth = { authorization: `Bearer ${MANAGER_SECRET}` };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A manager that keeps agents as profiles, over a Hermes home with these agents in it. */
function profilesManager(agents: Record<string, Record<string, string>> = {}) {
  const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-manager-stats-'));
  dirs.push(hermesHome);
  const profiles = path.join(hermesHome, 'profiles');
  fs.mkdirSync(profiles, { recursive: true });
  for (const [name, memory] of Object.entries(agents)) {
    fs.mkdirSync(path.join(profiles, name, 'memories'), { recursive: true });
    fs.writeFileSync(path.join(profiles, name, AGENT_MARKER_FILE), '{"version":1}\n');
    for (const [file, text] of Object.entries(memory)) fs.writeFileSync(path.join(profiles, name, 'memories', file), text);
  }
  const runs: string[][] = [];
  const provisioner = createAgentProvisioner({ hermesHome, templateProfile: 'bugfinder-template', run: async (args) => (runs.push(args), { code: 1, stdout: '', stderr: 'not expected' }) });
  const errors: string[] = [];
  return { app: createManagerServer({ provisioner, sharedSecret: MANAGER_SECRET, onError: (m) => errors.push(m) }), profiles, runs, errors, hermesHome };
}

function containersManager(readStats: ContainerProvisioner['readStats']) {
  const asked: Array<[string, string[]]> = [];
  const refuse = async () => {
    throw new Error('a stats read must not do this');
  };
  const containers: ContainerProvisioner = {
    start: async () => undefined,
    ensure: refuse,
    isSetUp: () => false,
    health: async () => ({ ok: true, problem: null }),
    sweep: refuse,
    importMemory: refuse,
    readStats: (container, agents, caller) => (asked.push([container, agents]), readStats(container, agents, caller)),
    running: () => [],
    stop: async () => undefined,
  };
  const errors: string[] = [];
  return { app: createManagerServer({ containers, sharedSecret: MANAGER_SECRET, onError: (m) => errors.push(m) }), asked, errors };
}

describe('agent manager: the stats read for agents kept as profiles', () => {
  it('needs the shared secret', async () => {
    const { app } = profilesManager({ [OWN]: { 'MEMORY.md': 'notes' } });
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: MANAGER_SECRET }]) {
      const res = await app.inject({ method: 'GET', url: MANAGER_ROUTES.stats([OWN]), headers });
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('notes');
    }
  });

  it('answers with the size of the homes named and their memory, with no cap, and changes nothing', async () => {
    const { app, profiles, runs } = profilesManager({ [OWN]: { 'MEMORY.md': 'first\n§\nsecond', 'USER.md': 'likes short answers' }, [BOBS]: { 'MEMORY.md': "bob's notes" } });
    const listing = () => fs.readdirSync(profiles, { recursive: true }).sort().join('\n');
    const before = listing();
    const res = await app.inject({ method: 'GET', url: MANAGER_ROUTES.stats([OWN, SHOP]), headers: auth });
    expect(res.statusCode).toBe(200);
    const reply = statsReplySchema.parse(res.json());
    expect(reply.isolation).toBe('profiles');
    expect(reply.storage.cap_mb).toBeNull();
    expect(reply.storage.used_kb).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(reply.storage.measured_at))).toBe(false);
    expect(reply.agents).toEqual([
      { name: OWN, set_up: true, memory: { 'MEMORY.md': { text: 'first\n§\nsecond', truncated: false }, 'USER.md': { text: 'likes short answers', truncated: false } } },
      { name: SHOP, set_up: false, memory: { 'MEMORY.md': null, 'USER.md': null } },
    ]);
    expect(res.body).not.toContain('bob');
    // Nothing was created for the agent that does not exist, and no command was run.
    expect(listing()).toBe(before);
    expect(runs).toEqual([]);
  });

  it('refuses anything but a short list of different agent names', async () => {
    const { app } = profilesManager({ [OWN]: {} });
    const many = Array.from({ length: STATS_MAX_AGENTS + 1 }, (_, i) => `bf-${String(i).padStart(24, '0')}`);
    for (const url of [
      '/v1/stats',
      '/v1/stats?agent=',
      '/v1/stats?agent=default',
      '/v1/stats?agent=bugfinder-template',
      `/v1/stats?agent=${OWN}&agent=${OWN}`,
      `/v1/stats?agent=${OWN}&agent=..%2F..%2Fetc`,
      `/v1/stats?agent[]=${OWN}`,
      `/v1/stats?agent[name]=${OWN}`,
      MANAGER_ROUTES.stats(many),
    ]) {
      const res = await app.inject({ method: 'GET', url, headers: auth });
      expect([url, res.statusCode, res.json().error?.code]).toEqual([url, 400, 'invalid_name']);
    }
  });

  it('only reads: there is no way to write through it', async () => {
    const { app } = profilesManager({ [OWN]: { 'MEMORY.md': 'notes' } });
    for (const method of ['PUT', 'POST', 'PATCH', 'DELETE'] as const) {
      const res = await app.inject({ method, url: MANAGER_ROUTES.stats([OWN]), headers: auth, payload: { 'MEMORY.md': 'changed' } });
      expect(res.statusCode, method).toBe(404);
    }
  });

  it('says so, and nothing about the host, when the homes cannot be read', async () => {
    const { app, profiles, errors } = profilesManager({ [OWN]: {} });
    // More entries than a read looks at.
    const provisioner = { templatePresent: () => true, ensure: async () => ({ created: false }), reconcileAll: async () => ({ checked: 0, updated: 0, failed: 0 }), readStats: async () => { throw new Error(`EACCES: ${profiles}`); } };
    const broken = createManagerServer({ provisioner, sharedSecret: MANAGER_SECRET, onError: (m) => errors.push(m) });
    const res = await broken.inject({ method: 'GET', url: MANAGER_ROUTES.stats([OWN]), headers: auth });
    expect([res.statusCode, res.json()]).toEqual([503, { error: { code: 'read_failed', message: 'The agent homes could not be read.' } }]);
    expect(res.body).not.toContain(profiles);
    expect(errors).toEqual([`stats: the agent homes could not be read: EACCES: ${profiles}`]);
    await app.close();
  });

  it('hands the read a signal that its caller is gone, and does not log one that was given up as incomplete', async () => {
    const errors: string[] = [];
    let left: () => void = () => undefined;
    let arrived: () => void = () => undefined;
    const provisioner = {
      templatePresent: () => true,
      ensure: async () => ({ created: false }),
      reconcileAll: async () => ({ checked: 0, updated: 0, failed: 0 }),
      readStats: async (names: string[], caller?: AbortSignal) => {
        arrived();
        await new Promise<void>((resolve) => caller!.addEventListener('abort', () => resolve()));
        setImmediate(() => left());
        return { ...emptyStats(names), complete: false };
      },
    };
    const app = createManagerServer({ provisioner, sharedSecret: MANAGER_SECRET, onError: (m) => errors.push(m) });
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const page = new AbortController();
      const under = new Promise<void>((resolve) => (arrived = resolve));
      const over = new Promise<void>((resolve) => (left = resolve));
      const waiting = fetch(`${base}${MANAGER_ROUTES.stats([OWN])}`, { headers: auth, signal: page.signal }).catch(() => 'gave up');
      await under;
      page.abort();
      expect(await waiting).toBe('gave up');
      await over;
      expect(errors).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('refuses the read of a user container: this manager keeps agents the other way', async () => {
    const { app } = profilesManager({ [OWN]: {} });
    const res = await app.inject({ method: 'GET', url: MANAGER_ROUTES.userStats(ALICE, [OWN]), headers: auth });
    expect([res.statusCode, res.json().error.code]).toEqual([409, 'wrong_isolation']);
  });
});

describe('agent manager: the stats read with one container per user', () => {
  it('needs the shared secret', async () => {
    const { app, asked } = containersManager(async (_c, agents) => ({ read: emptyStats(agents), measuredAt: 0, capMb: 3072 }));
    for (const headers of [{}, { authorization: 'Bearer wrong' }]) expect((await app.inject({ method: 'GET', url: MANAGER_ROUTES.userStats(ALICE, [OWN]), headers })).statusCode).toBe(401);
    expect(asked).toEqual([]);
  });

  it("answers with the user's storage against its cap and the memory of the agents named", async () => {
    const { app, asked } = containersManager(async (_c, agents) => ({
      read: { usedKb: 1520, complete: true, agents: agents.map((name) => ({ name, setUp: name === OWN, memory: { 'MEMORY.md': name === OWN ? { text: 'notes', truncated: false } : null, 'USER.md': null } })) },
      measuredAt: Date.parse('2026-12-22T14:00:00.000Z'),
      capMb: 3072,
    }));
    const res = await app.inject({ method: 'GET', url: MANAGER_ROUTES.userStats(ALICE, [OWN, SHOP]), headers: auth });
    expect(res.statusCode).toBe(200);
    expect(statsReplySchema.parse(res.json())).toEqual({
      isolation: 'containers',
      storage: { used_kb: 1520, at_least_kb: null, cap_mb: 3072, measured_at: '2026-12-22T14:00:00.000Z' },
      agents: [
        { name: OWN, set_up: true, memory: { 'MEMORY.md': { text: 'notes', truncated: false }, 'USER.md': null } },
        { name: SHOP, set_up: false, memory: { 'MEMORY.md': null, 'USER.md': null } },
      ],
    });
    expect(asked).toEqual([[ALICE, [OWN, SHOP]]]);
  });

  it('refuses names of the wrong shape before anything is asked of Docker', async () => {
    const { app, asked } = containersManager(async (_c, agents) => ({ read: emptyStats(agents), measuredAt: 0, capMb: 3072 }));
    for (const url of [
      `/v1/users/${ALICE}/stats`,
      `/v1/users/${ALICE}/stats?agent=${ALICE}`,
      `/v1/users/${OWN}/stats?agent=${OWN}`,
      `/v1/users/bftest-door/stats?agent=${OWN}`,
      `/v1/users/${ALICE}/stats?agent=${OWN}&agent=--privileged`,
      `/v1/users/${encodeURIComponent(`${ALICE} --rm`)}/stats?agent=${OWN}`,
    ]) {
      const res = await app.inject({ method: 'GET', url, headers: auth });
      expect([url, res.statusCode, res.json().error?.code]).toEqual([url, 400, 'invalid_name']);
    }
    expect(asked).toEqual([]);
  });

  it('passes on why a read was not possible, and hides anything unexpected', async () => {
    const failing = (error: unknown) => containersManager(async () => Promise.reject(error));
    const missing = failing(new ContainerError('storage_missing', 'The folder for the storage of the agents is not there.'));
    expect((await missing.app.inject({ method: 'GET', url: MANAGER_ROUTES.userStats(ALICE, [OWN]), headers: auth })).json()).toEqual({ error: { code: 'storage_missing', message: 'The folder for the storage of the agents is not there.' } });
    const failed = failing(new ContainerError('read_failed', 'The storage of this user could not be read.'));
    const res = await failed.app.inject({ method: 'GET', url: MANAGER_ROUTES.userStats(ALICE, [OWN]), headers: auth });
    expect([res.statusCode, res.json().error.code]).toEqual([503, 'read_failed']);
    const odd = failing(new Error('spawn docker ENOENT /usr/local/secret'));
    const hidden = await odd.app.inject({ method: 'GET', url: MANAGER_ROUTES.userStats(ALICE, [OWN]), headers: auth });
    expect([hidden.statusCode, hidden.json()]).toEqual([500, { error: { code: 'internal', message: 'Internal error.' } }]);
    expect(odd.errors).toEqual([`stats of ${ALICE}: could not be read: spawn docker ENOENT /usr/local/secret`]);
  });

  it('tells the read when the connection of its caller closes, and not before', async () => {
    const signals: AbortSignal[] = [];
    let asked: () => void = () => undefined;
    const { app } = containersManager((_c, agents, caller) => {
      signals.push(caller!);
      asked();
      return new Promise((resolve) => {
        if (signals.length === 1) return resolve({ read: emptyStats(agents), measuredAt: 0, capMb: 3072 });
        caller!.addEventListener('abort', () => resolve({ read: emptyStats(agents), measuredAt: 0, capMb: 3072 }));
      });
    });
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      expect((await fetch(`${base}${MANAGER_ROUTES.userStats(ALICE, [OWN])}`, { headers: auth })).status).toBe(200);
      const page = new AbortController();
      const arrived = new Promise<void>((resolve) => (asked = resolve));
      const waiting = fetch(`${base}${MANAGER_ROUTES.userStats(ALICE, [OWN])}`, { headers: auth, signal: page.signal }).then(() => 'answered', () => 'gave up');
      await arrived;
      expect(signals[1]!.aborted).toBe(false);
      page.abort();
      expect(await waiting).toBe('gave up');
      await new Promise<void>((resolve) => (signals[1]!.aborted ? resolve() : signals[1]!.addEventListener('abort', () => resolve())));
    } finally {
      await app.close();
    }
  });

  it('refuses the read of profiles: this manager keeps agents the other way', async () => {
    const { app, asked } = containersManager(async (_c, agents) => ({ read: emptyStats(agents), measuredAt: 0, capMb: 3072 }));
    const res = await app.inject({ method: 'GET', url: MANAGER_ROUTES.stats([OWN]), headers: auth });
    expect([res.statusCode, res.json().error.code]).toEqual([409, 'wrong_isolation']);
    expect(asked).toEqual([]);
  });
});
