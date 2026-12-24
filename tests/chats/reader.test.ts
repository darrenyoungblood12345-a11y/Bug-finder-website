import { describe, expect, it } from 'vitest';
import { completePairs } from '../../src/assistant/index.ts';
import { EXCHANGES_PER_PAGE, exchangesOf } from '../../src/chats/exchanges.ts';
import { first, readChat } from '../../src/chats/reader.ts';
import type { ChatOutline, MessageOutline, Store } from '../../src/core/ports.ts';
import type { AssistantSource, Chat } from '../../src/core/types.ts';
import { world } from '../db/helpers.ts';
import type { World } from '../db/helpers.ts';

const SOURCES: Record<string, AssistantSource> = { q: 'user', a: 'agent', o: 'outage', r: 'records' };

/** Both kinds of chat: with the personal agent, and about a project. */
const KINDS = [
  ['personal agent', (w: World): string | null => (void w, null)],
  ['project', (w: World): string | null => w.aliceProject.id],
] as const;

/** Stores "q1:t" as a question of turn t, "a1" as an answer without a turn id, and so on (see exchanges.test.ts). Gives what each stored id was called. */
function fill(w: World, chat: Chat, texts: string[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const text of texts) {
    const [name, turnId] = text.split(':') as [string, string | undefined];
    // Some messages are of the same moment as the one before.
    if (name.endsWith('5')) w.clock.advance(1);
    const message = { userId: w.alice.id, chatId: chat.id, role: name[0] === 'q' ? ('user' as const) : ('assistant' as const), content: name, citations: [], source: SOURCES[name[0]!]!, turnId: turnId ?? null };
    names.set((chat.projectId === null ? w.store.addPersonalAgentMessage(message) : w.store.addAssistantMessage({ ...message, projectId: chat.projectId })).id, name);
  }
  return names;
}

const turns = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => [`q${from + i}:t${from + i}`, `a${from + i}:t${from + i}`]).flat();
const outlineOf = (store: Store, chat: Chat) => store.chatOutline(chat.userId, chat.projectId, chat.id)!;

/** What a page holds, worked out from all of the chat at once. */
function pageOfAll(all: MessageOutline[][], stored: number, at?: string) {
  const newest = Math.max(0, all.length - EXCHANGES_PER_PAGE);
  const found = at === undefined ? -1 : all.findIndex((exchange) => exchange.some((m) => m.id === at));
  const start = found === -1 ? newest : Math.min(found, newest);
  return {
    messages: all.slice(start, start + EXCHANGES_PER_PAGE).flat(),
    earlier: start === 0 ? null : all[Math.max(0, start - EXCHANGES_PER_PAGE)]![0]!.id,
    later: start === newest ? null : all[start + EXCHANGES_PER_PAGE]![0]!.id,
    stored,
  };
}

/** The same numbers on every run. */
function numbers(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * below);
  };
}

/** Questions that overlap, late answers, answers or questions that are not stored, and messages from before turn ids. */
function anyChat(pick: (below: number) => number, questions: number, oldOnes: number): string[] {
  const texts: string[] = [];
  const waiting: string[][] = [];
  const answer = () => texts.push(...(waiting.splice(pick(waiting.length), 1)[0] ?? []));
  for (let i = 0; i < questions; i++) {
    const turn = i < oldOnes ? '' : `:t${i}`;
    if (pick(20) > 0) texts.push(`q${i}${turn}`);
    if (pick(15) > 0) waiting.push(pick(5) === 0 ? [`o${i}${turn}`, `r${i}${turn}`] : [`a${i}${turn}`]);
    while (waiting.length > 0 && pick(3) > 0) answer();
  }
  while (waiting.length > 0 && pick(10) > 0) answer();
  return texts;
}

