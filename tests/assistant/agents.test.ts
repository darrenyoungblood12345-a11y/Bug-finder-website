import { describe, expect, it } from 'vitest';
import { AGENT_BUSY_TEXT, AGENT_CONTRADICTED_TEXT, AGENT_OUTAGE_TEXT, FIXTURE_PREFIX, createAssistantService } from '../../src/assistant/index.ts';
import { AGENT_MEMORY_RULES, ASSISTANT_SYSTEM_PROMPT } from '../../src/assistant/prompt.ts';
import { AgentBusyError, InferenceUnavailableError, NotFoundError } from '../../src/core/errors.ts';
import type { AgentDirectory } from '../../src/core/ports.ts';
import { SHA_1, addRun, failResult, fakeModel, fakeReviews, openFinding, promptText, world } from './helpers.ts';
import type { FakeModel } from './helpers.ts';

/** A stand-in agent host: one fake model per (user, project), created on first use. */
function fakeAgents(options: { up?: boolean; failClientFor?: boolean } = {}) {
  const clients = new Map<string, FakeModel>();
  const asked: Array<[string, string]> = [];
  const directory: AgentDirectory & { clients: typeof clients; asked: typeof asked } = {
    clients,
    asked,
    describe: () => ({ configured: true, kind: 'hermes' }),
    available: async () => options.up !== false,
    async personalClientFor() {
      throw new InferenceUnavailableError('This stand-in has no personal agents');
    },
    async clientFor(userId, projectId) {
      asked.push([userId, projectId]);
      if (options.failClientFor) throw new InferenceUnavailableError('The agent manager could not be reached');
      const key = `${userId}/${projectId}`;
      let client = clients.get(key);
      if (!client) {
        client = fakeModel({ reply: () => `answer of the agent for ${key}` });
        clients.set(key, client);
      }
      return client;
    },
  };
  return directory;
}

