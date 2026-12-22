import { describe, expect, it } from 'vitest';
import type { ModelUsage } from '../../src/core/types.ts';
import { TOKEN_SOURCES, tokenUse } from '../../src/stats/tokens.ts';
import { newRunInput, world } from '../db/helpers.ts';
import type { World } from '../db/helpers.ts';

function usage(overrides: Partial<ModelUsage> = {}): ModelUsage {
  return { model: 'local-model', contextTokens: 1000, calls: 2, callsWithoutUsage: 0, inputTokens: 300, outputTokens: 50, totalTokens: 350, cachedInputTokens: null, reasoningTokens: null, largestPromptTokens: 200, inFlight: null, ...overrides };
}

const DAY = 24 * 60 * 60 * 1000;
const stat = (w: World, userId = w.alice.id) => tokenUse({ store: w.store, mode: 'fixture', clock: w.clock }, userId);
const period = (w: World, id: string, userId?: string) => stat(w, userId).periods.find((p) => p.id === id)!;
const row = (w: World, id: string, source: string, userId?: string) => period(w, id, userId).rows.find((r) => r.source === source)!;

function review(w: World, finishedAt: string, entries: ModelUsage[], project = w.aliceProject) {
  const run = w.store.createRun(newRunInput(project));
  w.store.updateRun(run.id, { state: 'complete', finishedAt, modelUsage: entries });
}
const answer = (w: World, source: 'personal_agent' | 'assistant', input: number, output: number, userId = w.alice.id) =>
  w.store.addTokenUse({ userId, mode: 'fixture', source, projectId: null, model: 'Hermes agent', counts: { inputTokens: input, outputTokens: output, totalTokens: input + output } });

describe('token use stat', () => {
  it('lists every source in every period, all zero for a user who used nothing', () => {
    const w = world();
    const s = stat(w);
    expect(s.periods.map((p) => p.id)).toEqual(['7d', '30d', 'all']);
    for (const p of s.periods) {
      expect(p.rows.map((r) => r.source)).toEqual(TOKEN_SOURCES);
      for (const r of p.rows) expect(r).toMatchObject({ calls: 0, callsWithoutCounts: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
      expect(p.total).toEqual({ calls: 0, callsWithoutCounts: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    }
    expect(s.answersCountedSince).toBeNull();
  });

  it('adds up reviews over all of their models and answers per source, and totals them', () => {
    const w = world();
    review(w, w.clock.now().toISOString(), [usage(), usage({ model: 'second-model', calls: 1, inputTokens: 10, outputTokens: 1, totalTokens: 11 })]);
    review(w, w.clock.now().toISOString(), [usage({ calls: 3, inputTokens: 1000, outputTokens: 100, totalTokens: 1100 })], w.aliceOtherProject);
    const first = w.clock.now().toISOString();
    answer(w, 'personal_agent', 2000, 40);
    answer(w, 'personal_agent', 3000, 60);
    answer(w, 'assistant', 500, 5);

    expect(row(w, 'all', 'reviews')).toEqual({ source: 'reviews', calls: 6, callsWithoutCounts: 0, inputTokens: 1310, outputTokens: 151, totalTokens: 1461 });
    expect(row(w, 'all', 'personal_agent')).toEqual({ source: 'personal_agent', calls: 2, callsWithoutCounts: 0, inputTokens: 5000, outputTokens: 100, totalTokens: 5100 });
    expect(row(w, 'all', 'assistant')).toEqual({ source: 'assistant', calls: 1, callsWithoutCounts: 0, inputTokens: 500, outputTokens: 5, totalTokens: 505 });
    expect(period(w, 'all').total).toEqual({ calls: 9, callsWithoutCounts: 0, inputTokens: 6810, outputTokens: 256, totalTokens: 7066 });
    expect(stat(w).answersCountedSince).toBe(first);
  });

  it('puts each review and answer in the periods it falls in', () => {
    const w = world();
    const now = w.clock.now().getTime();
    const ago = (days: number) => new Date(now - days * DAY).toISOString();
    review(w, ago(40), [usage({ calls: 1, inputTokens: 1, outputTokens: 0, totalTokens: 1 })]);
    review(w, ago(10), [usage({ calls: 1, inputTokens: 10, outputTokens: 0, totalTokens: 10 })]);
    review(w, ago(1), [usage({ calls: 1, inputTokens: 100, outputTokens: 0, totalTokens: 100 })]);
    w.clock.set(ago(20));
    answer(w, 'personal_agent', 1000, 0);
    w.clock.set(ago(2));
    answer(w, 'personal_agent', 10_000, 0);
    w.clock.set(new Date(now));

    expect(row(w, '7d', 'reviews').totalTokens).toBe(100);
    expect(row(w, '30d', 'reviews').totalTokens).toBe(110);
    expect(row(w, 'all', 'reviews').totalTokens).toBe(111);
    expect(row(w, '7d', 'personal_agent').totalTokens).toBe(10_000);
    expect(row(w, '30d', 'personal_agent').totalTokens).toBe(11_000);
    expect(row(w, 'all', 'personal_agent').totalTokens).toBe(11_000);
    expect(period(w, '7d').total).toMatchObject({ calls: 2, totalTokens: 10_100 });
  });

  it('counts calls without counts as calls only, also for a review whose sums nobody measured', () => {
    const w = world();
    review(w, w.clock.now().toISOString(), [usage({ calls: 2, callsWithoutUsage: 2, inputTokens: 0, outputTokens: 0, totalTokens: 0 }), usage({ model: 'b', calls: 3, callsWithoutUsage: 1, inputTokens: 20, outputTokens: 2, totalTokens: 22 })]);
    w.store.addTokenUse({ userId: w.alice.id, mode: 'fixture', source: 'assistant', projectId: w.aliceProject.id, model: 'local-model', counts: null });
    expect(row(w, 'all', 'reviews')).toEqual({ source: 'reviews', calls: 5, callsWithoutCounts: 3, inputTokens: 20, outputTokens: 2, totalTokens: 22 });
    expect(row(w, 'all', 'assistant')).toEqual({ source: 'assistant', calls: 1, callsWithoutCounts: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  });

  it("never shows one user another user's use", () => {
    const w = world();
    review(w, w.clock.now().toISOString(), [usage()], w.bobProject);
    answer(w, 'personal_agent', 77, 7, w.bob.id);
    expect(period(w, 'all').total.calls).toBe(0);
    expect(stat(w).answersCountedSince).toBeNull();
    expect(period(w, 'all', w.bob.id).total).toMatchObject({ calls: 3, totalTokens: 434 });
  });
});
