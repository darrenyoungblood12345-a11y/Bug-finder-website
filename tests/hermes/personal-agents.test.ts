import { describe, expect, it } from 'vitest';
import { AgentBusyError, InferenceUnavailableError } from '../../src/core/errors.ts';
import { CANARY_AGENT, MAX_IN_LINE_PER_AGENT, createHermesAgents } from '../../src/hermes/agents.ts';
import { agentKeyFor, agentNameFor, personalAgentNameFor } from '../../src/hermes/names.ts';
import { CHAT, GATEWAY, KEY_SECRET, MANAGER, MODEL_LIMITS, fakeHost, fakeTime, hermesConfig, json } from './helpers.ts';
import type { FakeHost, RunEnd } from './helpers.ts';

const NAME = personalAgentNameFor('usr_alice');

function directory(host: FakeHost, overrides: Parameters<typeof hermesConfig>[0] = {}) {
  const waits: number[] = [];
  const time = fakeTime();
  const agents = createHermesAgents({
    hermes: hermesConfig(overrides),
    model: { ...MODEL_LIMITS, timeoutMs: 3_600_000 },
    fetch: host.fetch,
    sleep: async (ms) => {
      waits.push(ms);
    },
    client: { sleep: time.sleep, now: time.now, settleMs: 3_600_000 },
  });
  return { agents, waits };
}

const moment = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const steps = (host: FakeHost) => host.calls.map((c) => `${c.method} ${c.path}`);

describe('personal agents: the same guarantees as project agents', () => {
  it('checks separation, creates the agent, checks its tools, and only then asks', async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    const client = await agents.personalClientFor('usr_alice');
    expect(host.calls).toHaveLength(0);
    expect((await client.chat(CHAT)).content).toBe(`answer from ${NAME}`);
    expect(steps(host).slice(0, 4)).toEqual([`GET /p/${CANARY_AGENT}/v1/models`, `PUT /v1/agents/${NAME}`, `GET /p/${NAME}/v1/toolsets`, `POST /p/${NAME}/v1/runs`]);

    // Every later question is checked again; the agent is not created again.
    host.calls.length = 0;
    await client.chat(CHAT);
    expect(steps(host).slice(0, 3)).toEqual([`GET /p/${CANARY_AGENT}/v1/models`, `GET /p/${NAME}/v1/toolsets`, `POST /p/${NAME}/v1/runs`]);
    expect(host.managerCalls()).toHaveLength(0);
  });

  it("is one agent per user, apart from other users' and from the user's project agents", async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    await (await agents.personalClientFor('usr_alice')).chat(CHAT);
    await (await agents.personalClientFor('usr_bob')).chat(CHAT);
    await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    expect(host.runStarts().map((c) => c.url)).toEqual([NAME, personalAgentNameFor('usr_bob'), agentNameFor('usr_alice', 'prj_shop')].map((n) => `${GATEWAY}/p/${n}/v1/runs`));
    expect(host.homes.size).toBe(3);
    for (const call of host.calls) expect(call.url).not.toMatch(/alice|bob|shop/);
  });

  it('is not used when the gateway does not keep agents apart, or when it has another tool', async () => {
    const mixed = fakeHost();
    mixed.multiplex = false;
    await expect((await directory(mixed).agents.personalClientFor('usr_alice')).chat(CHAT)).rejects.toThrow('not set up to keep agents apart');
    expect(mixed.managerCalls()).toHaveLength(0);
    expect(mixed.runStarts()).toHaveLength(0);

    const tooled = fakeHost();
    tooled.toolsets = () => ['memory', 'terminal'];
    await expect((await directory(tooled).agents.personalClientFor('usr_alice')).chat(CHAT)).rejects.toThrow('tools it must not have');
    expect(tooled.runStarts()).toHaveLength(0);
  });

  it('answers one question at a time, lets the rest wait in line, and shares the site with a project agent in turn', async () => {
    const host = fakeHost();
    const releases: Array<(end: RunEnd) => void> = [];
    host.answer = (agent) => (agent === NAME ? new Promise<RunEnd>((resolve) => releases.push(resolve)) : 'from the project agent');
    const { agents } = directory(host);
    const personal = () => agents.personalClientFor('usr_alice');
    const pending: Array<Promise<{ content: string }>> = [];
    for (let i = 0; i < MAX_IN_LINE_PER_AGENT; i++) pending.push((await personal()).chat(CHAT));
    await expect((await personal()).chat(CHAT)).rejects.toBeInstanceOf(AgentBusyError);
    await moment();
    expect(host.runStarts()).toHaveLength(1);
    // The project agent's question came second on the site, so it is answered second.
    let projectAnswered = false;
    const project = (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT).then((r) => {
      projectAnswered = true;
      return r;
    });
    await moment();
    expect(projectAnswered).toBe(false);
    expect(host.runStarts()).toHaveLength(1);
    releases[0]!('answer 1');
    expect((await project).content).toBe('from the project agent');
    for (let i = 1; i < MAX_IN_LINE_PER_AGENT; i++) {
      await moment();
      releases[i]!(`answer ${i + 1}`);
    }
    expect((await Promise.all(pending)).map((r) => r.content)).toEqual(pending.map((_, i) => `answer ${i + 1}`));
  });

  it("waits for the clean-up of one question's session before the next question starts", async () => {
    const host = fakeHost();
    const original = host.fetch;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    host.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'DELETE') await held;
      return original(input, init);
    }) as typeof fetch;
    const client = await directory(host).agents.personalClientFor('usr_alice');
    await client.chat(CHAT); // the answer does not wait for the clean-up
    const second = client.chat(CHAT);
    await moment();
    expect(host.runStarts()).toHaveLength(1);
    release();
    await second;
    expect(host.runStarts()).toHaveLength(2);
  });

  it('waits for a new home the gateway does not serve yet, and creates a removed one again', async () => {
    const slow = fakeHost();
    slow.serveAfterAttempts = 2;
    const first = directory(slow);
    expect((await (await first.agents.personalClientFor('usr_alice')).chat(CHAT)).content).toBe(`answer from ${NAME}`);
    expect(first.waits).toHaveLength(2);

    const host = fakeHost();
    const client = await directory(host).agents.personalClientFor('usr_alice');
    await client.chat(CHAT);
    host.homes.delete(NAME);
    host.served.delete(NAME);
    expect((await client.chat(CHAT)).content).toBe(`answer from ${NAME}`);
    expect(host.managerCalls()).toHaveLength(2);
  });

  it('uses its own key when keys are per agent', async () => {
    const host = fakeHost();
    host.keyFor = (agent) => agentKeyFor(KEY_SECRET, agent);
    const { agents } = directory(host, { apiKey: null, agentKeySecret: KEY_SECRET });
    await (await agents.personalClientFor('usr_alice')).chat(CHAT);
    expect(host.runStarts()[0]!.authorization).toBe(`Bearer ${agentKeyFor(KEY_SECRET, NAME)}`);
  });

  it('is an outage when the host cannot create it, while project agents carry on', async () => {
    for (const personal of ['no-instructions', 'unknown'] as const) {
      const host = fakeHost();
      host.personal = personal;
      const { agents } = directory(host);
      await expect((await agents.personalClientFor('usr_alice')).chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
      expect(host.runStarts()).toHaveLength(0);
      await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).resolves.toBeDefined();
    }
  });

  it('never calls out when no agent host is configured', async () => {
    const host = fakeHost();
    const { agents } = directory(host, { baseUrl: null });
    await expect(agents.personalClientFor('usr_alice')).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(await agents.personalReadiness!('usr_alice')).toEqual({ gateway: false, agent: 'unavailable' });
    expect(host.calls).toHaveLength(0);
  });
});

