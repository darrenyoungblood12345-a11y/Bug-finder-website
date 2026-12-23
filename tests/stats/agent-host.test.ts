import { describe, expect, it } from 'vitest';
import type { AgentMemoryStat, StatData, StorageStat } from '../../src/core/ports.ts';
import type { Project, User } from '../../src/core/types.ts';
import { agentNameFor, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { STATS_MAX_AGENTS } from '../../src/hermes/stats-read.ts';
import { HOST_DOWN_TEXT, MEMORY_LIMITS, MEMORY_NOT_READ_TEXT, NO_AGENTS_FIXTURE_TEXT, NO_AGENTS_TEXT, STORAGE_NOT_MEASURED_TEXT, createAgentHostStats, memoryFile } from '../../src/stats/agent-host.ts';
import { StatUnavailableError } from '../../src/stats/index.ts';
import { MANAGER, MANAGER_SECRET, hermesConfig, json } from '../hermes/helpers.ts';

const ALICE: User = { id: 'usr_alice0000', githubUserId: 1, login: 'alice', displayName: 'Alice', isFixture: false, createdAt: '2026-12-19T12:00:00.000Z' };
const BOB: User = { ...ALICE, id: 'usr_bob00000', githubUserId: 2, login: 'bob' };
const project = (id: string, userId: string, repoFullName: string): Project => ({ id, userId, mode: 'live', repoId: 1, repoFullName, installationId: 1, defaultBranch: 'main', accessState: 'ok' as Project['accessState'], accessCheckedAt: null, createdAt: '2026-12-19T12:00:00.000Z' });
const SHOP = project('prj_shop0000', ALICE.id, 'alice/shop');
const NOTES = project('prj_notes000', ALICE.id, 'alice/notes');

interface Seen {
  url: URL;
  init: RequestInit;
}

const none = { 'MEMORY.md': null, 'USER.md': null };
const agent = (name: string, memory: Record<string, { text: string; truncated: boolean } | null> | null) => ({ name, set_up: memory !== null, memory: { ...none, ...(memory ?? {}) } });
const reply = (isolation: 'profiles' | 'containers', agents: unknown[], storage: Record<string, unknown> = {}) => ({
  isolation,
  storage: { used_kb: 2048, at_least_kb: null, cap_mb: isolation === 'containers' ? 3072 : null, measured_at: '2026-12-22T14:00:00.000Z', ...storage },
  agents,
});

function setup(options: { isolation?: 'profiles' | 'containers'; mode?: 'live' | 'fixture'; projects?: Record<string, Project[]>; answer?: (seen: Seen) => Response | Promise<Response>; hermes?: Parameters<typeof hermesConfig>[0]; timeoutMs?: number } = {}) {
  const isolation = options.isolation ?? 'containers';
  const seen: Seen[] = [];
  const warnings: string[] = [];
  const time = { t: 1_000_000 };
  const listed: Array<[string, string]> = [];
  const projects = options.projects ?? { [ALICE.id]: [SHOP, NOTES] };
  const sources = createAgentHostStats({
    hermes: hermesConfig({ isolation, ...options.hermes }),
    store: { listProjects: (userId, mode) => (listed.push([userId, mode]), projects[userId] ?? []) },
    mode: options.mode ?? 'live',
    fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
      const call = { url: new URL(String(input)), init };
      seen.push(call);
      if (options.answer) return options.answer(call);
      const names = call.url.searchParams.getAll('agent');
      return json(reply(isolation, names.map((name) => agent(name, null))));
    }) as typeof fetch,
    logger: { warn: (m) => warnings.push(m) },
    now: () => time.t,
    timeoutMs: options.timeoutMs,
  });
  const memory = async (user: User) => ((await sources.memory.load(user)) as Extract<StatData, { kind: 'memory' }>).memory;
  const storage = async (user: User) => ((await sources.storage.load(user)) as Extract<StatData, { kind: 'storage' }>).storage;
  return { sources, seen, warnings, time, listed, memory, storage };
}

const unavailable = (promise: Promise<unknown>) =>
  promise.then(
    () => 'loaded',
    (error: unknown) => (error instanceof StatUnavailableError ? error.message : `not a StatUnavailableError: ${String(error)}`),
  );

