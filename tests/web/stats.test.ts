import { afterEach, describe, expect, it } from 'vitest';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import type { GitHubProvider, LabAdapter, ModelClient } from '../../src/core/ports.ts';
import { agentNameFor, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { HOST_DOWN_TEXT, NO_AGENTS_FIXTURE_TEXT } from '../../src/stats/agent-host.ts';
import { escapeHtml } from '../../src/web/html.ts';
import { AGENT_NOT_MADE_YET, MEMORY_CUT_NOTE, NO_MEMORY_YET, STATS_INTRO, STORAGE_FULL_TEXT, STORAGE_NO_LIMIT, STORAGE_NOTE, STORAGE_PART_NOTE, formatBytes } from '../../src/web/views/stats.ts';
import { C1, Client, FIXTURE_BANNER, SHOP, addProject, closeWorlds, finishRun, liveConfig, makeWorld, signIn, startReview, userIdOf } from './helpers.ts';

afterEach(closeWorlds);

/** The part of the page between the header and the footer. */
const main = (body: string) => /<main class="site-main">([\s\S]*)<\/main>/.exec(body)?.[1] ?? '';
const section = (body: string, id: string) => new RegExp(`<section class="card stat" id="stat-${id}"[\\s\\S]*?</section>`).exec(body)?.[0] ?? '';
const currentLinks = (body: string) => [...body.matchAll(/<a class="site-nav__link site-nav__link--current" href="([^"]+)" aria-current="page">/g)].map((m) => m[1]);

describe('stats page, fixture mode', () => {
  it('sends a signed-out visitor to the start', async () => {
    const world = makeWorld();
    const res = await new Client(world.app).get('/stats');
    expect(res.status).toBe(303);
    expect(res.location).toBe('/');
    expect(res.body).not.toContain('Your stats');
  });

  it('is linked in the header on every page and marked when open', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    for (const url of ['/projects', '/agent']) expect((await alex.get(url)).body, url).toContain('<a class="site-nav__link" href="/stats">Stats</a>');
    const page = await alex.get('/stats');
    expect(page.status).toBe(200);
    expect(currentLinks(page.body)).toEqual(['/stats']);
    expect(page.body).toContain(FIXTURE_BANNER);
    expect(page.body).toContain('<h1>Your stats</h1>');
    expect(page.body).toContain(STATS_INTRO);
  });

  it('shows the three cards in order, the two of the agent host saying why they are empty', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const page = await alex.get('/stats');
    expect([...page.body.matchAll(/<h2 id="stat-[a-z]+-title">([^<]+)<\/h2>/g)].map((m) => m[1])).toEqual(['Agent memory', 'Storage', 'Token use']);
    expect(section(page.body, 'memory')).toContain(NO_AGENTS_FIXTURE_TEXT);
    expect(section(page.body, 'storage')).toContain(NO_AGENTS_FIXTURE_TEXT);
    expect(section(page.body, 'tokens')).toContain('<th scope="row">All together</th>');
  });

  it('has nothing to change anything with: no form, field or button in the page, and no other method', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const body = main((await alex.get('/stats')).body);
    expect(body).toContain('Token use');
    for (const tag of ['<form', '<input', '<textarea', '<button', '<select', 'contenteditable', '<script']) expect(body, tag).not.toContain(tag);
    const csrf = await alex.csrf();
    for (const url of ['/stats', '/stats/memory', '/stats/storage']) {
      const res = await alex.post(url, { _csrf: csrf, text: 'changed' });
      expect([url, res.status]).toEqual([url, 404]);
    }
    expect((await alex.get('/stats/memory')).status).toBe(404);
  });

  it("shows each user their own token use and nobody else's", async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const blake = await signIn(world.app, 'fixture-blake');
    const { store } = world.services;
    store.addTokenUse({ userId: userIdOf(world, alex), mode: 'fixture', source: 'personal_agent', projectId: null, model: 'example-model', counts: { inputTokens: 1234, outputTokens: 111, totalTokens: 1345 } });
    store.addTokenUse({ userId: userIdOf(world, blake), mode: 'fixture', source: 'assistant', projectId: null, model: 'example-model', counts: { inputTokens: 98_000, outputTokens: 765, totalTokens: 98_765 } });
    // Counted in live mode: not part of what fixture mode shows.
    store.addTokenUse({ userId: userIdOf(world, alex), mode: 'live', source: 'personal_agent', projectId: null, model: 'example-model', counts: { inputTokens: 5, outputTokens: 5, totalTokens: 55_555 } });

    const mine = section((await alex.get('/stats')).body, 'tokens');
    expect(mine).toContain('1,345');
    expect(mine).toContain('1,234 in, 111 out, 1 call');
    expect(mine).not.toContain('98,765');
    expect(mine).not.toContain('55,555');
    const theirs = section((await blake.get('/stats')).body, 'tokens');
    expect(theirs).toContain('98,765');
    expect(theirs).not.toContain('1,345');
    // The address takes no name: a user id in it changes nothing.
    const asked = section((await alex.get(`/stats?user=${userIdOf(world, blake)}&userId=${userIdOf(world, blake)}`)).body, 'tokens');
    expect(asked).not.toContain('98,765');
  });

  it('adds up the tokens of a finished review under Reviews, for its owner only', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const blake = await signIn(world.app, 'fixture-blake');
    const projectId = await addProject(alex, SHOP.id);
    const runId = await startReview(alex, projectId, C1);
    await finishRun(world, alex, runId);
    const reviews = (body: string) => /<th scope="row">Reviews<\/th>([\s\S]*?)<\/tr>/.exec(section(body, 'tokens'))?.[1] ?? '';
    // The fixture lab asks no model, so a finished review has counted nothing.
    expect(reviews((await alex.get('/stats')).body)).toContain('nothing asked');

    world.services.store.updateRun(runId, {
      modelUsage: [{ model: 'example-model', contextTokens: 32_000, calls: 3, callsWithoutUsage: 1, inputTokens: 7001, outputTokens: 812, totalTokens: 7813, cachedInputTokens: null, reasoningTokens: null, largestPromptTokens: 4000, inFlight: null }],
    });
    const row = reviews((await alex.get('/stats')).body);
    expect(row).toContain('7,813');
    expect(row).toContain('7,001 in, 812 out, 3 calls');
    expect(row).toContain('1 of these calls came without token counts and is not in the sum');
    expect(reviews((await blake.get('/stats')).body)).not.toContain('7,813');
  });
});

