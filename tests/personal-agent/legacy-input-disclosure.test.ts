import { expect, it } from 'vitest';
import { addRun, failResult, passResult } from '../assistant/helpers.ts';
import { answering, liveWorld, sentRecords } from './helpers.ts';

it.each(['1', '2', '3'])('warns the personal agent and reader for mixed legacy v%s', async (version) => {
  const w = liveWorld();
  const mixed = { ...failResult(), check: { id: 'input-not-logged', version }, observations: [passResult().observations[0]!, failResult().observations[0]!] };
  const run = addRun(w.store, w.project, { results: [mixed] });
  const { personal, agent } = answering(w, () => `The input check failed in [${run.id}].`);
  const answer = (await personal.ask(w.alice, 'How is demo/shop?'))[0]!;
  expect(JSON.stringify(sentRecords(agent.requests[0]))).toMatch(/satisfied.*unreliable|unreliable.*satisfied/i);
  expect(answer.content).toMatch(/satisfied.*unreliable/i);
  expect(answer.content).toMatch(/failed/i);
});

it.each(['1', '2', '3'])('rejects unqualified historical pass and discloses qualified legacy v%s', async (version) => {
  const w = liveWorld();
  const run = addRun(w.store, w.project, { results: [{ ...passResult(), check: { id: 'input-not-logged', version } }] });
  const bad = answering(w, () => `The input check historically passed in [${run.id}].`);
  expect((await bad.personal.ask(w.alice, 'How is demo/shop?'))[0]!.source).toBe('records');
  const good = answering(w, () => `The input check historically reported a pass in [${run.id}], but the result is unreliable.`);
  const answer = (await good.personal.ask(w.alice, 'How is demo/shop?'))[0]!;
  expect(answer.source).toBe('agent');
  expect(answer.content).toMatch(version === '3' ? /could count a test entry that the app had rejected/i : /could miss input in output/i);
});
