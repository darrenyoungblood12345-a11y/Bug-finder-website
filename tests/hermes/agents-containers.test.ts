import { describe, expect, it } from 'vitest';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import { openStore } from '../../src/db/index.ts';
import { CANARY_AGENT, createHermesAgents } from '../../src/hermes/agents.ts';
import type { HermesAgentsOptions } from '../../src/hermes/agents.ts';
import { RUN_ANSWER_BYTES, SHORT_ANSWER_BYTES, readJson } from '../../src/hermes/client.ts';
import { DOOR_KEY_HEADER } from '../../src/hermes/door.ts';
import { agentKeyFor, agentNameFor, containerKeyFor, doorAccessKeyFor, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { CHAT, GATEWAY, KEY_SECRET, MANAGER, MANAGER_SECRET, MODEL_LIMITS, SHARED_KEY, fakeHost, fakeTime, hermesConfig, json } from './helpers.ts';
import type { Call, FakeHost, RunEnd } from './helpers.ts';

const DOOR = GATEWAY; // with containers, HERMES_BASE_URL is the agent door
const ALICE = userContainerNameFor('usr_alice');
const BOB = userContainerNameFor('usr_bob');
const ALICE_SHOP = agentNameFor('usr_alice', 'prj_shop');
const ALICE_BLOG = agentNameFor('usr_alice', 'prj_blog');
const ALICE_OWN = personalAgentNameFor('usr_alice');
const BOB_SHOP = agentNameFor('usr_bob', 'prj_shop');

interface ContainerHost {
  fetch: typeof fetch;
  calls: Call[];
  /** One gateway per user container, as helpers.ts fakes it, with that container's own key. */
  inside: Map<string, FakeHost>;
  running: Set<string>;
  managerUp: boolean;
  /** When set, the manager answers every request to set an agent up with this. */
  refuses: { status: number; code: string } | null;
  /** Called after the manager has confirmed an agent: a test can stop the container again here. */
  afterEnsure: ((container: string) => void) | null;
  managerCalls(): string[];
  doorCalls(): string[];
  gateway(container: string): FakeHost;
}

/** The agent host with one container per user: the agent manager, and the agent door in front of each user's own gateway. */
function containerHost(): ContainerHost {
  const host: ContainerHost = {
    calls: [],
    inside: new Map(),
    running: new Set(),
    managerUp: true,
    refuses: null,
    afterEnsure: null,
    managerCalls: () => host.calls.filter((c) => c.url.startsWith(`${MANAGER}/`)).map((c) => `${c.method} ${c.path}`),
    doorCalls: () => host.calls.filter((c) => c.url.startsWith(`${DOOR}/`)).map((c) => `${c.method} ${c.path}`),
    gateway(container) {
      let inner = host.inside.get(container);
      if (!inner) {
        inner = fakeHost();
        inner.keyFor = () => containerKeyFor(KEY_SECRET, container);
        host.inside.set(container, inner);
      }
      return inner;
    },
    fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      const headers = new Headers(init.headers);
      const call: Call = { method: init.method ?? 'GET', url, path: new URL(url).pathname, authorization: headers.get('authorization'), redirect: init.redirect, body: typeof init.body === 'string' ? JSON.parse(init.body) : null };
      host.calls.push(call);

      if (url.startsWith(`${MANAGER}/`)) {
        if (!host.managerUp) throw new TypeError('fetch failed');
        if (call.authorization !== `Bearer ${MANAGER_SECRET}`) return json({ error: { code: 'unauthorized' } }, 401);
        if (call.path === '/v1/health' || call.path === '/v1/health/personal') return json({ ok: true, isolation: 'containers' });
        const match = /^\/v1\/users\/([^/]+)\/agents\/([^/]+)$/.exec(call.path);
        if (!match) return json({ error: { code: 'wrong_isolation' } }, 409);
        const [, container, name] = match as unknown as [string, string, string];
        const inner = host.gateway(container);
        if (call.method === 'GET') return json({ name, container, set_up: inner.homes.has(name) });
        if (host.refuses) return json({ error: { code: host.refuses.code } }, host.refuses.status);
        const created = !inner.homes.has(name);
        inner.homes.add(name);
        inner.served.add(name);
        host.running.add(container);
        host.afterEnsure?.(container);
        return json({ name, container, created }, created ? 201 : 200);
      }

      if (url.startsWith(`${DOOR}/`)) {
        const match = /^\/u\/(bfu-[0-9a-f]{24})(\/.*)$/.exec(call.path);
        if (!match) return json({ error: { code: 'not_found' } }, 404);
        const [, container, rest] = match as unknown as [string, string, string];
        // The door passes nothing on without its own key, whatever else the request carries.
        if (headers.get(DOOR_KEY_HEADER) !== doorAccessKeyFor(KEY_SECRET)) return json({ error: { code: 'unauthorized' } }, 401);
        if (!host.running.has(container)) return json({ error: { code: 'container_unreachable' } }, 503);
        return host.gateway(container).fetch(`${GATEWAY}${rest}${new URL(url).search}`, init);
      }
      throw new TypeError(`unexpected request to ${url}`);
    }) as typeof fetch,
  };
  return host;
}

