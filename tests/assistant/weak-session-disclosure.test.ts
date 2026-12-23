import { expect, it } from 'vitest';
import { findingRecords } from '../../src/assistant/prompt.ts';
import { markLegacyInputLimitations } from '../../src/assistant/citations.ts';
import { createAssistantService } from '../../src/assistant/index.ts';
import { addRun, fakeModel, fakeReviews, openFinding, passResult, world } from './helpers.ts';

it('discloses unconfirmed historical session fixes when citing the finding alone', () => {
  const w = world();
  const pass = passResult();
  pass.observations[0]!.evidence = [];
  const run = addRun(w.store, w.project, { results: [pass] });
  const f = openFinding(w.store, w.project, run);
  const finding = { ...f, key: 'cookie:session:httponly', status: 'verified_fixed' as const, resolvedRunId: run.id };
  const store = new Proxy(w.store, { get(target, key) {
    if (key === 'getFinding') return () => ({ finding, events: [] });
    return Reflect.get(target, key);
  } });
  const record = findingRecords(store, w.alice.id, w.project.id)[0]!;
  expect(JSON.stringify(record)).toMatch(/session.*confirm|confirm.*session/i);
  const checked = { content: `[${f.id}] is verified fixed.`, citations: [{ type: 'finding' as const, id: f.id }] };
  const answer = markLegacyInputLimitations(checked, { reports: [], findings: [record] });
  expect(answer.content).toMatch(/session.*confirm|confirm.*session/i);
  expect(answer.content).toMatch(/not.*(evidence|establish|prove)/i);
});

it('qualifies a project model reply citing only the weak finding', async () => {
  const w = world();
  const pass = passResult();
  pass.observations[0]!.evidence = [];
  const run = addRun(w.store, w.project, { results: [pass] });
  const f = openFinding(w.store, w.project, run);
  const finding = { ...f, key: 'cookie:session:httponly', status: 'verified_fixed' as const, resolvedRunId: run.id };
  const store = new Proxy(w.store, { get(target, key) {
    if (key === 'getFinding') return () => ({ finding, events: [] });
    return Reflect.get(target, key);
  } });
  const svc = createAssistantService({ store, model: fakeModel({ reply: () => `[${f.id}] is verified fixed.` }), reviews: fakeReviews(store), mode: 'live' });
  const answer = (await svc.ask(w.alice, w.project.id, `What happened to [${f.id}]?`))[0]!;
  expect(answer.source).toBe('model');
  expect(answer.content).toMatch(/session.*not confirmed/i);
  expect(answer.content).toMatch(/does not establish a fix/i);
});

it('does not warn about a confirmed session resolution', () => {
  const w = world();
  const run = addRun(w.store, w.project, { results: [passResult()] });
  const f = openFinding(w.store, w.project, run);
  const finding = { ...f, key: 'cookie:session:httponly', status: 'verified_fixed' as const, resolvedRunId: run.id };
  const store = new Proxy(w.store, { get(target, key) {
    if (key === 'getFinding') return () => ({ finding, events: [] });
    return Reflect.get(target, key);
  } });
  expect(findingRecords(store, w.alice.id, w.project.id)[0]).not.toHaveProperty('weakResolutions');
});

it.each(['missing', 'different key'])('warns when a recorded fix has %s observation', async (scenario) => {
  const w = world();
  const pass = passResult();
  if (scenario === 'missing') pass.observations = [];
  else pass.observations[0]!.key = 'cookie:other:httponly';
  const run = addRun(w.store, w.project, { results: [pass] });
  const f = openFinding(w.store, w.project, run, 'Session cookie lacks HttpOnly', 'cookie:session:httponly');
  w.store.updateFinding(f.id, { status: 'verified_fixed', resolvedRunId: run.id });
  const svc = createAssistantService({ store: w.store, model: fakeModel({ reply: () => `[${f.id}] is verified fixed.` }), reviews: fakeReviews(w.store), mode: 'live' });
  const answer = (await svc.ask(w.alice, w.project.id, `What happened to [${f.id}]?`))[0]!;
  expect(answer.source).toBe('model');
  expect(answer.content).toMatch(/observation behind this recorded fix cannot be identified/i);
  expect(answer.content).toMatch(/not reliable evidence of a fix/i);
});
