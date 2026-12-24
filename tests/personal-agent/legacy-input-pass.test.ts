import { expect, it } from 'vitest';
import { addRun } from '../assistant/helpers.ts';
import { answering, liveWorld, sentRecords, service } from './helpers.ts';

it.each(['1', '2', '3'])('protects personal answers for legacy input pass v%s without a finding', async (version) => {
  const w = liveWorld();
  const run = addRun(w.store, w.project, { results: [{ check: { id: 'input-not-logged', version }, kind: 'assertion', outcome: 'pass', summary: 'Input was not logged.', reason: null, duration_ms: 1, observations: [] }] });
  const direct = await service(w).ask(w.alice, 'How is demo/shop?');
  expect(direct[0]!.content).toMatch(/pass.*unreliable/i);
  const { personal, agent } = answering(w, () => `Generated input not in captured output passed in [${run.id}].`);
  const answer = await personal.ask(w.alice, 'How is demo/shop?');
  expect(answer[0]!.source).toBe('records');
  expect(answer[0]!.content).toMatch(/unreliable/i);
  expect(JSON.stringify(sentRecords(agent.requests[0]))).toMatch(/unreliable/i);
});
