import { describe, expect, it, vi } from 'vitest';
import { AGENT_OUTAGE_TEXT, createAssistantService } from '../../src/assistant/index.ts';
import type { AgentDirectory } from '../../src/core/ports.ts';
import { createHermesAgents } from '../../src/hermes/agents.ts';
import { PERSONAL_OUTAGE_TEXT, createPersonalAgentService } from '../../src/personal-agent/index.ts';
import { fakeModel, fakeReviews } from '../assistant/helpers.ts';
import type { World } from '../assistant/helpers.ts';
import { MODEL_LIMITS, NO_REPLY, fakeHost, fakeTime, hermesConfig } from '../hermes/helpers.ts';
import type { RunEnd } from '../hermes/helpers.ts';
import { liveWorld } from '../personal-agent/helpers.ts';

/** The two services that ask agents, each with the notice it shows when there is no answer. */
const SERVICES = [
  {
    source: 'personal_agent' as const,
    outage: PERSONAL_OUTAGE_TEXT,
    ask: (w: World, agents: AgentDirectory) => createPersonalAgentService({ store: w.store, agents, reviews: fakeReviews(w.store), mode: 'live' }).ask(w.alice, 'What changed?'),
  },
  {
    source: 'assistant' as const,
    outage: AGENT_OUTAGE_TEXT,
    ask: (w: World, agents: AgentDirectory) => createAssistantService({ store: w.store, model: fakeModel(), agents, reviews: fakeReviews(w.store), mode: 'live' }).ask(w.alice, w.project.id, 'What changed?'),
  },
];

function agentHost(timeoutMs = 3_600_000) {
  const host = fakeHost();
  const time = fakeTime();
  const agents = createHermesAgents({ hermes: hermesConfig(), model: { ...MODEL_LIMITS, timeoutMs }, fetch: host.fetch, client: { sleep: time.sleep, now: time.now, settleMs: 3_600_000 } });
  return { host, agents };
}

const COUNTS = { input_tokens: 5200, output_tokens: 310, total_tokens: 5510 };
const ONCE = { calls: 1, callsWithoutCounts: 0, inputTokens: 5200, outputTokens: 310, totalTokens: 5510 };

for (const { source, outage, ask } of SERVICES) {
  describe(`what a run without an answer used (${source})`, () => {
    const ends: Array<[string, RunEnd]> = [
      ['cut short', `The cookie is\n\n${NO_REPLY}`],
      ['empty', ''],
      ['a failure', { failed: 'the model server went away' }],
    ];
    for (const [name, end] of ends) {
      it(`is counted once when the run ends as ${name}, and the records still answer`, async () => {
        const w = liveWorld();
        const { host, agents } = agentHost();
        host.answer = () => end;
        host.usage = COUNTS;
        const answers = await ask(w, agents);
        expect(answers.map((a) => a.source)).toEqual(['outage', 'records']);
        expect(answers[0]!.content).toBe(outage);
        expect(JSON.stringify(answers)).not.toContain('The cookie is');
        expect(host.runStarts()).toHaveLength(1);
        expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([{ source, ...ONCE }]);
        await agents.stop!();
        expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([{ source, ...ONCE }]);
      });
    }

    it('is counted when the agent host reports it after the run was given up on', async () => {
      const w = liveWorld();
      const { host, agents } = agentHost();
      host.statusReadFails = 500;
      host.usage = COUNTS;
      const answers = await ask(w, agents);
      expect(answers[0]!.content).toBe(outage);
      expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([]);
      host.statusReadFails = null;
      await vi.waitFor(() => expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([{ source, ...ONCE }]));
    });

    it('is not counted when nothing was reported: neither for a time limit nor for an empty answer', async () => {
      const w = liveWorld();
      const slow = agentHost(5000);
      slow.host.answer = () => new Promise<RunEnd>(() => undefined);
      expect((await ask(w, slow.agents))[0]!.content).toBe(outage);
      await slow.agents.stop!();
      const quiet = agentHost();
      quiet.host.answer = () => NO_REPLY;
      expect((await ask(w, quiet.agents))[0]!.content).toBe(outage);
      expect(w.store.sumTokenUse(w.alice.id, 'live')).toEqual([]);
    });
  });
}