describe.each(KINDS)('reading a %s chat a part at a time', (_kind, projectOf) => {
  const chatIn = (w: World) => w.store.createChat({ userId: w.alice.id, projectId: projectOf(w), title: 'A chat' });

  it('shows one page while the exchanges fit', () => {
    const w = world();
    const chat = chatIn(w);
    const read = () => readChat(outlineOf(w.store, chat), true);
    expect(read().page()).toEqual({ messages: [], earlier: null, later: null, stored: 0 });
    const names = fill(w, chat, turns(0, EXCHANGES_PER_PAGE));
    expect(read().page()).toMatchObject({ earlier: null, later: null, stored: 2 * EXCHANGES_PER_PAGE });
    expect(read().page().messages.map((m) => names.get(m.id))).toEqual([...names.values()]);
    expect(read().page([...names.keys()][7])).toEqual(read().page());
  });

  it('shows full pages that start at the message asked for and lead to each other', () => {
    const w = world();
    const chat = chatIn(w);
    const names = fill(w, chat, turns(0, 2 * EXCHANGES_PER_PAGE + 10));
    const idOf = (name: string) => [...names].find(([, one]) => one === name)![0];
    const page = (at?: string) => readChat(outlineOf(w.store, chat), true).page(at);
    const newest = page();
    expect(names.get(newest.messages[0]!.id)).toBe(`q${EXCHANGES_PER_PAGE + 10}`);
    expect(newest.later).toBeNull();
    const middle = page(newest.earlier!);
    expect(names.get(middle.messages[0]!.id)).toBe('q10');
    expect(page(middle.later!)).toEqual(newest);
    const oldest = page(middle.earlier!);
    expect(oldest.earlier).toBeNull();
    expect(names.get(oldest.later!)).toBe(`q${EXCHANGES_PER_PAGE}`);
    expect(oldest.messages).toHaveLength(2 * EXCHANGES_PER_PAGE);
    expect(names.get(page(idOf('a5')).messages[0]!.id)).toBe('q5');
    expect(page(idOf('a100'))).toEqual(newest);
    expect(page('msg_nothing')).toEqual(newest);
  });

  it('finds the same exchanges and pages as from all of the chat at once, whatever it holds', () => {
    const w = world();
    const pick = numbers(7);
    for (let round = 0; round < 24; round++) {
      const chat = chatIn(w);
      const questions = [3, 60, 130, 210][round % 4]!;
      const names = [...fill(w, chat, anyChat(pick, questions, [0, 0, Math.floor(questions / 3), questions][round % 3 === 0 ? 0 : pick(4)]!)).keys()];
      const outline = outlineOf(w.store, chat);
      const messages = outline.beside('newer', null, 10_000);
      expect(messages.map((m) => m.id)).toEqual(names);
      expect(outline.beside('older', null, 10_000)).toEqual([...messages].reverse());
      const hidden = new Set(names.filter(() => pick(9) === 0));
      const without = (exchanges: MessageOutline[][]) => exchanges.filter((exchange) => !exchange.some((m) => hidden.has(m.id)));
      for (const whole of [true, false]) {
        for (const shown of [undefined, without]) {
          const all = exchangesOf(messages, whole);
          const seen = shown ? shown(all) : all;
          const reader = readChat(outline, whole, shown);
          expect([...reader.newestFirst()].reverse()).toEqual(seen);
          for (const at of [undefined, 'msg_nothing', ...Array.from({ length: 6 }, () => names[pick(names.length)]!)]) expect(reader.page(at)).toEqual(pageOfAll(seen, names.length, at));
        }
      }
    }
  });

  it('gives nothing of a chat that is not of this user in this place', () => {
    const w = world();
    const chat = chatIn(w);
    const [id] = fill(w, chat, turns(0, 1)).keys();
    expect(w.store.chatOutline(w.bob.id, chat.projectId, chat.id)).toBeNull();
    expect(w.store.chatOutline(w.alice.id, chat.projectId === null ? w.aliceProject.id : null, chat.id)).toBeNull();
    expect(w.store.chatOutline(w.alice.id, w.aliceOtherProject.id, chat.id)).toBeNull();
    const other = chatIn(w);
    expect(outlineOf(w.store, other).message(id!)).toBeNull();
    expect(outlineOf(w.store, other).ofTurns(['t0'])).toEqual([]);
    expect(outlineOf(w.store, other).beside('newer', id!, 10)).toEqual([]);
    expect(w.store.getPersonalAgentMessages(w.bob.id, [id!])).toEqual([]);
    expect(w.store.getAssistantMessages(w.bob.id, w.aliceProject.id, [id!])).toEqual([]);
    expect(w.store.getAssistantMessages(w.alice.id, w.aliceOtherProject.id, [id!])).toEqual([]);
  });

  it('gives the texts of the messages asked for, in that order', () => {
    const w = world();
    const chat = chatIn(w);
    const names = fill(w, chat, turns(0, 3));
    const wanted = [...names.keys()].reverse().slice(1, 4);
    const texts = projectOf(w) === null ? w.store.getPersonalAgentMessages(w.alice.id, [...wanted, 'msg_nothing']) : w.store.getAssistantMessages(w.alice.id, w.aliceProject.id, [...wanted, 'msg_nothing']);
    expect(texts.map((m) => m.content)).toEqual(wanted.map((id) => names.get(id)));
  });
});

