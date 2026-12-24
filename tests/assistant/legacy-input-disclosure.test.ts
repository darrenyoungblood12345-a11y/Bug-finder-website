import { describe, expect, it } from 'vitest';
import { createAssistantService } from '../../src/assistant/index.ts';
import { runRecord } from '../../src/assistant/prompt.ts';
import { runOutcomeLine } from '../../src/assistant/summary.ts';
import { addRun, fakeModel, fakeReviews, failResult, passResult, world } from './helpers.ts';

export function mixed(version: string) {
  return { ...failResult(), check: { id: 'input-not-logged', version }, observations: [passResult().observations[0]!, failResult().observations[0]!] };
}

describe.each(['1', '2', '3'])('legacy input v%s disclosure', (version) => {
  it('warns on a mixed failed result without suppressing its violation', () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [mixed(version)] });
    const check = runRecord(w.store.getRunReport(w.alice.id, run.id)!).checks[0]!;
    expect(JSON.stringify(check)).toMatch(/satisfied.*unreliable|unreliable.*satisfied/i);
    expect(check.observations.map((o) => o.status)).toEqual(['unconfirmed', 'violated']);
    expect(runOutcomeLine(w.store, w.alice.id, run, 'Latest').text).toMatch(/satisfied.*unreliable|unreliable.*satisfied/i);
  });
  it('does not show an unqualified historical pass and adds a specific limitation to qualified history', async () => {
    const w = world();
    const pass = { ...passResult(), check: { id: 'input-not-logged', version } };
    const run = addRun(w.store, w.project, { results: [pass] });
    for (const text of [`The input check historically passed in [${run.id}].`, `The input check reported a pass in [${run.id}].`]) {
      const svc = createAssistantService({ store: w.store, model: fakeModel({ reply: () => text }), reviews: fakeReviews(w.store), mode: 'live' });
      expect((await svc.ask(w.alice, w.project.id, 'How did it go?'))[0]!.source).toBe('records');
    }
    const text = `The input check historically reported a pass in [${run.id}], but the result is unreliable.`;
    const svc = createAssistantService({ store: w.store, model: fakeModel({ reply: () => text }), reviews: fakeReviews(w.store), mode: 'live' });
    const answer = (await svc.ask(w.alice, w.project.id, 'How did it go?'))[0]!;
    expect(answer.source).toBe('model');
    expect(answer.content).toMatch(version === '3' ? /could count a test entry that the app had rejected/i : /could miss input in output/i);
    const separate = `The input check reported a pass in [${run.id}]. This result is unreliable.`;
    const separatelyQualified = createAssistantService({ store: w.store, model: fakeModel({ reply: () => separate }), reviews: fakeReviews(w.store), mode: 'live' });
    expect((await separatelyQualified.ask(w.alice, w.project.id, 'How did it go?'))[0]!.source).toBe('model');
  });
});