function site(host: ContainerHost, options: Partial<HermesAgentsOptions> = {}, overrides: Parameters<typeof hermesConfig>[0] = {}) {
  const logged: string[] = [];
  const time = fakeTime();
  const agents = createHermesAgents({
    hermes: hermesConfig({ isolation: 'containers', apiKey: null, agentKeySecret: KEY_SECRET, ...overrides }),
    model: { ...MODEL_LIMITS, timeoutMs: 3_600_000 },
    fetch: host.fetch,
    logger: { info: () => undefined, warn: (m) => logged.push(m), error: (m) => logged.push(m) },
    sleep: async () => undefined,
    client: { sleep: time.sleep, now: time.now, settleMs: 3_600_000 },
    ...options,
  });
  agents.recover!();
  return { agents, logged };
}

const moment = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('agents in one container per user: asking', () => {
  it('has the manager start the user\'s container, then asks the agent through the door with that container\'s key', async () => {
    const host = containerHost();
    const { agents } = site(host);

    const client = await agents.clientFor('usr_alice', 'prj_shop');
    expect(host.calls).toHaveLength(0); // nothing is started until there is a question

    expect((await client.chat(CHAT)).content).toBe(`answer from ${ALICE_SHOP}`);

    expect(host.managerCalls()).toEqual([`PUT /v1/users/${ALICE}/agents/${ALICE_SHOP}`]);
    expect(host.doorCalls()[0]).toBe(`GET /u/${ALICE}/p/${CANARY_AGENT}/v1/models`);
    expect(host.doorCalls()).toContain(`POST /u/${ALICE}/p/${ALICE_SHOP}/v1/runs`);
    const key = `Bearer ${containerKeyFor(KEY_SECRET, ALICE)}`;
    for (const call of host.calls.filter((c) => c.url.startsWith(`${DOOR}/`))) {
      expect(call.authorization).toBe(key);
      expect(call.redirect).toBe('error');
      expect(call.path.startsWith(`/u/${ALICE}/`)).toBe(true);
    }
  });

  it('asks the manager before every question, because the container may have been stopped since', async () => {
    const host = containerHost();
    const { agents } = site(host);
    const client = await agents.clientFor('usr_alice', 'prj_shop');

    await client.chat(CHAT);
    host.running.delete(ALICE); // idle for ten minutes
    expect((await client.chat(CHAT)).content).toBe(`answer from ${ALICE_SHOP}`);
    await client.chat(CHAT);

    expect(host.managerCalls()).toEqual(Array(3).fill(`PUT /v1/users/${ALICE}/agents/${ALICE_SHOP}`));
    expect(host.gateway(ALICE).runStarts()).toHaveLength(3);
  });

  it('keeps all of one user\'s agents in that user\'s container, and another user\'s in another', async () => {
    const host = containerHost();
    const { agents } = site(host);

    expect((await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).content).toBe(`answer from ${ALICE_SHOP}`);
    expect((await (await agents.clientFor('usr_alice', 'prj_blog')).chat(CHAT)).content).toBe(`answer from ${ALICE_BLOG}`);
    expect((await (await agents.personalClientFor!('usr_alice')).chat(CHAT)).content).toBe(`answer from ${ALICE_OWN}`);
    expect((await (await agents.clientFor('usr_bob', 'prj_shop')).chat(CHAT)).content).toBe(`answer from ${BOB_SHOP}`);

    expect([...host.gateway(ALICE).homes].sort()).toEqual([ALICE_SHOP, ALICE_BLOG, ALICE_OWN].sort());
    expect([...host.gateway(BOB).homes]).toEqual([BOB_SHOP]);
    expect(ALICE).not.toBe(BOB);

    // No request for one user carries the other's key, or goes to the other's container.
    const keys = { [ALICE]: `Bearer ${containerKeyFor(KEY_SECRET, ALICE)}`, [BOB]: `Bearer ${containerKeyFor(KEY_SECRET, BOB)}` };
    expect(keys[ALICE]).not.toBe(keys[BOB]);
    for (const call of host.calls.filter((c) => c.url.startsWith(`${DOOR}/`))) {
      const container = call.path.split('/')[2] as string;
      expect(call.authorization).toBe(keys[container]);
    }
    // Neither the one shared key nor a per-agent key of the other way is ever sent.
    const sent = new Set(host.calls.map((c) => c.authorization));
    expect(sent.has(`Bearer ${SHARED_KEY}`)).toBe(false);
    expect(sent.has(`Bearer ${agentKeyFor(KEY_SECRET, ALICE_SHOP)}`)).toBe(false);
  });

  it('asks once more when the container stopped between the manager\'s answer and the question', async () => {
    const host = containerHost();
    const { agents } = site(host);
    let stops = 1;
    host.afterEnsure = (container) => {
      if (stops > 0) {
        stops -= 1;
        // Stopped right after the checks were made: the run itself meets the door's 503.
        const inner = host.gateway(container);
        const real = inner.fetch;
        inner.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
          if ((init.method ?? 'GET') === 'POST' && String(input).endsWith('/v1/runs')) {
            inner.fetch = real;
            return json({ error: { code: 'container_unreachable' } }, 503);
          }
          return real(input, init);
        }) as typeof fetch;
      }
    };

    expect((await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).content).toBe(`answer from ${ALICE_SHOP}`);
    expect(host.managerCalls()).toEqual(Array(2).fill(`PUT /v1/users/${ALICE}/agents/${ALICE_SHOP}`));
  });

  it('does not ask again when the door says the container failed after it got the question', async () => {
    const host = containerHost();
    const { agents } = site(host);
    host.afterEnsure = (container) => {
      const inner = host.gateway(container);
      const real = inner.fetch;
      inner.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
        // 502: the run may have started. A second one would have two runs write to one agent.
        if ((init.method ?? 'GET') === 'POST' && String(input).endsWith('/v1/runs')) return json({ error: { code: 'answer_failed' } }, 502);
        return real(input, init);
      }) as typeof fetch;
    };

    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(host.managerCalls()).toEqual([`PUT /v1/users/${ALICE}/agents/${ALICE_SHOP}`]);
  });

  it('gives up on an answer from a container that does not end, long before it could fill the memory', async () => {
    const host = containerHost();
    const { agents } = site(host);
    let sent = 0;
    host.afterEnsure = (container) => {
      const inner = host.gateway(container);
      const real = inner.fetch;
      inner.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
        if (!String(input).endsWith('/v1/toolsets')) return real(input, init);
        // A container that was taken over answers the question about its tools without end.
        const endless = new ReadableStream<Uint8Array>({
          pull(controller) {
            sent += 65_536;
            controller.enqueue(new Uint8Array(65_536).fill(0x20));
          },
        });
        return new Response(endless, { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
    };

    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(sent).toBeLessThan(SHORT_ANSWER_BYTES + 1024 * 1024);
    expect(host.gateway(ALICE).runStarts()).toHaveLength(0);
  });

  it('gives up after that one more try', async () => {
    const host = containerHost();
    const { agents } = site(host);
    // The manager says the container runs, the door never reaches it.
    host.afterEnsure = (container) => host.running.delete(container);

    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(host.managerCalls().length).toBeLessThanOrEqual(2);
    expect(host.gateway(ALICE).runStarts()).toHaveLength(0);
  });

  it('asks nothing when the manager cannot give the user a container now', async () => {
    for (const refuses of [{ status: 503, code: 'at_capacity' }, { status: 503, code: 'storage_full' }, { status: 409, code: 'wrong_isolation' }]) {
      const host = containerHost();
      host.refuses = refuses;
      const { agents } = site(host);
      await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
      expect(host.doorCalls()).toEqual([]);
    }
  });

  it('asks nothing when the manager is down', async () => {
    const host = containerHost();
    host.managerUp = false;
    const { agents } = site(host);
    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(host.doorCalls()).toEqual([]);
  });

  it('still refuses a gateway that does not keep one user\'s agents apart from each other', async () => {
    const host = containerHost();
    host.gateway(ALICE).multiplex = false;
    const { agents, logged } = site(host);

    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(host.gateway(ALICE).runStarts()).toHaveLength(0);
    expect(logged.some((line) => line.includes('not keeping agents apart'))).toBe(true);
  });

  it('still refuses an agent that has any tool besides its memory', async () => {
    const host = containerHost();
    host.gateway(ALICE).toolsets = () => ['memory', 'terminal'];
    const { agents } = site(host);

    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(host.gateway(ALICE).runStarts()).toHaveLength(0);
  });

  it('is not configured without the secret the container keys are derived from', async () => {
    const host = containerHost();
    const { agents } = site(host, {}, { agentKeySecret: null, apiKey: SHARED_KEY });
    expect(await agents.available()).toBe(false);
    await expect(agents.clientFor('usr_alice', 'prj_shop')).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(host.calls).toEqual([]);
  });
});