describe('memory file, as Hermes reads it', () => {
  it('splits on the line with the section sign, trims, drops empty entries and counts what is stored', () => {
    const file = memoryFile('notes', { text: '  first entry \n§\n\n§\nsecond\nwith a line\n§\n', truncated: false });
    expect(file).toEqual({ id: 'notes', entries: ['first entry', 'second\nwith a line'], characters: 'first entry\n§\nsecond\nwith a line'.length, limit: MEMORY_LIMITS.notes, truncated: false });
  });

  it('counts characters, not bytes or UTF-16 units', () => {
    expect(memoryFile('user', { text: 'héllo 👋', truncated: true })).toEqual({ id: 'user', entries: ['héllo 👋'], characters: 7, limit: 1375, truncated: true });
  });

  it('is empty for a file that is not there, and a sign inside a line does not split', () => {
    expect(memoryFile('notes', null)).toEqual({ id: 'notes', entries: [], characters: 0, limit: 2200, truncated: false });
    expect(memoryFile('notes', { text: 'see § 4 of the notes', truncated: false }).entries).toEqual(['see § 4 of the notes']);
  });
});

describe('stats from the agent host', () => {
  it('asks the manager once for both cards, with names made from the signed-in user and their own projects', async () => {
    const { seen, memory, storage, listed } = setup();
    const [m, s] = await Promise.all([memory(ALICE), storage(ALICE)]);
    expect(seen).toHaveLength(1);
    const { url, init } = seen[0]!;
    expect(url.origin).toBe(MANAGER);
    expect(url.pathname).toBe(`/v1/users/${userContainerNameFor(ALICE.id)}/stats`);
    expect(url.searchParams.getAll('agent')).toEqual([personalAgentNameFor(ALICE.id), agentNameFor(ALICE.id, SHOP.id), agentNameFor(ALICE.id, NOTES.id)]);
    expect([...url.searchParams.keys()].every((key) => key === 'agent')).toBe(true);
    // Only a read, with the manager's secret, and never following a redirect with it.
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${MANAGER_SECRET}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(listed).toEqual([[ALICE.id, 'live']]);
    expect(m.agents.map((a) => a.project?.repoFullName ?? null)).toEqual([null, 'alice/shop', 'alice/notes']);
    expect(s).toEqual<StorageStat>({ usedBytes: 2048 * 1024, complete: true, capBytes: 3072 * 1024 * 1024, measuredAt: '2026-12-22T14:00:00.000Z' });
  });

  it('asks for the profiles when agents are kept as profiles, and shows no limit', async () => {
    const { seen, storage } = setup({ isolation: 'profiles' });
    expect(await storage(ALICE)).toEqual<StorageStat>({ usedBytes: 2048 * 1024, complete: true, capBytes: null, measuredAt: '2026-12-22T14:00:00.000Z' });
    expect(seen[0]!.url.pathname).toBe('/v1/stats');
    expect(seen[0]!.url.searchParams.getAll('agent')).toHaveLength(3);
  });

  it('turns the answer into entries per agent, personal agent first', async () => {
    const own = personalAgentNameFor(ALICE.id);
    const shop = agentNameFor(ALICE.id, SHOP.id);
    const { memory } = setup({
      answer: () =>
        json(
          reply('containers', [
            agent(shop, { 'MEMORY.md': { text: 'the shop uses sessions', truncated: false } }),
            agent(own, { 'MEMORY.md': { text: 'one\n§\ntwo', truncated: false }, 'USER.md': { text: 'prefers short answers', truncated: true } }),
            agent(agentNameFor(ALICE.id, NOTES.id), null),
          ]),
        ),
    });
    expect(await memory(ALICE)).toEqual<AgentMemoryStat>({
      agents: [
        { project: null, setUp: true, files: [{ id: 'notes', entries: ['one', 'two'], characters: 9, limit: 2200, truncated: false }, { id: 'user', entries: ['prefers short answers'], characters: 21, limit: 1375, truncated: true }] },
        { project: { id: SHOP.id, repoFullName: 'alice/shop' }, setUp: true, files: [{ id: 'notes', entries: ['the shop uses sessions'], characters: 22, limit: 2200, truncated: false }, { id: 'user', entries: [], characters: 0, limit: 1375, truncated: false }] },
        { project: { id: NOTES.id, repoFullName: 'alice/notes' }, setUp: false, files: [{ id: 'notes', entries: [], characters: 0, limit: 2200, truncated: false }, { id: 'user', entries: [], characters: 0, limit: 1375, truncated: false }] },
      ],
      projectsNotShown: 0,
    });
  });

  it('shows only the agents it asked about, whatever else the answer holds', async () => {
    const own = personalAgentNameFor(ALICE.id);
    const bobs = personalAgentNameFor(BOB.id);
    const { memory } = setup({
      projects: {},
      answer: () => json(reply('containers', [agent(bobs, { 'MEMORY.md': { text: "bob's secret", truncated: false } }), agent(own, { 'MEMORY.md': { text: 'mine', truncated: false } })])),
    });
    const stat = await memory(ALICE);
    expect(stat.agents).toHaveLength(1);
    expect(JSON.stringify(stat)).not.toContain('bob');
    expect(stat.agents[0]!.files[0]!.entries).toEqual(['mine']);
  });

  it('shows an agent the answer leaves out as not made, and no memory of one that is not set up', async () => {
    const own = personalAgentNameFor(ALICE.id);
    const { memory } = setup({ answer: () => json(reply('containers', [{ name: own, set_up: false, memory: { 'MEMORY.md': { text: 'left behind', truncated: false }, 'USER.md': null } }])) });
    const stat = await memory(ALICE);
    expect(stat.agents.map((a) => a.setUp)).toEqual([false, false, false]);
    expect(JSON.stringify(stat)).not.toContain('left behind');
  });

  it('shows each of the two without the other when only one could be read', async () => {
    const own = personalAgentNameFor(ALICE.id);
    const agents = [agent(own, { 'MEMORY.md': { text: 'mine', truncated: false } })];
    const unmeasured = setup({ answer: () => json(reply('containers', agents, { used_kb: null, at_least_kb: null })) });
    expect(await unavailable(unmeasured.storage(ALICE))).toBe(STORAGE_NOT_MEASURED_TEXT);
    expect((await unmeasured.memory(ALICE)).agents[0]!.files[0]!.entries).toEqual(['mine']);

    const unread = setup({ answer: () => json({ ...reply('containers', []), agents: null }) });
    expect(await unavailable(unread.memory(ALICE))).toBe(MEMORY_NOT_READ_TEXT);
    expect((await unread.storage(ALICE)).usedBytes).toBe(2048 * 1024);
  });

  it('does not take a part of the storage for all of it, nor the number of a manager that does not say which it is', async () => {
    const part = setup({ answer: () => json(reply('containers', [], { used_kb: null, at_least_kb: 40 })) });
    expect(await part.storage(ALICE)).toMatchObject({ usedBytes: 40 * 1024, complete: false });
    const older = setup({ answer: () => json(reply('containers', [], { at_least_kb: undefined })) });
    expect(await older.storage(ALICE)).toMatchObject({ usedBytes: 2048 * 1024, complete: false });
  });

  it('never mixes two users: each gets a read of their own', async () => {
    const { seen, memory } = setup({ projects: { [ALICE.id]: [SHOP], [BOB.id]: [] } });
    await Promise.all([memory(ALICE), memory(BOB)]);
    expect(seen.map((call) => call.url.pathname)).toEqual([`/v1/users/${userContainerNameFor(ALICE.id)}/stats`, `/v1/users/${userContainerNameFor(BOB.id)}/stats`]);
    expect(seen[1]!.url.searchParams.getAll('agent')).toEqual([personalAgentNameFor(BOB.id)]);
  });

  it('reads again for the next page load', async () => {
    const { seen, memory, storage, time } = setup();
    await memory(ALICE);
    time.t += 2000;
    await storage(ALICE);
    expect(seen).toHaveLength(1);
    time.t += 1500;
    await storage(ALICE);
    expect(seen).toHaveLength(2);
  });

  it('joins a read that is still under way, however long it takes', async () => {
    let release: () => void = () => undefined;
    const { seen, memory, storage, time } = setup({
      answer: async () => {
        await new Promise<void>((resolve) => (release = resolve));
        return json(reply('containers', []));
      },
    });
    const first = memory(ALICE);
    time.t += 9000;
    const reloaded = storage(ALICE);
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toHaveLength(1);
    release();
    expect((await first).agents).toHaveLength(3);
    expect((await reloaded).usedBytes).toBe(2048 * 1024);
  });

  it('asks about the personal agent and only so many projects, and says how many are left out', async () => {
    const many = Array.from({ length: 40 }, (_, i) => project(`prj_${String(i).padStart(8, '0')}`, ALICE.id, `alice/repo-${i}`));
    const { seen, memory } = setup({ projects: { [ALICE.id]: many } });
    const stat = await memory(ALICE);
    expect(seen[0]!.url.searchParams.getAll('agent')).toHaveLength(STATS_MAX_AGENTS);
    expect(stat.agents).toHaveLength(STATS_MAX_AGENTS);
    expect(stat.projectsNotShown).toBe(40 - (STATS_MAX_AGENTS - 1));
  });

  describe('with agents as profiles and more projects than one read covers', () => {
    const many = Array.from({ length: 70 }, (_, i) => project(`prj_${String(i).padStart(8, '0')}`, ALICE.id, `alice/repo-${i}`));
    const everyone = [personalAgentNameFor(ALICE.id), ...many.map((p) => agentNameFor(ALICE.id, p.id))];
    const asked = (seen: Seen[]) => seen.map((call) => call.url.searchParams.getAll('agent'));
    /** A manager whose homes hold 1 KB each, except for the last project's. */
    const holding = (names: string[]) => names.length + (names.includes(everyone.at(-1)!) ? 5000 : 0);

    it('adds up the homes of all of them, and still shows the memory of only so many', async () => {
      const { seen, memory, storage } = setup({
        isolation: 'profiles',
        projects: { [ALICE.id]: many },
        answer: ({ url }) => {
          const names = url.searchParams.getAll('agent');
          return json(reply('profiles', names.map((name) => agent(name, null)), { used_kb: holding(names) }));
        },
      });
      const [m, s] = await Promise.all([memory(ALICE), storage(ALICE)]);
      expect(s).toMatchObject({ usedBytes: (71 + 5000) * 1024, complete: true, capBytes: null });
      // Each agent once, and never more in one request than any manager takes.
      expect(asked(seen).map((names) => names.length)).toEqual([STATS_MAX_AGENTS, STATS_MAX_AGENTS, 71 - 2 * STATS_MAX_AGENTS]);
      expect(asked(seen).flat()).toEqual(everyone);
      expect(seen.every((call) => call.url.pathname === '/v1/stats' && call.init.redirect === 'error')).toBe(true);
      expect(m.agents).toHaveLength(STATS_MAX_AGENTS);
      expect(m.projectsNotShown).toBe(70 - (STATS_MAX_AGENTS - 1));
    });

    it('says "at least" when some of the homes could not be measured, and shows the memory all the same', async () => {
      for (const [what, second] of [
        ['refused', () => json({ error: { code: 'read_failed' } }, 503)],
        ['a part', () => json(reply('profiles', [], { used_kb: null, at_least_kb: 7 }))],
        ['nothing measured', () => json(reply('profiles', [], { used_kb: null, at_least_kb: null }))],
        ['an older manager', () => json(reply('profiles', [], { used_kb: 7, at_least_kb: undefined }))],
      ] as Array<[string, () => Response]>) {
        const { seen, memory, storage } = setup({ isolation: 'profiles', projects: { [ALICE.id]: many.slice(0, 40) }, answer: () => (seen.length === 1 ? json(reply('profiles', [], { used_kb: 100 })) : second()) });
        const [m, s] = await Promise.all([memory(ALICE), storage(ALICE)]);
        expect(seen, what).toHaveLength(2);
        expect([s.complete, s.usedBytes / 1024], what).toEqual([false, ['a part', 'an older manager'].includes(what) ? 107 : 100]);
        expect(m.agents, what).toHaveLength(STATS_MAX_AGENTS);
      }
    });

    it('does not let the memory wait for the rest of the homes, and gives all of it one deadline', async () => {
      const { seen, memory, storage } = setup({
        isolation: 'profiles',
        projects: { [ALICE.id]: many },
        timeoutMs: 60,
        answer: ({ init }) =>
          seen.length === 1 ? json(reply('profiles', [], { used_kb: 100 })) : new Promise<Response>((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))),
      });
      const size = storage(ALICE);
      expect((await memory(ALICE)).agents).toHaveLength(STATS_MAX_AGENTS);
      expect(seen[0]!.init.signal!.aborted).toBe(false);
      expect(await size).toMatchObject({ usedBytes: 100 * 1024, complete: false });
      // The time was up during the second request, so the third was not sent.
      expect(seen).toHaveLength(2);
      expect(seen[1]!.init.signal).toBe(seen[0]!.init.signal);
    });

    it('asks once with containers, where the size is that of the whole storage already', async () => {
      const { seen, storage } = setup({ projects: { [ALICE.id]: many } });
      expect(await storage(ALICE)).toMatchObject({ usedBytes: 2048 * 1024, complete: true });
      expect(seen).toHaveLength(1);
    });
  });

  it('says there is nothing to show in fixture mode or without an agent host, and asks nobody', async () => {
    const fixture = setup({ mode: 'fixture' });
    expect(await unavailable(fixture.memory(ALICE))).toBe(NO_AGENTS_FIXTURE_TEXT);
    expect(await unavailable(fixture.storage(ALICE))).toBe(NO_AGENTS_FIXTURE_TEXT);
    for (const hermes of [{ baseUrl: null }, { managerUrl: null }, { managerSecret: null }]) {
      const bare = setup({ hermes });
      expect(await unavailable(bare.memory(ALICE))).toBe(NO_AGENTS_TEXT);
      expect(bare.seen).toEqual([]);
    }
    expect(fixture.seen).toEqual([]);
  });

  it('says the host is not answering for every way a read can fail, and tells the page nothing more', async () => {
    const cases: Array<[string, (seen: Seen) => Response | Promise<Response>, string | null]> = [
      ['connection refused', () => Promise.reject(new TypeError('fetch failed: ECONNREFUSED 192.0.2.10:8700')), null],
      ['an older manager', () => json({ error: { code: 'not_found' } }, 404), 'stats: the agent manager answered a stats read with status 404'],
      ['the other isolation', () => json({ error: { code: 'wrong_isolation' } }, 409), 'stats: the agent manager answered a stats read with status 409'],
      ['a failed read', () => json({ error: { code: 'read_failed', message: 'internal detail /srv/agents' } }, 503), 'stats: the agent manager answered a stats read with status 503'],
      ['not JSON', () => new Response('<html>proxy error</html>', { status: 200 }), 'stats: the answer of the agent manager to a stats read could not be read'],
      ['another shape', () => json({ isolation: 'containers', storage: { used_kb: -1, cap_mb: 1, measured_at: 'x' }, agents: [] }), 'stats: the answer of the agent manager to a stats read could not be read'],
      ['too large', () => new Response(JSON.stringify(reply('containers', [])) + ' '.repeat(5 * 1024 * 1024), { status: 200 }), 'stats: the answer of the agent manager to a stats read could not be read'],
    ];
    for (const [name, answer, logged] of cases) {
      const { memory, storage, warnings, seen } = setup({ answer });
      expect(await unavailable(memory(ALICE)), name).toBe(HOST_DOWN_TEXT);
      // A failed read is not kept: the other card of a later load asks again.
      expect(await unavailable(storage(ALICE)), name).toBe(HOST_DOWN_TEXT);
      expect(seen.length, name).toBe(2);
      expect(warnings, name).toEqual(logged ? [logged, logged] : []);
    }
  });

  it('gives up on a manager that does not answer in time', async () => {
    const { memory } = setup({
      timeoutMs: 30,
      answer: ({ init }) => new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))),
    });
    expect(await unavailable(memory(ALICE))).toBe(HOST_DOWN_TEXT);
  });
});
