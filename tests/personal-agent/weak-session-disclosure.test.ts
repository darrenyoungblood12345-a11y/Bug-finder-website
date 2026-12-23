import { expect, it } from 'vitest';
import { addRun, openFinding, passResult } from '../assistant/helpers.ts';
import { answering, liveWorld, sentRecords } from './helpers.ts';

it('discloses a weak historical resolution cited by finding in a personal reply', async () => {
  const w = liveWorld();
  const weak = passResult();
  weak.observations[0]!.evidence = [];
  const old = addRun(w.store, w.project, { results: [weak] });
  const later = addRun(w.store, w.project, { results: [passResult()] });
  const f = openFinding(w.store, w.project, old);
  const finding = { ...f, key: 'cookie:session:httponly', status: 'verified_fixed' as const, resolvedRunId: later.id };
  const event = { id: 'e', findingId: f.id, projectId: f.projectId, runId: old.id, observationId: null, type: 'verified_fixed' as const, detail: 'Fixed.', createdAt: '1' };
  const store = new Proxy(w.store, { get(target, key) {
    if (key === 'getFinding') return () => ({ finding, events: [event] });
    return Reflect.get(target, key);
  } });
  const { personal, agent } = answering({ ...w, store }, () => `In demo/shop, [${f.id}] is fixed.`);
  const answer = (await personal.ask(w.alice, `What happened to [${f.id}]?`))[0]!;
  expect(JSON.stringify(sentRecords(agent.requests[0]))).toMatch(/session.*not confirmed/i);
  expect(answer.content).toMatch(/session.*not confirmed/i);
  expect(answer.content).toMatch(/does not establish a fix/i);
});
