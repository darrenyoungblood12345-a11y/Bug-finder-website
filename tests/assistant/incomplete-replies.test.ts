import { describe, expect, it } from 'vitest';
import { AGENT_CUT_OFF_TEXT, CUT_OFF_TEXT, EMPTY_REPLY_TEXT, createAssistantService } from '../../src/assistant/index.ts';
import type { AgentDirectory } from '../../src/core/ports.ts';
import { SHA_1, addRun, failResult, fakeModel, fakeReviews, world } from './helpers.ts';
import type { FakeModel } from './helpers.ts';

/** A fake model that reports every reply as stopped at its output limit while `cut` is true. */
function cuttable(reply: () => string): FakeModel & { cut: boolean } {
  const model = Object.assign(fakeModel({ reply }), { cut: true });
  const chat = model.chat.bind(model);
  model.chat = async (request) => ({ ...(await chat(request)), truncated: model.cut });
  return model;
}

describe('cut-off and blank replies', () => {
  it('does not store a cut-off direct reply as an answer, and keeps it out of later history', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const model = cuttable(() => `The session cookie check passed [${run.id}], unless`);
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });

    const replies = await assistant.ask(w.alice, w.project.id, 'How did the last review go?');
    expect(replies).toHaveLength(1);
    expect(replies[0]!.source).toBe('records');
    expect(replies[0]!.content.startsWith(CUT_OFF_TEXT)).toBe(true);
    expect(replies[0]!.content).not.toContain('unless');
    expect(replies[0]!.content).toContain(`[${run.id}]`);

    model.cut = false;
    const [complete] = await assistant.ask(w.alice, w.project.id, 'And now?');
    expect(complete!.source).toBe('model');
    expect(model.requests.at(-1)!.messages).toHaveLength(1);
    expect(model.requests.at(-1)!.messages[0]!.content).not.toContain('unless');
  });

  it('answers a blank direct reply from the records and keeps it out of later history', async () => {
    const w = world();
    let reply = '   ';
    const model = fakeModel({ reply: () => reply });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });

    const [first] = await assistant.ask(w.alice, w.project.id, 'first question');
    expect(first!.source).toBe('records');
    expect(first!.content.startsWith(EMPTY_REPLY_TEXT)).toBe(true);

    reply = 'fine';
    await assistant.ask(w.alice, w.project.id, 'second question');
    expect(model.requests.at(-1)!.messages).toHaveLength(1);
  });

  it('keeps a complete reply as the model answer', async () => {
    const w = world();
    const model = cuttable(() => 'All good.');
    model.cut = false;
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const [reply] = await assistant.ask(w.alice, w.project.id, 'Anything?');
    expect(reply).toMatchObject({ source: 'model', content: 'All good.' });
  });

  it("treats an agent's cut-off reply the same way", async () => {
    const w = world();
    const client = cuttable(() => 'half an answ');
    const agents: AgentDirectory = { describe: () => ({ configured: true, kind: 'hermes' }), available: async () => true, clientFor: async () => client, personalClientFor: async () => client };
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' });
    const [reply] = await assistant.ask(w.alice, w.project.id, 'Anything?');
    expect(reply!.source).toBe('records');
    expect(reply!.content.startsWith(AGENT_CUT_OFF_TEXT)).toBe(true);
  });
});
