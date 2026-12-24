import { EXCHANGES_PER_PAGE, exchangesOf } from './exchanges.ts';
import type { ChatPage } from './exchanges.ts';
import type { ChatOutline, MessageOutline } from '../core/ports.ts';

/**
 * Reads a chat a part at a time, from the end that is asked for: opening a chat, or asking in it,
 * takes as long after thousands of questions as after a hundred. Everything here works on
 * outlines (what a message is and which turn it is of), so the texts are read only of the messages
 * that are shown or sent.
 *
 * An exchange stands where its question does. An answer that came late, after newer exchanges, is
 * met first when reading backwards. Its turn is looked up then, and tells that it begins nothing.
 */

/** How many messages are read at a time. A page takes one to three times that with the exchanges before it. */
const BATCH = 100;

type Exchange = MessageOutline[];

/** The page of a chat that holds nothing, or that is not there. */
export const EMPTY_PAGE: ChatPage<never> = { messages: [], earlier: null, later: null, stored: 0 };

/** The first `count` of them. No more than these are read. */
export function* first<T>(count: number, all: Iterable<T>): Generator<T> {
  if (count <= 0) return;
  for (const one of all) {
    yield one;
    if (--count === 0) return;
  }
}

export interface ChatReader {
  /** The exchanges of the chat, the newest one first. Read as they are taken. */
  newestFirst(): Iterable<Exchange>;
  /**
   * The page that starts with the exchange of the message `at`; the newest one without `at`, or
   * when the chat has no such message. Every page but that of a short chat is full.
   */
  page(at?: string): ChatPage<MessageOutline>;
}

/**
 * `whole` false: some of the chat's messages may be missing (see exchangesOf). `shown` leaves out
 * exchanges that are not to be shown.
 */
export function readChat(chat: ChatOutline, whole: boolean, shown: (exchanges: Exchange[]) => Exchange[] = (all) => all): ChatReader {
  // Which question an answer without a turn id belongs to is only certain from all such messages
  // (see exchangesOf). There are none in a chat that began since turn ids exist.
  let old: Exchange[] | undefined;
  const withoutTurn = () => (old ??= exchangesOf(chat.withoutTurn(), whole));
  const idOf = (exchange: Exchange | undefined) => exchange?.[0]?.id ?? null;

  /** The exchanges that begin with one of these messages, in the order of the messages. */
  function begunBy(messages: MessageOutline[]): Exchange[] {
    const turns = new Set(messages.flatMap((m) => (m.turnId ? [m.turnId] : [])));
    const ofTurns = turns.size === 0 ? [] : exchangesOf(chat.ofTurns([...turns]));
    const exchanges = messages.some((m) => !m.turnId) ? [...ofTurns, ...withoutTurn()] : ofTurns;
    const byFirst = new Map(exchanges.map((exchange) => [idOf(exchange), exchange]));
    const begun = messages.map((m) => byFirst.get(m.id)).filter((exchange) => exchange !== undefined);
    return shown(begun);
  }

  /** The exchanges on one side of a message, the nearest first; without one, from that end of the chat. */
  function* beside(side: 'older' | 'newer', message: string | null): Generator<Exchange> {
    for (let at = message; ; ) {
      const batch = chat.beside(side, at, BATCH);
      yield* begunBy(batch);
      if (batch.length < BATCH) return;
      at = batch.at(-1)!.id;
    }
  }

  function exchangeOf(id: string): Exchange | undefined {
    const message = chat.message(id);
    if (!message) return undefined;
    const exchanges = message.turnId ? exchangesOf(chat.ofTurns([message.turnId])) : withoutTurn().filter((exchange) => exchange.some((m) => m.id === id));
    return shown(exchanges)[0];
  }

  const newestFirst = () => beside('older', null);

  return {
    newestFirst,
    page(at) {
      const start = at === undefined ? undefined : exchangeOf(at);
      if (start) {
        const newer = [...first(EXCHANGES_PER_PAGE, beside('newer', idOf(start)))];
        // With fewer after it, the newest page has it too.
        if (newer.length >= EXCHANGES_PER_PAGE - 1) {
          const before = [...first(EXCHANGES_PER_PAGE, beside('older', idOf(start)))];
          return { messages: [start, ...newer.slice(0, EXCHANGES_PER_PAGE - 1)].flat(), earlier: idOf(before.at(-1)), later: idOf(newer[EXCHANGES_PER_PAGE - 1]), stored: chat.count() };
        }
      }
      const newest = [...first(2 * EXCHANGES_PER_PAGE, newestFirst())];
      const before = newest.splice(EXCHANGES_PER_PAGE);
      return { messages: newest.reverse().flat(), earlier: idOf(before.at(-1)), later: null, stored: chat.count() };
    },
  };
}
