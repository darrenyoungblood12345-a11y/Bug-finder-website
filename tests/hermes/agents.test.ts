import { describe, expect, it } from 'vitest';
import { AgentBusyError, InferenceUnavailableError } from '../../src/core/errors.ts';
import { CANARY_AGENT, MAX_IN_LINE_PER_AGENT, createHermesAgents } from '../../src/hermes/agents.ts';
import { agentKeyFor, agentNameFor, isAgentName } from '../../src/hermes/names.ts';
import { CHAT, GATEWAY, KEY_SECRET, MANAGER, MANAGER_SECRET, MODEL_LIMITS, NO_REPLY, SHARED_KEY, fakeHost, fakeTime, hermesConfig, json } from './helpers.ts';
import type { FakeHost, RunEnd } from './helpers.ts';

function directory(host: FakeHost, overrides: Parameters<typeof hermesConfig>[0] = {}, limits: Partial<typeof MODEL_LIMITS> = {}) {
  const waits: number[] = [];
  const errors: string[] = [];
  const time = fakeTime();
  const agents = createHermesAgents({
    hermes: hermesConfig(overrides),
    model: { ...MODEL_LIMITS, timeoutMs: 3_600_000, ...limits },
    fetch: host.fetch,
    logger: { info: () => undefined, warn: (m) => errors.push(m), error: (m) => errors.push(m) },
    sleep: async (ms) => {
      waits.push(ms);
    },
    client: { sleep: time.sleep, now: time.now, settleMs: 3_600_000 },
  });
  return { agents, waits, errors };
}