describe('agents in one container per user: looking without asking', () => {
  it('starts no container to say whether an agent is ready', async () => {
    const host = containerHost();
    const { agents } = site(host);

    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'pending' });
    expect(await agents.personalReadiness!('usr_alice')).toEqual({ gateway: true, agent: 'pending' });
    expect(host.running.size).toBe(0);
    expect(host.doorCalls()).toEqual([]);
    expect(host.managerCalls().every((call) => call.startsWith('GET '))).toBe(true);

    await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    host.running.delete(ALICE);
    host.calls.length = 0;

    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'ready' });
    expect(await agents.readiness!('usr_alice', 'prj_blog')).toEqual({ gateway: true, agent: 'pending' });
    expect(await agents.readiness!('usr_bob', 'prj_shop')).toEqual({ gateway: true, agent: 'pending' });
    expect(host.running.size).toBe(0);
    expect(host.doorCalls()).toEqual([]);
  });

  it('regression: does not take a healthy manager and an agent that was set up once for one that can answer', async () => {
    const host = containerHost();
    const { agents } = site(host);
    await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    // Another process of the site knows nothing of that.
    const { agents: fresh } = site(host);
    expect(await fresh.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'unchecked' });

    host.gateway(ALICE).toolsets = () => ['memory', 'terminal'];
    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'unavailable' });
    expect(await agents.readiness!('usr_alice', 'prj_blog')).toEqual({ gateway: true, agent: 'pending' });
  });

  it('says unavailable when the manager is down or does not use containers', async () => {
    const host = containerHost();
    const { agents } = site(host);
    host.managerUp = false;
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: false, agent: 'unavailable' });
    expect(await agents.available()).toBe(false);

    // A manager that keeps agents as profiles answers its health check, and 409 for the rest.
    const other = fakeHost();
    const mixed = site({ ...containerHost(), fetch: other.fetch } as ContainerHost);
    expect((await mixed.agents.readiness!('usr_alice', 'prj_shop')).agent).toBe('unavailable');
  });

  it('is available when the manager is healthy, without any container running', async () => {
    const host = containerHost();
    const { agents } = site(host);
    expect(await agents.available()).toBe(true);
    expect(host.managerCalls()).toEqual(['GET /v1/health']);
    expect(host.doorCalls()).toEqual([]);
  });
});

