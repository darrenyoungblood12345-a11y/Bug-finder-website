import { describe, expect, it } from 'vitest';
import { createAssistantService } from '../../src/assistant/index.ts';
import { SHA_1, addRun, failResult, fakeModel, fakeReviews, openFinding, world } from './helpers.ts';

describe('prompt priority when the budget is tight', () => {
  it('keeps open findings before older runs', async () => {
    const w = world();
    const runs = Array.from({ length: 10 }, () => addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] }));
    const findings = Array.from({ length: 40 }, (_, i) => openFinding(w.store, w.project, runs[0]!, `finding-${i}-${'x'.repeat(i)}`));
    // Room for every open finding, but not also for every run.
    const model = fakeModel({ contextTokens: 256 + 2000 + 9000, maxOutputTokens: 256, reply: () => 'ok' });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, 'Which findings are open?');

    const records = model.requests[0]!.messages.at(-1)!.content;
    const keptFindings = findings.filter((f) => records.includes(`"id": "${f.id}"`)).length;
    const keptRuns = runs.filter((r) => records.includes(`"id": "${r.id}"`)).length;
    expect(keptFindings).toBe(40);
    expect(keptRuns).toBeLessThan(10);
    expect(records).toMatch(/Left out of the records to fit the size limit: \d+ older runs?/);
  });

  it('still sends a run the question names before the open findings', async () => {
    const w = world();
    const runs = Array.from({ length: 10 }, () => addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] }));
    Array.from({ length: 40 }, (_, i) => openFinding(w.store, w.project, runs[0]!, `finding-${i}-${'f'.repeat(300 + i)}`));
    const named = runs[0]!; // the oldest
    const model = fakeModel({ contextTokens: 256 + 2000 + 4000, maxOutputTokens: 256, reply: () => 'ok' });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, `Which findings are open after ${named.id}?`);
    expect(model.requests[0]!.messages.at(-1)!.content).toContain(`"id": "${named.id}"`);
  });
});
