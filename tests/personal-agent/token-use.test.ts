import { describe, expect, it } from 'vitest';
import type { ModelChatResponse } from '../../src/core/ports.ts';
import { PERSONAL_CUT_OFF_TEXT, PERSONAL_EMPTY_REPLY_TEXT, PERSONAL_OUTAGE_TEXT } from '../../src/personal-agent/index.ts';
import { fakeModel, outage, world } from '../assistant/helpers.ts';
import type { FakeModel } from '../assistant/helpers.ts';
import { fakeAgents, liveWorld, service } from './helpers.ts';

/** A stand-in agent whose answers come with these counts, as an agent's own client reports them. */
function agentCounting(reply: FakeModel['reply'], usage: ModelChatResponse['usage']): FakeModel {
  const agent = fakeModel({ reply });
  const chat = agent.chat.bind(agent);
  agent.describe = () => ({ configured: true, model: 'Hermes agent', contextTokens: 1_048_576, maxOutputTokens: 4096, replyReserveTokens: 4096 });
  agent.chat = async (request) => ({ ...(await chat(request)), model: 'bfp-0123456789abcdef01234567', usage });
  return agent;
}

const USAGE = { promptTokens: 1800, completionTokens: 240, totalTokens: 2040 };

describe('token use of the personal agent', () => {
  it("records what each of the agent's answers cost, for the user who asked", async () => {
    const w = liveWorld();
    const personal = service(w, { agents: fakeAgents(agentCounting(() => 'You have no runs yet.', USAGE)) });
    await personal.ask(w.alice, 'What changed?');
    await personal.ask(w.alice, 'And now?');
    expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([{ source: 'personal_agent', calls: 2, callsWithoutCounts: 0, inputTokens: 3600, outputTokens: 480, totalTokens: 4080 }]);
    expect(w.store.sumTokenUse(w.bob.id, 'live')).toEqual([]);
    expect(w.store.sumTokenUse(w.alice.id, 'fixture')).toEqual([]);
  });

  it("stores the site's name for what answered, never the agent's own name", async () => {
    const w = liveWorld();
    const seen: string[] = [];
    const store = { ...w.store, addTokenUse: (row: Parameters<typeof w.store.addTokenUse>[0]) => (seen.push(row.model), w.store.addTokenUse(row)) };
    const personal = service({ ...w, store }, { agents: fakeAgents(agentCounting(() => 'Nothing to report.', USAGE)) });
    await personal.ask(w.alice, 'What changed?');
    expect(seen).toEqual(['Hermes agent']);
  });

  it('counts an answer that is thrown away: its tokens were used all the same', async () => {
    const w = liveWorld();
    const agent = agentCounting(() => '   ', USAGE);
    const personal = service(w, { agents: fakeAgents(agent) });
    expect((await personal.ask(w.alice, 'What changed?'))[0]!.content).toContain(PERSONAL_EMPTY_REPLY_TEXT);
    // Cut off at the output limit: not shown either.
    const chat = agent.chat.bind(agent);
    agent.reply = () => 'The first half of an';
    agent.chat = async (request) => ({ ...(await chat(request)), truncated: true });
    expect((await personal.ask(w.alice, 'And now?'))[0]!.content).toContain(PERSONAL_CUT_OFF_TEXT);
    expect(w.store.sumTokenUse(w.alice.id, 'live')[0]).toMatchObject({ calls: 2, totalTokens: 4080 });
  });

  it('counts an answer without counts as a call, and records nothing when the agent did not answer', async () => {
    const w = liveWorld();
    const quiet = service(w, { agents: fakeAgents(agentCounting(() => 'Nothing to report.', null)) });
    await quiet.ask(w.alice, 'What changed?');
    expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([{ source: 'personal_agent', calls: 1, callsWithoutCounts: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 }]);

    const down = service(w, { agents: fakeAgents(agentCounting(outage, USAGE)) });
    expect((await down.ask(w.bob, 'What changed?'))[0]!.content).toBe(PERSONAL_OUTAGE_TEXT);
    expect(w.store.sumTokenUse(w.bob.id, 'live')).toEqual([]);
  });

  it('records nothing in fixture mode, where no agent is asked', async () => {
    const w = world();
    const personal = service(w, { mode: 'fixture', agents: fakeAgents(agentCounting(() => 'never asked', USAGE)) });
    await personal.ask(w.alice, 'What changed?');
    expect(w.store.sumTokenUse(w.alice.id, 'fixture')).toEqual([]);
  });

  it('still answers when the counts cannot be stored', async () => {
    const w = liveWorld();
    const store = { ...w.store, addTokenUse: () => { throw new Error('disk full'); } };
    const personal = service({ ...w, store }, { agents: fakeAgents(agentCounting(() => 'Nothing to report.', USAGE)) });
    const answers = await personal.ask(w.alice, 'What changed?');
    expect(answers.map((a) => a.source)).toEqual(['agent']);
  });
});