// ---- live mode, with a stand-in for the agent manager ---------------------------------------

const github: GitHubProvider = {
  mode: 'live',
  installUrl: () => 'https://github.example.com/apps/example-app/installations/new',
  listAuthorizedRepos: async () => ({ installationCount: 0, repos: [], notApproved: [] }),
  checkRepoAccess: async () => null,
  listCommits: async () => [],
  getCommit: async () => null,
  compareCommits: async () => 'unknown',
  prepareSnapshot: async () => {
    throw new Error('not used');
  },
  discardSnapshot: async () => undefined,
};
const lab: LabAdapter = { health: async () => ({ online: false, detail: 'not reachable in tests' }), submit: async () => Promise.reject(new Error('not used')), status: async () => null };
const model: ModelClient = {
  describe: () => ({ configured: false, model: null, contextTokens: 1_048_576, maxOutputTokens: 4096, replyReserveTokens: 4096 }),
  available: async () => false,
  chat: async () => {
    throw new InferenceUnavailableError();
  },
  estimateTokens: (text) => Math.ceil(text.length / 3.5),
};

const MANAGER = 'http://agents.example.com';
const SECRET = 'example-manager-secret-not-real-0000000000';

interface Held {
  usedKb: number;
  /** Not all of the storage could be measured: `usedKb` is what was counted. */
  part?: boolean;
  memory: Record<string, Record<string, { text: string; truncated: boolean }>>;
}

