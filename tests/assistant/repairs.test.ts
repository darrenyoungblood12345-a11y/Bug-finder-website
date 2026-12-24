import { describe, expect, it } from 'vitest';
import { checkModelCitations, MAX_REPLY_CHARS } from '../../src/assistant/citations.ts';
import { completePairs, createAssistantService, OUTAGE_TEXT } from '../../src/assistant/index.ts';
import { exchangesOf } from '../../src/chats/exchanges.ts';
import { addRun, failResult, fakeModel, fakeReviews, openFinding, outage, world } from './helpers.ts';

const FAKE_RUN = 'run_zzzzzzzzzzzzzzzzzzzzzzzzzz';

describe('model citations', () => {
  it('handles a reply full of invalid ids quickly and clips before removing', () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const ids = Array.from({ length: 20_000 }, (_, i) => `[run_${i.toString(36).padStart(10, 'q')}]`).join(' ');
    const started = performance.now();
    const checked = checkModelCitations(w.store, w.alice.id, w.project.id, `See [${run.id}]. ${ids}`);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(checked.content.length).toBeLessThanOrEqual(MAX_REPLY_CHARS);
    expect(checked.content).toContain(`[${run.id}]`);
    // The invented ids are ten characters long; a real one is longer (and may itself start with "q").
    expect(checked.content).not.toMatch(/run_[0-9a-z]{10}(?![0-9a-z])/);
    expect(checked.content).toMatch(/\(\d+ reference\(s\) removed: not found in this project's records\.\)$/);
    expect(checked.citations).toEqual([{ type: 'run', id: run.id }]);
  });

  it('never leaves a cut-off id at the end of a clipped reply', () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    // Place the valid id so the 8,000-character cut falls in the middle of it.
    const prefix = 'x '.repeat(Math.floor((MAX_REPLY_CHARS - 3 - 10) / 2));
    const reply = `${prefix}${run.id} and more text after it`;
    expect(reply.length).toBeGreaterThan(MAX_REPLY_CHARS);
    const checked = checkModelCitations(w.store, w.alice.id, w.project.id, reply);
    expect(checked.content.length).toBeLessThanOrEqual(MAX_REPLY_CHARS);
    expect(checked.content.endsWith('...')).toBe(true);
    expect(checked.content).not.toMatch(/(run|fnd)_?[0-9a-z]*\.\.\.$/);
    expect(checked.content).not.toContain(run.id);
    // A citation is listed only if its id is still in the stored text.
    expect(checked.citations).toEqual([]);
  });

  it('does not list a citation whose id was clipped away', () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const reply = `${'word '.repeat(2000)} [${run.id}]`;
    const checked = checkModelCitations(w.store, w.alice.id, w.project.id, reply);
    expect(checked.content).not.toContain(run.id);
    expect(checked.citations).toEqual([]);
  });

  it('leaves ids glued to other word characters alone and does not count them', () => {
    const w = world();
    const glued = `x${FAKE_RUN} ${FAKE_RUN}_tail ${FAKE_RUN.toUpperCase()}`;
    const checked = checkModelCitations(w.store, w.alice.id, w.project.id, `Text ${glued} and [${FAKE_RUN}] here.`);
    expect(checked.content).toContain(glued);
    expect(checked.content).toContain('Text');
    expect(checked.content).not.toContain(`[${FAKE_RUN}]`);
    expect(checked.content).toMatch(/\(1 reference\(s\) removed/);
    expect(checked.citations).toEqual([]);
  });

  it('validates each distinct id once', () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const finding = openFinding(w.store, w.project, run);
    let lookups = 0;
    const store = new Proxy(w.store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if ((prop === 'getRun' || prop === 'getFinding') && typeof value === 'function') {
          return (...args: unknown[]) => {
            lookups += 1;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return value;
      },
    });
    const reply = Array.from({ length: 50 }, () => `[${run.id}] [${finding.id}] [${FAKE_RUN}]`).join(' ');
    const checked = checkModelCitations(store, w.alice.id, w.project.id, reply);
    expect(lookups).toBe(3);
    expect(checked.citations).toEqual([
      { type: 'run', id: run.id },
      { type: 'finding', id: finding.id },
    ]);
    expect(checked.content).toMatch(/\(1 reference\(s\) removed/);
  });
});

describe('chat history', () => {
  it('keeps only complete user/model pairs, so turns strictly alternate after outages', async () => {
    const w = world();
    addRun(w.store, w.project, { results: [failResult()] });
    let down = true;
    const model = fakeModel({ reply: () => (down ? outage() : 'ok') });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });

    // Two questions answered during an outage.
    for (const q of ['first-outage-question', 'second-outage-question']) {
      const replies = await assistant.ask(w.alice, w.project.id, q);
      expect(replies.map((m) => m.source)).toEqual(['outage', 'records']);
      expect(replies[0]!.content).toBe(OUTAGE_TEXT);
    }

    down = false;
    await assistant.ask(w.alice, w.project.id, 'third-question');
    let request = model.requests.at(-1)!;
    expect(request.messages.map((m) => m.role)).toEqual(['user']);
    expect(request.messages[0]!.content).toContain('Question: third-question');
    expect(request.messages[0]!.content).not.toContain('outage-question');

    // Answered questions become history; at most the last 3 pairs are kept.
    for (const q of ['fourth-question', 'fifth-question', 'sixth-question', 'seventh-question']) await assistant.ask(w.alice, w.project.id, q);
    request = model.requests.at(-1)!;
    expect(request.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
    expect(request.messages.map((m) => m.content).slice(0, -1)).toEqual(['fourth-question', 'ok', 'fifth-question', 'ok', 'sixth-question', 'ok']);
    expect(request.messages.at(-1)!.content).toContain('Question: seventh-question');
  });

  it('drops an unanswered question between two answered ones', () => {
    const base = { userId: 'u', projectId: 'p', citations: [], createdAt: '2026-01-01T00:00:00.000Z' };
    const m = (id: string, role: 'user' | 'assistant', source: 'user' | 'model' | 'outage' | 'records') => ({ ...base, id, role, source, content: id, turnId: `turn-${id.slice(1)}` });
    const pairs = completePairs(exchangesOf([
      m('q1', 'user', 'user'),
      m('a1', 'assistant', 'model'),
      m('q2', 'user', 'user'),
      m('q3', 'user', 'user'),
      m('o3', 'assistant', 'outage'),
      m('r3', 'assistant', 'records'),
      m('q4', 'user', 'user'),
      m('a4', 'assistant', 'model'),
      m('stray', 'assistant', 'model'),
    ]).reverse());
    expect(pairs.map((p) => p.id)).toEqual(['q1', 'a1', 'q4', 'a4']);
  });
});