describe('personal agent readiness', () => {
  it('is pending before the first question and ready after it, and creates nothing itself', async () => {
    const host = fakeHost();
    const { agents } = directory(host);
    expect(await agents.personalReadiness!('usr_alice')).toEqual({ gateway: true, agent: 'pending' });
    expect(host.homes.size).toBe(0);
    await (await agents.personalClientFor('usr_alice')).chat(CHAT);
    expect(await agents.personalReadiness!('usr_alice')).toEqual({ gateway: true, agent: 'ready' });
    expect(await agents.personalReadiness!('usr_bob')).toEqual({ gateway: true, agent: 'pending' });
  });

  it('is unavailable, not pending, when this host could not create it; project agents are unaffected', async () => {
    for (const personal of ['no-instructions', 'unknown'] as const) {
      const host = fakeHost();
      host.personal = personal;
      const { agents } = directory(host);
      expect(await agents.personalReadiness!('usr_alice'), personal).toEqual({ gateway: true, agent: 'unavailable' });
      expect(await agents.readiness!('usr_alice', 'prj_shop'), personal).toEqual({ gateway: true, agent: 'pending' });
    }
  });

  it('is unavailable when the manager or the gateway is down, or the agent has another tool', async () => {
    const noManager = fakeHost();
    noManager.managerUp = false;
    expect(await directory(noManager).agents.personalReadiness!('usr_alice')).toEqual({ gateway: true, agent: 'unavailable' });

    const noGateway = fakeHost();
    noGateway.gatewayUp = false;
    expect(await directory(noGateway).agents.personalReadiness!('usr_alice')).toEqual({ gateway: false, agent: 'unavailable' });

    const tooled = fakeHost();
    const { agents } = directory(tooled);
    await (await agents.personalClientFor('usr_alice')).chat(CHAT);
    tooled.toolsets = () => ['memory', 'web'];
    expect(await agents.personalReadiness!('usr_alice')).toEqual({ gateway: true, agent: 'unavailable' });
  });

  it('never throws when the manager answers nonsense', async () => {
    const host = fakeHost();
    const original = host.fetch;
    host.fetch = (async (input: string | URL | Request, init?: RequestInit) => (String(input).startsWith(MANAGER) ? json(['ok']) : original(input, init))) as typeof fetch;
    expect(await directory(host).agents.personalReadiness!('usr_alice')).toEqual({ gateway: true, agent: 'unavailable' });
  });
});