describe.each(KINDS)('a %s chat of thousands of questions in the database', (_kind, projectOf) => {
  it('regression: opens about as fast as one of a few hundred', () => {
    const w = world();
    const longest = (questions: number) => {
      const chat = w.store.createChat({ userId: w.alice.id, projectId: projectOf(w), title: 'A chat' });
      const names = [...fill(w, chat, turns(0, questions)).keys()];
      const work = () => {
        const reader = readChat(outlineOf(w.store, chat), true);
        reader.page();
        reader.page(names[questions]);
        completePairs(reader.newestFirst());
      };
      return () => {
        const start = performance.now();
        for (let i = 0; i < 5; i++) work();
        return performance.now() - start;
      };
    };
    const short = longest(300);
    const long = longest(5000);
    // Taken in turns, the fastest of each: what else the machine does slows both.
    const times = Array.from({ length: 8 }, () => [short(), long()] as const);
    const fastest = (which: 0 | 1) => Math.min(...times.map((one) => one[which]));
    // Going through all of it takes five times as long, and more with every question.
    expect(fastest(1)).toBeLessThan(3 * fastest(0));
  });
});

describe('a chat of thousands of questions', () => {
  /** A chat that counts how many messages are read of it. */
  function counted(messages: MessageOutline[]) {
    const read = { messages: 0 };
    const giving = (some: MessageOutline[]) => ((read.messages += some.length), some);
    const at = new Map(messages.map((m, i) => [m.id, i]));
    const outline: ChatOutline = {
      beside: (side, id, limit) => {
        if (side === 'older') return giving(messages.slice(0, id === null ? undefined : at.get(id)).slice(-limit).reverse());
        return giving(messages.slice(id === null ? 0 : at.get(id)! + 1).slice(0, limit));
      },
      ofTurns: (ids) => giving(messages.filter((m) => m.turnId !== null && ids.includes(m.turnId))),
      withoutTurn: () => giving(messages.filter((m) => m.turnId === null)),
      message: (id) => giving(messages.filter((m) => m.id === id))[0] ?? null,
      count: () => messages.length,
    };
    return { outline, read };
  }
  const outlines = (texts: string[]) => texts.map((text) => ({ id: text, role: text[0] === 'q' ? ('user' as const) : ('assistant' as const), source: SOURCES[text[0]!]!, turnId: text.split(':')[1]! }));

  it.each([300, 5000])('regression: with %i of them, no more is read for a page or for the next question', (questions) => {
    const { outline, read } = counted(outlines(turns(0, questions)));
    const chat = readChat(outline, true);
    const middle = `q${questions / 2}:t${questions / 2}`;
    for (const work of [() => chat.page(), () => chat.page(middle), () => completePairs(chat.newestFirst(), `t${questions - 1}`)]) {
      read.messages = 0;
      work();
      expect(read.messages).toBeGreaterThan(0);
      expect(read.messages).toBeLessThanOrEqual(1000);
    }
    expect(completePairs(chat.newestFirst(), `t${questions - 1}`).map((m) => m.id.split(':')[0])).toEqual([4, 3, 2].flatMap((back) => [`q${questions - back}`, `a${questions - back}`]));
  });

  it('does not go through all of it for an answer when none of the last questions got one', () => {
    const { outline, read } = counted(outlines([...turns(0, 10), ...turns(10, 5000).map((text) => text.replace('a', 'r'))]));
    expect(completePairs(readChat(outline, true).newestFirst())).toEqual([]);
    expect(read.messages).toBeLessThanOrEqual(1000);
  });

  it('takes no more of what it is given than asked', () => {
    let given = 0;
    const endless = (function* () {
      for (;;) yield ++given;
    })();
    expect([...first(3, endless)]).toEqual([1, 2, 3]);
    expect(given).toBe(3);
    expect([...first(0, [1])]).toEqual([]);
  });
});
