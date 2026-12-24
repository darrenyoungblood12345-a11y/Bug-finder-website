import type { AssistantMessage } from '../core/types.ts';

/**
 * A chat as exchanges: a question together with its own answers. What is shown at a time, and
 * what is sent along with a question, is cut between exchanges and never inside one: a window of
 * the newest messages can begin between a question and its answer. How they are read from a chat
 * of any length, a part at a time, is in src/chats/reader.ts.
 */

/** What telling exchanges apart needs to know of a message, in either kind of chat. */
export type TurnMessage = Pick<AssistantMessage, 'role' | 'source' | 'turnId'>;

/** How many exchanges of a chat a page shows. The others are a link away. */
export const EXCHANGES_PER_PAGE = 50;

/**
 * Whose answers belong to which question among messages from before turn ids existed. Only what
 * is certain: the answer that came while exactly one question waited for one. After "Q1, Q2, A1"
 * nothing says whose answer comes next. `messages` must be all of them, oldest first; an answer
 * that came while none waited shows that some are missing, and then nothing before it is certain.
 */
function certainAnswers<T extends TurnMessage>(messages: T[]): Map<T, T[]> {
  const answersOf = new Map<T, T[]>();
  let waiting = 0;
  let only: T | null = null; // the question that waits, when no other one does or did meanwhile
  let notices: T[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      only = waiting === 0 ? m : null;
      waiting += 1;
      notices = [];
    } else if (m.source === 'outage') {
      // An outage notice is always followed by the records answer, so it does not end a turn.
      notices.push(m);
    } else if (waiting === 0) {
      answersOf.clear();
    } else {
      waiting -= 1;
      if (only) answersOf.set(only, [...notices, m]);
      only = null;
      notices = [];
    }
  }
  return answersOf;
}

/**
 * Messages of a chat, oldest first, as exchanges in the order the questions were asked. They must
 * be all of the chat's, or all of the turns they are from: then they hold whole exchanges. A
 * question and its answers share a turn id, so an answer that came late, after newer exchanges,
 * still stands with its question. An answer whose question is not stored is an exchange of its
 * own, and so is each message without a turn id of which it is not certain whose it is. With
 * `whole` false (some of the chat's messages may be missing) it never is.
 */
export function exchangesOf<T extends TurnMessage>(messages: T[], whole = true): T[][] {
  const turns = new Map<string, T[]>();
  for (const m of messages) {
    if (!m.turnId) continue;
    const turn = turns.get(m.turnId) ?? [];
    turns.set(m.turnId, m.role === 'user' ? [m, ...turn] : [...turn, m]);
  }
  const answersOf = whole ? certainAnswers(messages.filter((m) => !m.turnId)) : new Map<T, T[]>();
  const placed = new Set([...answersOf.values()].flat());
  const exchanges: T[][] = [];
  for (const m of messages) {
    if (m.turnId) {
      const turn = turns.get(m.turnId) as T[];
      if (turn[0] === m) exchanges.push(turn);
    } else if (!placed.has(m)) {
      exchanges.push([m, ...(answersOf.get(m) ?? [])]);
    }
  }
  return exchanges;
}

/** The part of a chat that is shown at a time. */
export interface ChatPage<T> {
  /** Oldest first, each question followed by its own answers. */
  messages: T[];
  /** A message to open the page before this one at; null when this one starts at the chat's first message. */
  earlier: string | null;
  /** The same for the page after this one; null when this one ends at the chat's newest message. */
  later: string | null;
  /** How many messages the chat holds in all, also those that are not shown: deleting it deletes them. */
  stored: number;
}
