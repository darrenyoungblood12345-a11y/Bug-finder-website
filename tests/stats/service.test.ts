import { describe, expect, it } from 'vitest';
import type { StatData } from '../../src/core/ports.ts';
import type { User } from '../../src/core/types.ts';
import { STAT_FAILED_TEXT, StatUnavailableError, createStatsService } from '../../src/stats/index.ts';
import { recordTokenUse } from '../../src/stats/record.ts';

const USER: User = { id: 'usr_stats0000', githubUserId: null, login: 'alice', displayName: 'Alice', isFixture: true, createdAt: '2026-12-19T12:00:00.000Z' };
const DATA: StatData = { kind: 'tokens', tokens: { periods: [], answersCountedSince: null } };

describe('stats service', () => {
  it('gives one card per source, in order, each loaded for the user asked about', async () => {
    const asked: string[] = [];
    const stats = createStatsService({
      sources: [
        { id: 'first', title: 'First', load: (user) => (asked.push(user.id), DATA) },
        { id: 'second', title: 'Second', load: async (user) => (asked.push(user.id), DATA) },
      ],
    });
    expect(await stats.cards(USER)).toEqual([
      { id: 'first', title: 'First', data: DATA, unavailable: null },
      { id: 'second', title: 'Second', data: DATA, unavailable: null },
    ]);
    expect(asked).toEqual([USER.id, USER.id]);
  });

  it('keeps a card that cannot be loaded from taking the others with it', async () => {
    const warnings: string[] = [];
    const stats = createStatsService({
      sources: [
        { id: 'down', title: 'Down', load: () => Promise.reject(new StatUnavailableError('The agent host is not answering right now.')) },
        { id: 'broken', title: 'Broken', load: () => { throw new Error('ENOENT: /srv/secret/place'); } },
        { id: 'fine', title: 'Fine', load: () => DATA },
      ],
      logger: { warn: (m) => warnings.push(m) },
    });
    const cards = await stats.cards(USER);
    expect(cards[0]).toEqual({ id: 'down', title: 'Down', data: null, unavailable: 'The agent host is not answering right now.' });
    // What broke is for the log; the page gets a sentence that names nothing of the host.
    expect(cards[1]).toEqual({ id: 'broken', title: 'Broken', data: null, unavailable: STAT_FAILED_TEXT });
    expect(cards[2]).toEqual({ id: 'fine', title: 'Fine', data: DATA, unavailable: null });
    expect(warnings).toEqual(['stats: the "broken" card could not be loaded: ENOENT: /srv/secret/place']);
  });

  it('loads the cards side by side', async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<StatData>((resolve) => (release = () => resolve(DATA)));
    let fastLoaded = false;
    const stats = createStatsService({ sources: [{ id: 'slow', title: 'Slow', load: () => slow }, { id: 'fast', title: 'Fast', load: () => ((fastLoaded = true), DATA) }] });
    const cards = stats.cards(USER);
    await Promise.resolve();
    expect(fastLoaded).toBe(true);
    release();
    expect((await cards).map((c) => c.id)).toEqual(['slow', 'fast']);
  });
});

describe('recording the token use of an answer', () => {
  const call = { userId: USER.id, mode: 'live' as const, source: 'personal_agent' as const, projectId: null, model: 'Hermes agent' };

  it('stores the counts of the reply, with input plus output as the total when none was sent', () => {
    const rows: unknown[] = [];
    const store = { addTokenUse: (row: unknown) => void rows.push(row) };
    recordTokenUse(store, call, { usage: { promptTokens: 120, completionTokens: 30, totalTokens: 155 } });
    recordTokenUse(store, call, { usage: { promptTokens: 120, completionTokens: 30 } });
    recordTokenUse(store, call, { usage: null });
    expect(rows).toEqual([
      { ...call, counts: { inputTokens: 120, outputTokens: 30, totalTokens: 155 } },
      { ...call, counts: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } },
      { ...call, counts: null },
    ]);
  });

  it('never throws: an answer is not lost over its numbers', () => {
    const errors: string[] = [];
    const store = { addTokenUse: () => { throw new Error('database is locked'); } };
    expect(() => recordTokenUse(store, call, { usage: null }, { error: (m) => errors.push(m) })).not.toThrow();
    expect(() => recordTokenUse(store, call, { usage: null })).not.toThrow();
    expect(errors).toEqual(['stats: the token use of an answer could not be recorded: database is locked']);
  });
});