function liveWorld(isolation: 'profiles' | 'containers', manager: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const asked: URL[] = [];
  const world = makeWorld(
    {
      github,
      lab,
      model,
      agents: null,
      fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input));
        asked.push(url);
        if (url.origin !== MANAGER || (init.headers as Record<string, string>)?.authorization !== `Bearer ${SECRET}`) return new Response('{}', { status: 401 });
        return manager(url, init);
      }) as typeof fetch,
    },
    (dir) => {
      const base = liveConfig(dir);
      return { ...base, hermes: { ...base.hermes, isolation, baseUrl: 'http://hermes.example.com', apiKey: 'example-gateway-key-not-real-000000000000', managerUrl: MANAGER, managerSecret: SECRET } };
    },
  );
  const signInAs = (githubUserId: number, login: string) => {
    const user = world.services.store.upsertGitHubUser({ githubUserId, login, displayName: login });
    const client = new Client(world.app);
    client.jar.set(world.services.auth.cookieName, world.services.auth.createSession(user.id).cookieValue);
    return { user, client };
  };
  return { world, asked, signInAs };
}

/** A manager that holds storage per user container and answers only what that container holds. */
function holding(isolation: 'profiles' | 'containers', stores: Record<string, Held>, capMb: number | null = 3072) {
  return (url: URL): Response => {
    const container = /^\/v1\/users\/([^/]+)\/stats$/.exec(url.pathname)?.[1];
    const held = stores[container ?? 'profiles'] ?? { usedKb: 0, memory: {} };
    const agents = url.searchParams.getAll('agent').map((name) => ({
      name,
      set_up: held.memory[name] !== undefined,
      memory: { 'MEMORY.md': held.memory[name]?.['MEMORY.md'] ?? null, 'USER.md': held.memory[name]?.['USER.md'] ?? null },
    }));
    return new Response(JSON.stringify({ isolation, storage: { used_kb: held.part ? null : held.usedKb, at_least_kb: held.part ? held.usedKb : null, cap_mb: capMb, measured_at: '2026-12-22T14:00:00.000Z' }, agents }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

describe('stats page, live mode', () => {
  it("shows the memory of the user's own agents as text, entry by entry, and the storage against its limit", async () => {
    const stores: Record<string, Held> = {};
    const { world, asked, signInAs } = liveWorld('containers', (url) => holding('containers', stores)(url));
    const { user, client } = signInAs(4242, 'example-user');
    const project = world.services.store.createProject({ userId: user.id, mode: 'live', repoId: 77, repoFullName: 'example-user/shop', installationId: 1, defaultBranch: 'main' });
    const other = world.services.store.createProject({ userId: user.id, mode: 'live', repoId: 78, repoFullName: 'example-user/notes', installationId: 1, defaultBranch: 'main' });
    const hostile = '<script>alert(1)</script> & <img src=x onerror=alert(2)> "quoted"';
    stores[userContainerNameFor(user.id)] = {
      usedKb: 1536 * 1024,
      memory: {
        [personalAgentNameFor(user.id)]: { 'MEMORY.md': { text: `likes short answers\n§\n${hostile}`, truncated: false }, 'USER.md': { text: 'works on the shop\nmost days', truncated: true } },
        [agentNameFor(user.id, project.id)]: { 'MEMORY.md': { text: 'the shop keeps sessions in a cookie', truncated: false } },
      },
    };

    const page = await client.get('/stats');
    expect(page.status).toBe(200);
    expect(page.body).not.toContain(FIXTURE_BANNER);
    // One read of the manager for both cards, for this user's container and agents.
    expect(asked.map((url) => url.pathname)).toEqual([`/v1/users/${userContainerNameFor(user.id)}/stats`]);

    const memory = section(page.body, 'memory');
    expect(memory).toContain('<li class="prewrap" dir="auto">likes short answers</li>');
    expect(memory).toContain(`<li class="prewrap" dir="auto">${escapeHtml(hostile)}</li>`);
    expect(memory).toContain('<li class="prewrap" dir="auto">works on the shop\nmost days</li>');
    expect(page.body).not.toContain('<script>alert(1)');
    expect(page.body).not.toContain('<img src=x');
    expect(memory).toContain(`${'likes short answers'.length + 3 + hostile.length} of 2,200 characters`);
    expect(memory).toContain('27 of 1,375 characters');
    expect(memory).toContain(MEMORY_CUT_NOTE);
    expect(memory).toContain(`Agent for <a href="/projects/${project.id}">example-user/shop</a>`);
    expect(memory).toContain('the shop keeps sessions in a cookie');
    expect(memory).toContain(NO_MEMORY_YET);
    // A project nobody has asked a question in yet: its agent does not exist.
    expect(memory).toContain(`Agent for <a href="/projects/${other.id}">example-user/notes</a>`);
    expect(memory).toContain(AGENT_NOT_MADE_YET);
    // The names of the agents and of the container are the site's own business.
    for (const name of [personalAgentNameFor(user.id), agentNameFor(user.id, project.id), userContainerNameFor(user.id)]) expect(page.body).not.toContain(name);

    const storage = section(page.body, 'storage');
    expect(storage).toContain('1.5 GB of 3 GB used');
    expect(storage).toContain(`<progress class="stat__bar" max="${3072 * 1024 * 1024}" value="${1536 * 1024 * 1024}"`);
    expect(storage).toContain('Measured at 2026-12-22 14:00:00 UTC');
    expect(storage).not.toContain(STORAGE_FULL_TEXT);
    for (const tag of ['<form', '<input', '<textarea', '<button', 'contenteditable']) expect(main(page.body), tag).not.toContain(tag);
  });

  it('shows one user nothing of another', async () => {
    const stores: Record<string, Held> = {};
    const { asked, signInAs } = liveWorld('containers', (url) => holding('containers', stores)(url));
    const alice = signInAs(1, 'example-alice');
    const bob = signInAs(2, 'example-bob');
    stores[userContainerNameFor(alice.user.id)] = { usedKb: 700 * 1024, memory: { [personalAgentNameFor(alice.user.id)]: { 'MEMORY.md': { text: 'alice keeps a diary', truncated: false } } } };
    stores[userContainerNameFor(bob.user.id)] = { usedKb: 20 * 1024, memory: { [personalAgentNameFor(bob.user.id)]: { 'MEMORY.md': { text: 'bob likes tea', truncated: false } } } };

    const bobs = await bob.client.get('/stats');
    expect(bobs.body).toContain('bob likes tea');
    expect(bobs.body).toContain('20 MB of 3 GB used');
    expect(bobs.body).not.toContain('alice keeps a diary');
    expect(bobs.body).not.toContain('700 MB');
    // Nothing Bob sends changes whose storage is read.
    const tried = await bob.client.get(`/stats?container=${userContainerNameFor(alice.user.id)}&agent=${personalAgentNameFor(alice.user.id)}&user=${alice.user.id}`);
    expect(tried.body).not.toContain('alice keeps a diary');
    expect(asked.every((url) => url.pathname === `/v1/users/${userContainerNameFor(bob.user.id)}/stats`)).toBe(true);
    expect(asked.flatMap((url) => url.searchParams.getAll('agent')).every((name) => name === personalAgentNameFor(bob.user.id))).toBe(true);
  });

  it('warns when the storage is over its limit, and shows no limit where none is set', async () => {
    const stores: Record<string, Held> = {};
    const full = liveWorld('containers', (url) => holding('containers', stores)(url));
    const { user, client } = full.signInAs(4242, 'example-user');
    stores[userContainerNameFor(user.id)] = { usedKb: 3200 * 1024, memory: {} };
    const over = section((await client.get('/stats')).body, 'storage');
    expect(over).toContain(STORAGE_FULL_TEXT);
    expect(over).toContain('3.1 GB of 3 GB used');
    expect(over).toContain(`value="${3072 * 1024 * 1024}"`);

    const profiles = liveWorld('profiles', holding('profiles', { profiles: { usedKb: 46_080, memory: {} } }, null));
    const page = await profiles.signInAs(4242, 'example-user').client.get('/stats');
    expect(profiles.asked.map((url) => url.pathname)).toEqual(['/v1/stats']);
    const storage = section(page.body, 'storage');
    expect(storage).toContain('45 MB used');
    expect(storage).toContain(STORAGE_NO_LIMIT);
    expect(storage).not.toContain('<progress');
  });

  it('shows a part of the storage as the least there is: no bar below the limit, and a warning only when it is over it', async () => {
    const stores: Record<string, Held> = {};
    const { signInAs } = liveWorld('containers', (url) => holding('containers', stores)(url));
    const { user, client } = signInAs(4242, 'example-user');
    const held = { memory: { [personalAgentNameFor(user.id)]: { 'MEMORY.md': { text: 'likes tea', truncated: false } } }, part: true };
    stores[userContainerNameFor(user.id)] = { ...held, usedKb: 46_080 };
    const page = (await client.get('/stats')).body;
    const storage = section(page, 'storage');
    expect(storage).toContain('At least 45 MB used');
    expect(storage).toContain('Your limit is 3 GB.');
    expect(storage).toContain(STORAGE_PART_NOTE);
    expect(storage).toContain('2026-12-22 14:00:00 UTC');
    for (const claim of ['<progress', '45 MB of', STORAGE_NOTE, STORAGE_FULL_TEXT]) expect(storage, claim).not.toContain(claim);
    expect(section(page, 'memory')).toContain('likes tea');
  });

  it('warns about a limit that the counted part alone is over', async () => {
    const stores: Record<string, Held> = {};
    const { signInAs } = liveWorld('containers', (url) => holding('containers', stores)(url));
    const { user, client } = signInAs(4242, 'example-user');
    stores[userContainerNameFor(user.id)] = { usedKb: 3200 * 1024, memory: {}, part: true };
    const storage = section((await client.get('/stats')).body, 'storage');
    expect(storage).toContain('At least 3.1 GB used');
    expect(storage).toContain(STORAGE_FULL_TEXT);
  });

  it('still shows the token use when the agent host is down, with a plain sentence on the other two cards', async () => {
    const { world, signInAs } = liveWorld('containers', () => Promise.reject(new TypeError('fetch failed: connect ECONNREFUSED 192.0.2.20:8700')));
    const { user, client } = signInAs(4242, 'example-user');
    world.services.store.addTokenUse({ userId: user.id, mode: 'live', source: 'assistant', projectId: null, model: 'example-model', counts: { inputTokens: 4000, outputTokens: 321, totalTokens: 4321 } });
    const page = await client.get('/stats');
    expect(page.status).toBe(200);
    expect(section(page.body, 'memory')).toContain(escapeHtml(HOST_DOWN_TEXT));
    expect(section(page.body, 'storage')).toContain(escapeHtml(HOST_DOWN_TEXT));
    expect(section(page.body, 'tokens')).toContain('4,321');
    expect(page.body).not.toContain('ECONNREFUSED');
    expect(page.body).not.toContain('192.0.2.20');
  });
});

describe('sizes on the stats page', () => {
  it('are shown in the largest unit that keeps them readable', () => {
    expect([0, 512, 1024, 1536, 46_080 * 1024, 1536 * 1024 * 1024, 3072 * 1024 * 1024, 3200 * 1024 * 1024, -5].map(formatBytes)).toEqual(['0 B', '512 B', '1 KB', '1.5 KB', '45 MB', '1.5 GB', '3 GB', '3.1 GB', '0 B']);
  });
});
