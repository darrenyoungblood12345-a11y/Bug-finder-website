import { NotFoundError, ValidationError } from '../core/errors.ts';
import type { Store } from '../core/ports.ts';
import type { Chat } from '../core/types.ts';

/**
 * What the personal agent and the per-project assistant share about chats: a user has any
 * number of chats with each, a question is asked in one of them, and only that chat's earlier
 * exchanges are sent along with it.
 */

/** The title of the chat that holds what was said before chats existed (see the migration in src/db/schema.ts). */
export const EARLIER_CHAT_TITLE = 'Earlier conversation';
/** The longest title a person can give a chat. */
export const MAX_CHAT_TITLE = 80;
/** A title made from a question is cut to about this many characters. */
const TITLE_FROM_QUESTION = 60;
/** How many chats a list shows before "Show older chats". */
export const CHAT_LIST_LIMIT = 30;
/** The longest text a list of chats is searched for. */
export const MAX_CHAT_SEARCH = 100;

/**
 * Which chat a question is asked in: the id of one of the user's chats, or "new" for a chat that
 * starts with this question.
 */
export type ChatChoice = string;
export const NEW_CHAT = 'new';

/** A chat is named after its first question: one line, cut at a word where that keeps most of it. */
export function titleFromQuestion(question: string): string {
  const line = question.replace(/\s+/g, ' ').trim();
  if (line.length <= TITLE_FROM_QUESTION) return line || 'New chat';
  const cut = line.slice(0, TITLE_FROM_QUESTION);
  // A word that ends exactly where the room does is kept whole.
  const atWord = line[TITLE_FROM_QUESTION] === ' ' ? TITLE_FROM_QUESTION : cut.lastIndexOf(' ');
  return `${(atWord >= TITLE_FROM_QUESTION / 2 ? cut.slice(0, atWord) : cut).replace(/[\s.,;:!?-]+$/, '')}…`;
}

/** A title a person typed: one line of 1 to MAX_CHAT_TITLE characters. */
export function requireTitle(value: unknown): string {
  if (typeof value !== 'string') throw new ValidationError('The title must be text');
  const title = value.replace(/\s+/g, ' ').trim();
  if (title.length < 1 || title.length > MAX_CHAT_TITLE) throw new ValidationError(`The title must be between 1 and ${MAX_CHAT_TITLE} characters`);
  return title;
}

/** The text a list of chats is searched for, or undefined for no search. Never throws: a search is not worth an error page. */
export function searchText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim().slice(0, MAX_CHAT_SEARCH);
  return text === '' ? undefined : text;
}

/** One of this user's chats: with the personal agent (`projectId` null) or with that project's assistant. Null for anything else. */
export function ownedChat(store: Store, userId: string, projectId: string | null, chatId: string): Chat | null {
  const chat = store.getChat(userId, chatId);
  return chat && chat.projectId === projectId ? chat : null;
}

/** The chat with the newest message, or null when the user has none here. */
export function latestChat(store: Store, userId: string, projectId: string | null): Chat | null {
  return store.listChats(userId, projectId, { limit: 1 })[0] ?? null;
}

/**
 * The chat meant by a page from before chats existed, which knew one conversation and cannot say
 * which chat its question is for: the chat that conversation became, or a new one when there was
 * no conversation. Null when that is not certain. The question must then be neither stored nor
 * sent: in another chat it would be answered from exchanges the person was not looking at.
 */
export function chatOfOldPage(store: Store, userId: string, projectId: string | null): ChatChoice | null {
  const earlier = store.getEarlierChat(userId, projectId);
  return earlier === null ? NEW_CHAT : earlier.chatId;
}

/**
 * The chat a question goes into, made when the choice asks for a new one; without a choice, the
 * chat with the newest message (a new one when the user has none yet). Throws NotFoundError
 * for an id that is not one of this user's chats here. Call it only once the question is known
 * to be acceptable, so that a refused question never leaves an empty chat behind.
 */
export function chatForQuestion(store: Store, userId: string, projectId: string | null, choice: ChatChoice | undefined, question: string): Chat {
  const start = () => store.createChat({ userId, projectId, title: titleFromQuestion(question) });
  if (choice === NEW_CHAT) return start();
  if (choice === undefined) return latestChat(store, userId, projectId) ?? start();
  const chat = ownedChat(store, userId, projectId, choice);
  if (!chat) throw new NotFoundError('Chat not found');
  return chat;
}

/** Counts the questions that are being answered in each chat, so that a chat is not deleted under one. */
export function createAskingCount() {
  const asking = new Map<string, number>();
  return {
    begin(chatId: string): void {
      asking.set(chatId, (asking.get(chatId) ?? 0) + 1);
    },
    end(chatId: string): void {
      const left = (asking.get(chatId) ?? 1) - 1;
      if (left > 0) asking.set(chatId, left);
      else asking.delete(chatId);
    },
    has: (chatId: string): boolean => asking.has(chatId),
  };
}

export const CHAT_BUSY_TEXT = 'A question in this chat is still waiting for its answer. Delete the chat once the answer is here.';