const moment = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('agent directory: one agent per user and project', () => {
  it('creates the agent through the manager on first use, and only then', async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    const name = agentNameFor('usr_alice', 'prj_shop');

    const client = await agents.clientFor('usr_alice', 'prj_shop');
    expect(host.calls).toHaveLength(0); // nothing is created until there is a question

    expect((await client.chat(CHAT)).content).toBe(`answer from ${name}`);
    expect(host.managerCalls().map((c) => `${c.method} ${c.url}`)).toEqual([`PUT ${MANAGER}/v1/agents/${name}`]);
    expect(host.runStarts().map((c) => c.url)).toEqual([`${GATEWAY}/p/${name}/v1/runs`]);

    await client.chat(CHAT);
    await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    expect(host.managerCalls()).toHaveLength(1);
    expect(host.runStarts()).toHaveLength(3);
  });

  it('sends each user, and each project of one user, to a different agent home', async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    const pairs: Array<[string, string]> = [
      ['usr_alice', 'prj_shop'],
      ['usr_alice', 'prj_blog'],
      ['usr_bob', 'prj_shop'],
    ];
    const answers = [];
    for (const [user, project] of pairs) answers.push((await (await agents.clientFor(user, project)).chat(CHAT)).content);

    const names = pairs.map(([user, project]) => agentNameFor(user, project));
    expect(new Set(names).size).toBe(3);
    expect(answers).toEqual(names.map((n) => `answer from ${n}`));
    expect([...host.homes].sort()).toEqual([...names].sort());
    expect(host.runStarts().map((c) => c.url)).toEqual(names.map((n) => `${GATEWAY}/p/${n}/v1/runs`));
    // The request names the agent and nothing about the user or project.
    for (const call of host.calls) {
      expect(call.url).not.toMatch(/alice|bob|shop|blog/);
      expect(JSON.stringify(call.body ?? {})).not.toMatch(/usr_|prj_/);
    }
  });

  it('keeps the two secrets apart: the manager secret goes to the manager, the agent key to the gateway', async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    await agents.available();
    expect(host.calls.length).toBeGreaterThan(4);
    for (const call of host.calls) {
      expect(call.authorization).toBe(call.url.startsWith(MANAGER) ? `Bearer ${MANAGER_SECRET}` : `Bearer ${SHARED_KEY}`);
      expect(call.redirect).toBe('error');
    }
  });

  it('uses a key of its own for every agent when keys are per agent', async () => {
    const host = fakeHost();
    host.keyFor = (agent) => agentKeyFor(KEY_SECRET, agent);
    const { agents } = directory(host, { apiKey: null, agentKeySecret: KEY_SECRET });
    const alice = agentNameFor('usr_alice', 'prj_shop');
    const bob = agentNameFor('usr_bob', 'prj_shop');
    expect((await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).content).toBe(`answer from ${alice}`);
    expect((await (await agents.clientFor('usr_bob', 'prj_shop')).chat(CHAT)).content).toBe(`answer from ${bob}`);
    const keys = host.runStarts().map((c) => c.authorization);
    expect(keys).toEqual([`Bearer ${agentKeyFor(KEY_SECRET, alice)}`, `Bearer ${agentKeyFor(KEY_SECRET, bob)}`]);
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe('agent directory: it refuses a host that would mix agents up', () => {
  it('checks before every question that the gateway does not serve a name no agent can have', async () => {
    expect(isAgentName(CANARY_AGENT)).toBe(false);
    const host = fakeHost();
    const { agents } = directory(host);
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    await client.chat(CHAT);
    await client.chat(CHAT);
    const probes = host.calls.filter((c) => c.path === `/p/${CANARY_AGENT}/v1/models`);
    expect(probes).toHaveLength(2);
    // The probe comes before anything is created or asked.
    expect(host.calls[0]).toBe(probes[0]);
  });

  it('uses no agent at all when the gateway serves every name from one home', async () => {
    const host = fakeHost();
    host.multiplex = false; // profile multiplexing off: every name reaches the default home
    const { agents, errors } = directory(host);
    expect(await agents.available()).toBe(false);
    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('not set up to keep agents apart');
    await expect((await agents.clientFor('usr_bob', 'prj_shop')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(host.runStarts()).toHaveLength(0);
    expect(host.managerCalls()).toHaveLength(0);
    expect(errors.join('\n')).toContain('multiplex_profiles');
  });

  it('notices when a gateway that kept agents apart stops doing so', async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    await client.chat(CHAT);
    host.multiplex = false;
    await expect(client.chat(CHAT)).rejects.toThrow('not set up to keep agents apart');
    expect(host.runStarts()).toHaveLength(1);
  });

  it('refuses an agent that has any tool besides its memory', async () => {
    for (const toolsets of [['memory', 'terminal'], ['terminal'], ['memory', 'cronjob', 'file']]) {
      const host = fakeHost();
      host.toolsets = () => toolsets;
      const { agents, errors } = directory(host);
      await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('tools it must not have');
      expect(host.runStarts()).toHaveLength(0);
      expect(errors.join('\n')).toContain(toolsets.find((t) => t !== 'memory') as string);
    }
  });

  it("refuses an agent whose tools cannot be read, and accepts one with no tools at all", async () => {
    const unreadable = fakeHost();
    const original = unreadable.fetch;
    unreadable.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith('/v1/toolsets') ? json({ object: 'list', tools: 'changed shape' }) : original(input, init)) as typeof fetch;
    await expect((await directory(unreadable).agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('tools could not be checked');
    expect(unreadable.runStarts()).toHaveLength(0);

    const none = fakeHost();
    none.toolsets = () => [];
    await expect((await directory(none).agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).resolves.toMatchObject({ content: expect.stringContaining('answer from') });
  });

  it('checks the tools again before every question', async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    await client.chat(CHAT);
    host.toolsets = () => ['memory', 'terminal'];
    await expect(client.chat(CHAT)).rejects.toThrow('tools it must not have');
    expect(host.runStarts()).toHaveLength(1);
  });
});

describe('agent directory: outages', () => {
  it('is an outage when the manager cannot be reached, refuses, or answers nonsense', async () => {
    const down = fakeHost();
    down.managerUp = false;
    await expect((await directory(down).agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('agent manager could not be reached');
    expect(down.runStarts()).toHaveLength(0);

    const refusing = fakeHost();
    refusing.managerStatus = 503;
    await expect((await directory(refusing).agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('status 503');
    expect(refusing.runStarts()).toHaveLength(0);

    const lying = fakeHost();
    const original = lying.fetch;
    lying.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith(MANAGER) ? json({ name: 'bf-ffffffffffffffffffffffff', created: true }, 201) : original(input, init)) as typeof fetch;
    const error = await (await directory(lying).agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InferenceUnavailableError);
    expect((error as Error).message).toContain('could not be read');
  });

  it("passes on an agent's failed or empty answer as an outage and does not retry it", async () => {
    for (const end of [{ failed: 'API call failed after 3 retries: Connection error.' }, NO_REPLY] as RunEnd[]) {
      const host = fakeHost();
      host.answer = () => end;
      const { agents } = directory(host);
      await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
      expect(host.runStarts()).toHaveLength(1);
    }
  });

  it('is an outage when the gateway is down, and says so in `available`', async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    expect(await agents.available()).toBe(true);
    host.gatewayUp = false;
    expect(await agents.available()).toBe(false);
    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('could not be reached');
  });

  it('asks the manager again when the gateway no longer knows an agent it served before', async () => {
    const host = fakeHost();
    const { agents, waits } = directory(host);
    const name = agentNameFor('usr_alice', 'prj_shop');
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    await client.chat(CHAT);

    // The home was removed on the host; this process still remembers it.
    host.homes.delete(name);
    host.served.delete(name);
    expect((await client.chat(CHAT)).content).toBe(`answer from ${name}`);
    expect(host.managerCalls()).toHaveLength(2);
    expect(host.homes.has(name)).toBe(true);
    expect(waits).toEqual([]);
  });

  it('waits for a new agent that the gateway does not serve straight away', async () => {
    const host = fakeHost();
    host.serveAfterAttempts = 2;
    const { agents, waits } = directory(host);
    const name = agentNameFor('usr_alice', 'prj_shop');
    expect((await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).content).toBe(`answer from ${name}`);
    expect(waits).toHaveLength(2);
    expect(host.managerCalls()).toHaveLength(1);
    expect(host.runStarts()).toHaveLength(1);
  });

  it('gives up with an outage when a new agent is never served', async () => {
    const host = fakeHost();
    host.serveAfterAttempts = 1000;
    const { agents, waits } = directory(host);
    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('not serving it yet');
    expect(waits).toHaveLength(3);
    expect(host.managerCalls()).toHaveLength(1);
    expect(host.runStarts()).toHaveLength(0);
  });

  it('does not treat other refusals as "no such agent"', async () => {
    const host = fakeHost();
    host.keyFor = () => 'another-key-entirely-000000000000000000';
    const { agents, waits } = directory(host);
    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('status 401');
    expect(host.runStarts()).toHaveLength(0);
    expect(host.managerCalls()).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('is not configured, and never calls out, when a setting is missing', async () => {
    for (const missing of [{ baseUrl: null }, { managerUrl: null }, { managerSecret: null }, { apiKey: null, agentKeySecret: null }]) {
      const host = fakeHost();
      const { agents } = directory(host, missing);
      expect(agents.describe()).toEqual({ configured: false, kind: 'hermes' });
      expect(await agents.available()).toBe(false);
      await expect(agents.clientFor('usr_alice', 'prj_shop')).rejects.toBeInstanceOf(InferenceUnavailableError);
      expect(host.calls).toHaveLength(0);
    }
  });
});

describe('agent directory: one writer per agent home', () => {
  /** Runs stay "running" until the test releases them, in the order they were started. */
  function gated(host: FakeHost) {
    const releases: Array<(end: RunEnd) => void> = [];
    host.answer = () => new Promise<RunEnd>((resolve) => releases.push(resolve));
    const running = () => [...host.runs.values()].filter((r) => r.status === 'running' || r.status === 'stopping');
    return { releases, running };
  }

  it('answers one question at a time for the same agent, also across separate client objects', async () => {
    const host = fakeHost();
    const gate = gated(host);
    const { agents } = directory(host);
    const first = await agents.clientFor('usr_alice', 'prj_shop');
    const second = await agents.clientFor('usr_alice', 'prj_shop');
    const pending = [first.chat(CHAT), second.chat(CHAT)];
    await moment();
    expect(host.runStarts()).toHaveLength(1); // the second question has not been sent
    expect(gate.running()).toHaveLength(1);
    gate.releases[0]!('one');
    await moment();
    expect(host.runStarts()).toHaveLength(2);
    expect(gate.running()).toHaveLength(1);
    gate.releases[1]!('two');
    expect((await Promise.all(pending)).map((r) => r.content)).toEqual(['one', 'two']);
    expect(host.managerCalls()).toHaveLength(1);
  });

  it('answers one question at a time on the whole site, in the order the questions came', async () => {
    const host = fakeHost();
    const gate = gated(host);
    const { agents } = directory(host);
    const pending = [(await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT), (await agents.clientFor('usr_bob', 'prj_shop')).chat(CHAT), (await agents.clientFor('usr_alice', 'prj_blog')).chat(CHAT)];
    const order = [agentNameFor('usr_alice', 'prj_shop'), agentNameFor('usr_bob', 'prj_shop'), agentNameFor('usr_alice', 'prj_blog')];
    for (const [index, name] of order.entries()) {
      await moment();
      // Every agent is served by the same model: the others wait, none is turned away.
      expect(gate.running().map((r) => r.agent)).toEqual([name]);
      expect(host.runStarts()).toHaveLength(index + 1);
      gate.releases[index]!(`answer ${index + 1}`);
    }
    expect((await Promise.all(pending)).map((r) => r.content)).toEqual(['answer 1', 'answer 2', 'answer 3']);
  });

  it('lets the next agent in when a question fails', async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    host.answer = (agent) => (agent === agentNameFor('usr_alice', 'prj_shop') ? { failed: 'model down' } : 'still answered');
    const failing = (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    const next = (await agents.clientFor('usr_bob', 'prj_shop')).chat(CHAT);
    await expect(failing).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect((await next).content).toBe('still answered');
  });

  it('lets questions wait in line, and turns one away as busy only when the line is full', async () => {
    expect(MAX_IN_LINE_PER_AGENT).toBeGreaterThanOrEqual(5);
    const host = fakeHost();
    const gate = gated(host);
    const { agents } = directory(host);
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    const pending = Array.from({ length: MAX_IN_LINE_PER_AGENT }, () => client.chat(CHAT));
    const refused = client.chat(CHAT);
    await expect(refused).rejects.toBeInstanceOf(AgentBusyError);
    // Busy is still an outage to a caller that knows nothing more specific.
    await expect(refused).rejects.toBeInstanceOf(InferenceUnavailableError);
    for (let i = 0; i < MAX_IN_LINE_PER_AGENT; i++) {
      await moment();
      expect(host.runStarts()).toHaveLength(i + 1);
      gate.releases[i]!(`answer ${i + 1}`);
    }
    expect((await Promise.all(pending)).map((r) => r.content)).toEqual(pending.map((_, i) => `answer ${i + 1}`));
    // The line is free again afterwards.
    const after = client.chat(CHAT);
    await moment();
    gate.releases[MAX_IN_LINE_PER_AGENT]!('after');
    expect((await after).content).toBe('after');
  });

  it('carries on after a failed turn', async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    host.answer = () => ({ failed: 'model down' });
    await expect(client.chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    host.answer = () => 'back again';
    expect((await client.chat(CHAT)).content).toBe('back again');
  });

  it('keeps the agent to itself after a timeout until Hermes has really stopped the run', async () => {
    const host = fakeHost();
    host.cancelOnStop = false; // the stopped run takes a while to wind down
    let releaseFirst: (end: RunEnd) => void = () => undefined;
    let asked = 0;
    host.answer = () => {
      asked += 1;
      return asked === 1 ? new Promise<RunEnd>((resolve) => (releaseFirst = resolve)) : 'second answer';
    };
    const running = () => [...host.runs.values()].filter((r) => r.status === 'running' || r.status === 'stopping');
    const { agents } = directory(host, {}, { timeoutMs: 4000 });
    const client = await agents.clientFor('usr_alice', 'prj_shop');

    // The first question times out: its user gets the outage straight away.
    await expect(client.chat(CHAT)).rejects.toThrow('did not answer in time');
    expect(host.stops).toHaveLength(1);
    expect(running()).toHaveLength(1); // Hermes is still winding the first run down

    // A second question must not reach the agent while that is going on.
    let secondDone = false;
    const second = client.chat(CHAT).then((r) => {
      secondDone = true;
      return r;
    });
    second.catch(() => undefined);
    await moment(40);
    expect(host.runStarts()).toHaveLength(1);
    expect(secondDone).toBe(false);

    // Hermes reports the first run ended: only now does the second question go out.
    releaseFirst('never shown');
    expect((await second).content).toBe('second answer');
    expect([...host.runs.values()][0]!.status).toBe('cancelled');
    expect(host.runStarts()).toHaveLength(2);
    // What Hermes stored of the abandoned run was removed before the next one started.
    expect(host.deletedSessions[0]).toBe([...host.runs.keys()][0]);
  });
});
