import { describe, expect, it } from 'vitest';
import { TOO_LARGE_TEXT, createAssistantService } from '../../src/assistant/index.ts';
import type { ModelChatRequest } from '../../src/core/ports.ts';
import { SHA_1, addRun, failResult, fakeModel, fakeReviews, openFinding, world } from './helpers.ts';
import type { FakeModel } from './helpers.ts';

const BUDGET = 1500;
/** A model whose prompt budget (context - reply reserve - margin) is BUDGET tokens. */
const small = () => fakeModel({ contextTokens: 256 + 2000 + BUDGET, maxOutputTokens: 256, reply: () => 'ok' });

function size(model: FakeModel, request: ModelChatRequest): number {
  return model.estimateTokens(request.system) + request.messages.reduce((n, m) => n + model.estimateTokens(m.content), 0);
}

describe('prompt budget', () => {
  it('keeps notes inside the budget, newest first, and says what was left out', async () => {
    const w = world();
    for (let i = 0; i < 10; i++) w.store.addProjectNote({ userId: w.alice.id, projectId: w.project.id, body: `note-${i}-${'n'.repeat(1500)}`, author: 'user' });
    const model = small();
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const [reply] = await assistant.ask(w.alice, w.project.id, 'What do my notes say?');

    const request = model.requests[0]!;
    expect(size(model, request)).toBeLessThanOrEqual(BUDGET);
    const records = request.messages.at(-1)!.content;
    expect(records).toContain('note-9-');
    expect(records).not.toContain('note-0-');
    expect(records).toMatch(/Left out of the records to fit the size limit: \d+ older notes/);
    expect(reply!.source).toBe('model');
  });

  it('keeps findings and their events inside the budget, open ones first', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const findings = Array.from({ length: 12 }, (_, i) => openFinding(w.store, w.project, run, `finding-${i}-${'f'.repeat(800 + i)}`));
    const model = small();
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, 'What is open?');

    const request = model.requests[0]!;
    expect(size(model, request)).toBeLessThanOrEqual(BUDGET);
    const records = request.messages.at(-1)!.content;
    expect(findings.filter((f) => records.includes(f.id)).length).toBeLessThan(findings.length);
    expect(records).toMatch(/Left out of the records to fit the size limit: .*\d+ findings/);
  });

  it('sends the records the question names before any other', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const findings = Array.from({ length: 12 }, (_, i) => openFinding(w.store, w.project, run, `finding-${i}-${'f'.repeat(800 + i)}`));
    const named = findings[3]!;
    const model = small();
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, `Tell me about ${named.id}`);
    expect(model.requests[0]!.messages.at(-1)!.content).toContain(`finding-3-`);
  });

  it('does not ask the model when the records the question names cannot fit, and says why', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [failResult('x'.repeat(9000))] });
    const model = small();
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const replies = await assistant.ask(w.alice, w.project.id, `What happened in ${run.id}?`);
    expect(model.requests).toHaveLength(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.source).toBe('records');
    expect(replies[0]!.content.startsWith(TOO_LARGE_TEXT)).toBe(true);
  });

  it('does not ask the model when not even the question fits', async () => {
    const w = world();
    const model = fakeModel({ contextTokens: 256 + 2000 + 100, maxOutputTokens: 256, reply: () => 'ok' });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const [reply] = await assistant.ask(w.alice, w.project.id, 'Anything?');
    expect(model.requests).toHaveLength(0);
    expect(reply!.content.startsWith(TOO_LARGE_TEXT)).toBe(true);
  });

  it('sends everything, with no note about omissions, when it fits', async () => {
    const w = world();
    w.store.addProjectNote({ userId: w.alice.id, projectId: w.project.id, body: 'a short note', author: 'user' });
    const model = fakeModel({ reply: () => 'ok' });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, 'Anything?');
    const records = model.requests[0]!.messages.at(-1)!.content;
    expect(records).toContain('a short note');
    expect(records).not.toContain('Left out');
  });
});