describe('assistant with personal agents', () => {
  it("answers through the asking user's own agent for that project, never through the bare model", async () => {
    const w = world();
    const model = fakeModel();
    const agents = fakeAgents();
    const assistant = createAssistantService({ store: w.store, model, agents, reviews: fakeReviews(w.store), mode: 'live' });

    const [reply] = await assistant.ask(w.alice, w.project.id, 'How are we doing?');
    expect(reply!.source).toBe('agent');
    expect(reply!.content).toBe(`answer of the agent for ${w.alice.id}/${w.project.id}`);
    expect(agents.asked).toEqual([[w.alice.id, w.project.id]]);
    expect(model.requests).toHaveLength(0);
  });

  it("holds the agent's claims to the records too", async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const finding = openFinding(w.store, w.project, run);
    const agents = fakeAgents();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' });
    const client = (await agents.clientFor(w.alice.id, w.project.id)) as FakeModel;
    for (const reply of [`The session cookie check passed [${run.id}].`, `[${finding.id}] was fixed.`, `Status of [${finding.id}]: verified_fixed`]) {
      client.reply = () => reply;
      const [shown] = await assistant.ask(w.alice, w.project.id, 'How did it go?');
      expect(shown!.source).toBe('records');
      expect(shown!.content.startsWith(AGENT_CONTRADICTED_TEXT)).toBe(true);
    }
    client.reply = () => 'Everything passed.';
    const [uncited] = await assistant.ask(w.alice, w.project.id, 'How did it go?');
    expect(uncited!.source).toBe('agent');
    expect(uncited!.content).toContain('Not checked against the records: 1 statement(s)');
  });

  it('keeps users apart, and keeps the projects of one user apart', async () => {
    const w = world();
    const agents = fakeAgents();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' });
    const aliceRun = addRun(w.store, w.project, { sha: SHA_1, results: [failResult('alice-shop-detail')] });
    openFinding(w.store, w.project, aliceRun);
    addRun(w.store, w.otherProject, { sha: SHA_1, results: [failResult('alice-blog-detail')] });
    addRun(w.store, w.bobProject, { sha: SHA_1, results: [failResult('bob-app-detail')] });

    await assistant.ask(w.alice, w.project.id, 'What is open?');
    await assistant.ask(w.alice, w.otherProject.id, 'What is open?');
    await assistant.ask(w.bob, w.bobProject.id, 'What is open?');

    expect([...agents.clients.keys()]).toEqual([`${w.alice.id}/${w.project.id}`, `${w.alice.id}/${w.otherProject.id}`, `${w.bob.id}/${w.bobProject.id}`]);
    const seenBy = (key: string) => promptText(agents.clients.get(key)!.requests[0]!);
    const shop = seenBy(`${w.alice.id}/${w.project.id}`);
    const blog = seenBy(`${w.alice.id}/${w.otherProject.id}`);
    const bobs = seenBy(`${w.bob.id}/${w.bobProject.id}`);
    expect(shop).toContain('alice-shop-detail');
    expect(shop).not.toMatch(/alice-blog-detail|bob-app-detail/);
    expect(blog).toContain('alice-blog-detail');
    expect(blog).not.toMatch(/alice-shop-detail|bob-app-detail/);
    expect(bobs).toContain('bob-app-detail');
    expect(bobs).not.toMatch(/alice-shop-detail|alice-blog-detail/);
    for (const client of agents.clients.values()) expect(client.requests).toHaveLength(1);
  });

  it("never reaches for an agent when the project is not the asking user's", async () => {
    const w = world();
    const agents = fakeAgents();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' });
    await expect(assistant.ask(w.bob, w.project.id, 'Tell me about this project')).rejects.toBeInstanceOf(NotFoundError);
    await expect(assistant.ask(w.alice, 'prj_does_not_exist', 'Hello?')).rejects.toBeInstanceOf(NotFoundError);
    expect(agents.asked).toEqual([]);
    expect(w.store.listAssistantMessages(w.bob.id, w.project.id, { limit: 10 })).toEqual([]);
  });

  it('tells the agent what its memory is for, on top of the usual rules', async () => {
    const w = world();
    const agents = fakeAgents();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, 'Hello');
    const system = agents.clients.get(`${w.alice.id}/${w.project.id}`)!.requests[0]!.system;
    expect(system.startsWith(ASSISTANT_SYSTEM_PROMPT)).toBe(true);
    expect(system).toContain(AGENT_MEMORY_RULES);
    expect(system).toMatch(/If your memory and the <records> block disagree, the <records> block is right/);

    // The bare model, which has no memory, is not told about one.
    const model = fakeModel();
    const plain = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await plain.ask(w.alice, w.project.id, 'Hello');
    expect(model.requests[0]!.system).toBe(ASSISTANT_SYSTEM_PROMPT);
  });

  it("still checks the agent's citations against this user's records", async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const bobRun = addRun(w.store, w.bobProject, { sha: SHA_1, results: [failResult()] });
    const agents = fakeAgents();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, 'warm up');
    agents.clients.get(`${w.alice.id}/${w.project.id}`)!.reply = () => `Your run [${run.id}] failed, and I remember [${bobRun.id}] too.`;
    const [reply] = await assistant.ask(w.alice, w.project.id, 'And now?');
    expect(reply!.citations).toEqual([{ type: 'run', id: run.id }]);
  });

  it("answers from the records, with a notice, when the agent cannot be reached or cannot finish", async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });

    for (const agents of [fakeAgents({ failClientFor: true }), fakeAgents()]) {
      const model = fakeModel();
      const assistant = createAssistantService({ store: w.store, model, agents, reviews: fakeReviews(w.store), mode: 'live' });
      if (!agents.asked.length) {
        // second case: the agent exists but its model is down
        const original = agents.clientFor.bind(agents);
        agents.clientFor = async (userId, projectId) => {
          const client = (await original(userId, projectId)) as FakeModel;
          client.reply = () => {
            throw new InferenceUnavailableError('The agent could not finish an answer');
          };
          return client;
        };
      }
      const replies = await assistant.ask(w.alice, w.project.id, 'What changed?');
      expect(replies.map((r) => r.source)).toEqual(['outage', 'records']);
      expect(replies[0]!.content).toBe(AGENT_OUTAGE_TEXT);
      expect(replies[1]!.content).toContain(`[${run.id}]`);
      // No quiet fallback to the bare model, or to anything else.
      expect(model.requests).toHaveLength(0);
    }
  });

  it("waits for the agent's turn before it reads the records for the prompt, and says so when the turn does not come", async () => {
    const w = world();
    const agents = fakeAgents();
    const client = Object.assign(fakeModel(), { waitForTurn: async () => void w.store.addProjectNote({ userId: w.alice.id, projectId: w.project.id, body: 'written while waiting', author: 'user' }) });
    agents.clientFor = async () => client;
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' });
    expect((await assistant.ask(w.alice, w.project.id, 'What changed?')).map((r) => r.source)).toEqual(['agent']);
    expect(promptText(client.requests[0])).toContain('written while waiting');

    client.waitForTurn = async () => {
      throw new AgentBusyError();
    };
    const replies = await assistant.ask(w.alice, w.project.id, 'And now?');
    expect(replies.map((r) => r.source)).toEqual(['records']);
    expect(replies[0]!.content.startsWith(AGENT_BUSY_TEXT)).toBe(true);
    expect(client.requests).toHaveLength(1);
  });

  it('says the agent has too many questions waiting, not that it is unavailable, when its line is full', async () => {
    const w = world();
    addRun(w.store, w.project, { results: [failResult()] });
    const agents = fakeAgents();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' });
    await agents.clientFor(w.alice.id, w.project.id);
    agents.clients.get(`${w.alice.id}/${w.project.id}`)!.reply = () => {
      throw new AgentBusyError();
    };
    const replies = await assistant.ask(w.alice, w.project.id, 'How are we doing?');
    expect(replies.map((r) => r.source)).toEqual(['records']);
    expect(replies[0]!.content.startsWith(AGENT_BUSY_TEXT)).toBe(true);
    expect(replies[0]!.content).not.toContain(AGENT_OUTAGE_TEXT);
  });

  it("sends the agent its own earlier answers as history, like the bare model's", async () => {
    const w = world();
    const agents = fakeAgents();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, 'First question');
    await assistant.ask(w.alice, w.project.id, 'Second question');
    const second = agents.clients.get(`${w.alice.id}/${w.project.id}`)!.requests[1]!;
    expect(second.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(second.messages[0]!.content).toBe('First question');
    expect(second.messages[1]!.content).toBe(`answer of the agent for ${w.alice.id}/${w.project.id}`);
  });

  it('does not swallow errors that are not outages', async () => {
    const w = world();
    const agents = fakeAgents();
    agents.clientFor = async () => {
      throw new TypeError('a bug');
    };
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' });
    await expect(assistant.ask(w.alice, w.project.id, 'Hello')).rejects.toThrow('a bug');
  });

  it('reports the agent backend in its status', async () => {
    const w = world();
    const up = createAssistantService({ store: w.store, model: fakeModel(), agents: fakeAgents(), reviews: fakeReviews(w.store), mode: 'live' });
    expect(await up.status()).toEqual({ available: true, configured: true, model: null, mode: 'live', backend: 'agent' });
    const down = createAssistantService({ store: w.store, model: fakeModel(), agents: fakeAgents({ up: false }), reviews: fakeReviews(w.store), mode: 'live' });
    expect(await down.status()).toEqual({ available: false, configured: true, model: null, mode: 'live', backend: 'agent' });
  });

  it('leaves agents alone in fixture mode', async () => {
    const w = world();
    const agents = fakeAgents();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'fixture' });
    const [reply] = await assistant.ask(w.alice, w.project.id, 'What changed?');
    expect(reply!.source).toBe('records');
    expect(reply!.content.startsWith(FIXTURE_PREFIX)).toBe(true);
    expect(agents.asked).toEqual([]);
    expect(await assistant.status()).toMatchObject({ backend: 'none', available: false });
  });
});
