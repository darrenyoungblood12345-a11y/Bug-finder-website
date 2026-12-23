import { describe, expect, it } from 'vitest';
import { EXCHANGES_PER_PAGE, exchangesOf, pageOf } from '../../src/chats/exchanges.ts';
import type { AssistantSource } from '../../src/core/types.ts';

const SOURCES: Record<string, AssistantSource> = { q: 'user', a: 'agent', o: 'outage', r: 'records' };
/** "q1" is a question, "a1" an answer, "o1" an outage notice, "r1" a records answer; ":t" gives it a turn id. */
const row = (text: string) => {
  const [id, turnId] = text.split(':') as [string, string | undefined];
  return { id, role: id[0] === 'q' ? ('user' as const) : ('assistant' as const), source: SOURCES[id[0]!]!, turnId: turnId ?? null };
};
const rows = (texts: string) => texts.split(' ').filter(Boolean).map(row);
const grouped = (exchanges: Array<Array<{ id: string }>>) => exchanges.map((e) => e.map((m) => m.id).join(' '));

describe('exchanges', () => {
  it.each([
    ['a late answer stands with its question', 'q1:x q2:y a2:y q3:z a3:z a1:x', true, ['q1 a1', 'q2 a2', 'q3 a3']],
    ['an answer stored before its question follows it', 'a1:x q1:x q2:y a2:y', true, ['q1 a1', 'q2 a2']],
    ['an outage notice and the records answer are one reply', 'q1:x o1:x r1:x', true, ['q1 o1 r1']],
    ['answers without their question are an exchange of their own', 'q1:x o9:gone a1:x r9:gone', true, ['q1 a1', 'o9 r9']],
    ['without turn ids, one question at a time', 'q1 a1 q2 o2 r2 q3', true, ['q1 a1', 'q2 o2 r2', 'q3']],
    ['without turn ids, nothing is guessed while two wait', 'q1 q2 a1 a2 q3 a3', true, ['q1', 'q2', 'a1', 'a2', 'q3 a3']],
    ['a question that was never answered leaves the later ones uncertain', 'q1 q2 a2 q3 a3', true, ['q1', 'q2', 'a2', 'q3', 'a3']],
    ['messages with a turn id between them change nothing', 'q1 q8:x a1 a8:x', true, ['q1 a1', 'q8 a8']],
    ['one answer too many makes all before it uncertain', 'q2 a1 a2 q3 a3', true, ['q2', 'a1', 'a2', 'q3 a3']],
    ['without turn ids, nothing is certain where messages may be missing', 'q2 a1 q8:x a8:x', false, ['q2', 'a1', 'q8 a8']],
  ])('%s', (_name, stored, whole, expected) => {
    expect(grouped(exchangesOf(rows(stored), whole))).toEqual(expected);
  });

  it('hold every message once', () => {
    const all = rows('a7:gone q1 q2:x a1 q3 q4 a2:x a3 r8:gone a4 q5 o5 r5');
    expect(exchangesOf(all).flat().map((m) => m.id).sort()).toEqual(all.map((m) => m.id).sort());
  });
});

describe('the pages of a chat', () => {
  const long = (n: number) => exchangesOf(rows(Array.from({ length: n }, (_, i) => `q${i}:t${i} a${i}:t${i}`).join(' ')));

  it('are one page while they fit', () => {
    expect(pageOf(exchangesOf([]))).toEqual({ messages: [], earlier: null, later: null });
    expect(pageOf(long(EXCHANGES_PER_PAGE), 'a3')).toMatchObject({ earlier: null, later: null });
    expect(pageOf(long(EXCHANGES_PER_PAGE)).messages).toHaveLength(2 * EXCHANGES_PER_PAGE);
  });

  it('are always full, start at the message asked for, and lead to each other', () => {
    const chat = long(2 * EXCHANGES_PER_PAGE + 10);
    const newest = pageOf(chat);
    expect(newest.messages[0]!.id).toBe(`q${EXCHANGES_PER_PAGE + 10}`);
    expect(newest.later).toBeNull();
    const middle = pageOf(chat, newest.earlier!);
    expect(middle.messages[0]!.id).toBe('q10');
    expect(pageOf(chat, middle.later!)).toEqual(newest);
    const first = pageOf(chat, middle.earlier!);
    expect(first).toMatchObject({ earlier: null, later: `q${EXCHANGES_PER_PAGE}` });
    expect(first.messages).toHaveLength(2 * EXCHANGES_PER_PAGE);
    expect(pageOf(chat, 'a5').messages[0]!.id).toBe('q5');
    expect(pageOf(chat, 'a100')).toEqual(newest);
    expect(pageOf(chat, 'nothing')).toEqual(newest);
  });
});
