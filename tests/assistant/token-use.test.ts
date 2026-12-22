import { describe, expect, it } from 'vitest';
import { OUTAGE_TEXT, createAssistantService } from '../../src/assistant/index.ts';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import type { AgentDirectory, ModelChatResponse } from '../../src/core/ports.ts';
import { createModelClient } from '../../src/model/client.ts';
import { fakeModel, fakeReviews, outage, world } from './helpers.ts';
import type { FakeModel, World } from './helpers.ts';

function counting(reply: FakeModel['reply'], usage: ModelChatResponse['usage'], name = 'fake-local-model'): FakeModel {
  const model = fakeModel({ reply });
  const chat = model.chat.bind(model);
  model.describe = () => ({ configured: true, model: name, contextTokens: 1_048_576, maxOutputTokens: 4096, replyReserveTokens: 4096 });
  model.chat = async (request) => ({ ...(await chat(request)), usage });
  return model;
}

/** Live projects, so that a model or an agent is asked about them. */
function liveProjects(w: World) {
  const live = (p: World['project']) => w.store.createProject({ userId: p.userId, mode: 'live', repoId: p.repoId, repoFullName: p.repoFullName, installationId: null, defaultBranch: 'main' });
  return { shop: live(w.project), blog: live(w.otherProject) };
}

const USAGE = { promptTokens: 900, completionTokens: 100 };

describe("token use of a project's assistant", () => {
  it("records what the model's answer cost, under the model's configured name, with input plus output as the total", async () => {
    const w = world();
    const { shop, blog } = liveProjects(w);
    const rows: Array<Parameters<typeof w.store.addTokenUse>[0]> = [];
    const store = { ...w.store, addTokenUse: (row: (typeof rows)[number]) => (rows.push(row), w.store.addTokenUse(row)) };
    const assistant = createAssistantService({ store, model: counting(() => 'No reviews have run yet.', USAGE), agents: null, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, shop.id, 'What changed?');
    await assistant.ask(w.alice, blog.id, 'What changed?');

    expect(rows.map((r) => [r.source, r.projectId, r.model, r.counts])).toEqual([
      ['assistant', shop.id, 'fake-local-model', { inputTokens: 900, outputTokens: 100, totalTokens: 1000 }],
      ['assistant', blog.id, 'fake-local-model', { inputTokens: 900, outputTokens: 100, totalTokens: 1000 }],
    ]);
    expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([{ source: 'assistant', calls: 2, callsWithoutCounts: 0, inputTokens: 1800, outputTokens: 200, totalTokens: 2000 }]);
    expect(w.store.sumTokenUse(w.bob.id, 'live')).toEqual([]);
  });

  it("records the answer of the project's agent as an agent's, without the agent's name", async () => {
    const w = world();
    const { shop } = liveProjects(w);
    const rows: Array<Parameters<typeof w.store.addTokenUse>[0]> = [];
    const store = { ...w.store, addTokenUse: (row: (typeof rows)[number]) => (rows.push(row), w.store.addTokenUse(row)) };
    const agent = counting(() => 'No reviews have run yet.', { promptTokens: 2500, completionTokens: 300, totalTokens: 2800 }, 'Hermes agent');
    const agents: AgentDirectory = {
      describe: () => ({ configured: true, kind: 'hermes' }),
      available: async () => true,
      clientFor: async () => agent,
      async personalClientFor() {
        throw new InferenceUnavailableError('no personal agents here');
      },
    };
    const bare = counting(() => 'never asked', USAGE);
    const assistant = createAssistantService({ store, model: bare, agents, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, shop.id, 'What changed?');
    expect(bare.requests).toHaveLength(0);
    expect(rows.map((r) => [r.source, r.projectId, r.model, r.counts])).toEqual([['assistant', shop.id, 'Hermes agent', { inputTokens: 2500, outputTokens: 300, totalTokens: 2800 }]]);
  });

  it('records what a reply of the model without any text cost, which is an outage all the same', async () => {
    const w = world();
    const { shop } = liveProjects(w);
    // As a model server answers when the model only thought, or only asked for a tool.
    const answering = (body: unknown) =>
      createModelClient(
        { baseUrl: 'http://model.example.com/v1', apiKey: null, name: 'local-test-model', contextTokens: 1_048_576, maxOutputTokens: 4096, timeoutMs: 5000 },
        { fetch: (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch },
      );
    const ask = async (body: unknown) =>
      (await createAssistantService({ store: w.store, model: answering(body), agents: null, reviews: fakeReviews(w.store), mode: 'live' }).ask(w.alice, shop.id, 'What changed?'))[0]!.content;
    const choices = [{ message: { role: 'assistant', content: null }, finish_reason: 'length' }];

    expect(await ask({ choices })).toBe(OUTAGE_TEXT);
    expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([]);
    expect(await ask({ choices, usage: { prompt_tokens: 700, completion_tokens: 4096, total_tokens: 4796 } })).toBe(OUTAGE_TEXT);
    expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([{ source: 'assistant', calls: 1, callsWithoutCounts: 0, inputTokens: 700, outputTokens: 4096, totalTokens: 4796 }]);
  });

  it('records nothing for an outage, nor in fixture mode', async () => {
    const w = world();
    const { shop } = liveProjects(w);
    const down = createAssistantService({ store: w.store, model: counting(outage, USAGE), agents: null, reviews: fakeReviews(w.store), mode: 'live' });
    expect((await down.ask(w.alice, shop.id, 'What changed?'))[0]!.content).toBe(OUTAGE_TEXT);
    const fixture = createAssistantService({ store: w.store, model: counting(() => 'never asked', USAGE), agents: null, reviews: fakeReviews(w.store), mode: 'fixture' });
    await fixture.ask(w.alice, w.project.id, 'What changed?');
    expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([]);
    expect(w.store.sumTokenUse(w.alice.id, 'fixture')).toEqual([]);
  });
});