describe('agents in one container per user: runs left over from an earlier process', () => {
  it('records a run under its container and agent, and forgets it when it is over', async () => {
    const host = containerHost();
    const store = openStore({ path: ':memory:' });
    let release: (end: RunEnd) => void = () => undefined;
    host.gateway(ALICE).answer = () => new Promise<RunEnd>((resolve) => (release = resolve));
    const { agents } = site(host, { runs: store });

    const pending = (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    await moment();
    expect(store.listAgentRuns().map((run) => run.agentName)).toEqual([`${ALICE}/${ALICE_SHOP}`]);

    release('done');
    await pending;
    await moment();
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });

  it('starts the container again to stop a run that was left going', async () => {
    const host = containerHost();
    const store = openStore({ path: ':memory:' });
    const inner = host.gateway(ALICE);
    inner.homes.add(ALICE_SHOP);
    inner.served.add(ALICE_SHOP);
    inner.runs.set('run_left', { id: 'run_left', agent: ALICE_SHOP, body: {}, status: 'running', stopRequested: false });
    store.setAgentRunId(store.beginAgentRun(`${ALICE}/${ALICE_SHOP}`), 'run_left');

    const { agents, logged } = site(host, { runs: store });
    await moment(50);

    expect(host.managerCalls()).toEqual([`PUT /v1/users/${ALICE}/agents/${ALICE_SHOP}`]);
    expect(inner.stops).toEqual(['run_left']);
    expect(store.listAgentRuns()).toEqual([]);
    expect(logged.some((line) => line.includes('left over when the site last stopped'))).toBe(true);
    await agents.stop?.();
    store.close();
  });

  it('drops the record of a run from the other way of keeping agents apart, in both directions', async () => {
    const host = containerHost();
    const store = openStore({ path: ':memory:' });
    store.setAgentRunId(store.beginAgentRun(ALICE_SHOP), 'run_old'); // recorded while agents were profiles
    store.beginAgentRun('something/else');

    const { logged } = site(host, { runs: store });
    await moment();
    expect(store.listAgentRuns()).toEqual([]);
    expect(host.calls).toEqual([]);
    expect(logged.filter((line) => line.includes('another way of keeping agents apart'))).toHaveLength(2);

    // And back: with profiles, a run recorded in a container is not looked for on the one gateway.
    const profiles = fakeHost();
    store.setAgentRunId(store.beginAgentRun(`${ALICE}/${ALICE_SHOP}`), 'run_new');
    createHermesAgents({ hermes: hermesConfig(), model: MODEL_LIMITS, fetch: profiles.fetch, logger: { info: () => undefined, warn: () => undefined, error: () => undefined }, runs: store }).recover!();
    await moment();
    expect(store.listAgentRuns()).toEqual([]);
    expect(profiles.calls).toEqual([]);
    store.close();
  });
});

describe('reading an answer of the agent host', () => {
  it('reads JSON up to the size it is given', async () => {
    expect(await readJson(json({ a: 1 }), 64)).toEqual({ a: 1 });
    await expect(readJson(json({ a: 'x'.repeat(100) }), 64)).rejects.toThrow(/too large/);
    await expect(readJson(new Response('not json'), 64)).rejects.toThrow();
    await expect(readJson(new Response(null, { status: 200 }), 64)).rejects.toThrow();
  });

  it('refuses an answer that says it is too large without reading it', async () => {
    let read = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        read = true;
        controller.close();
      },
    });
    await expect(readJson(new Response(body, { headers: { 'content-length': String(RUN_ANSWER_BYTES + 1) } }), RUN_ANSWER_BYTES)).rejects.toThrow(/too large/);
    expect(read).toBe(false);
  });

  it('stops reading an answer that goes on past the size', async () => {
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1024;
        controller.enqueue(new Uint8Array(1024).fill(0x20));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readJson(new Response(body), 16 * 1024)).rejects.toThrow(/too large/);
    expect(sent).toBeLessThan(64 * 1024);
    expect(cancelled).toBe(true);
  });
});
