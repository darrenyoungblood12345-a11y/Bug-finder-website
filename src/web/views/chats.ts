import { CHAT_LIST_LIMIT, MAX_CHAT_SEARCH, MAX_CHAT_TITLE } from '../../chats/index.ts';
import type { ChatPage } from '../../chats/exchanges.ts';
import type { AssistantMessage, Chat, ChatSummary } from '../../core/types.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { shortTime } from '../labels.ts';
import { csrfField } from '../layout.ts';
import type { PageContext } from '../layout.ts';

/**
 * The parts of a page with chats that the personal agent and the per-project assistant share:
 * the list of past chats beside the open one, the head of a chat with its rename and delete
 * forms, and the start of a new chat. Everything works without scripts.
 */

export interface ChatListView {
  /** Where these chats live: "/agent", or "/projects/<id>/assistant". */
  base: string;
  /** The chats to list, the one with the newest message first. */
  chats: ChatSummary[];
  /** The chat that is open, or null on the page of a new chat. */
  current: Chat | null;
  /** The text the list was searched for, or "" for none. */
  search: string;
  /** More chats exist than are listed. */
  more: boolean;
  /** The list was asked for in full ("Show older chats"). */
  all: boolean;
  /** Chats with a question that has no answer yet. */
  answering: ReadonlySet<string>;
}

/** The chats to choose from for a question that came without one. */
export interface ChatChoiceView {
  /** The one with the newest message first. */
  chats: ChatSummary[];
  /** More chats exist than are listed. */
  more: boolean;
}

/** The list of chats: public/waiting.js replaces it with a fresh copy while a question waits. */
export const CHAT_LIST_ID = 'chat-list';
/** The page fragment of the last message, where the page opens after a question. */
export const NEWEST_MESSAGE_ID = 'newest';
/** In the address of a chat, the word that stands for one that does not exist yet. */
export const NEW_CHAT_SLUG = 'new';

/** What a new chat says in place of messages. */
export const NEW_CHAT_HINT = 'Type a question below, or pick a past chat from the list.';

export const chatHref = (base: string, chatId: string): string => `${base}/chats/${chatId}`;
/** The part of a chat with this message, opened at it. */
export const messageHref = (chatAddress: string, messageId: string): string => `${chatAddress}?at=${messageId}#${messageId}`;
/** Where a question for this chat is sent; for no chat, it starts a new one. */
export const askAction = (base: string, chat: Chat | null): string => `${chatHref(base, chat ? chat.id : NEW_CHAT_SLUG)}/ask`;

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function listItem(view: ChatListView, chat: ChatSummary): SafeHtml {
  const current = view.current?.id === chat.id;
  const state = view.answering.has(chat.id) ? 'answering' : count(chat.messageCount, 'msg', 'msgs');
  const address = chatHref(view.base, chat.id);
  return html`<li><a class="chat-list__item${current ? ' chat-list__item--current' : ''}" href="${chat.match ? messageHref(address, chat.match) : address}"${current ? html` aria-current="true"` : ''}>
    <span class="chat-list__title">${chat.title}</span>
    <span class="chat-list__meta">${shortTime(chat.lastMessageAt)} · ${state}</span>
  </a></li>`;
}

/** The address of the page that is open, with the list as it would be searched or shown in full. */
function listHref(view: ChatListView, options: { search?: string; all?: boolean }): string {
  const path = view.current ? chatHref(view.base, view.current.id) : chatHref(view.base, NEW_CHAT_SLUG);
  const query = new URLSearchParams();
  if (options.search) query.set('q', options.search);
  if (options.all) query.set('all', '1');
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

/**
 * The column beside a chat: a new chat, a search, and the past chats. On a narrow screen the
 * search and the list fold behind "Past chats"; the checkbox before them is what the label
 * opens and closes, so that needs no script either.
 */
export function chatRail(view: ChatListView): SafeHtml {
  const { chats, search } = view;
  const open = search !== '' || view.all;
  const none = search ? html`<p class="muted">No chat has “${search}” in its title or its messages.</p>` : html`<p class="muted">No chats yet.</p>`;
  return html`<nav class="chat__rail" aria-label="Chats">
    <input type="checkbox" id="chat-list-toggle" class="chat__toggle"${open ? html` checked` : ''}>
    <div class="chat__rail-top">
      <a class="button" href="${chatHref(view.base, NEW_CHAT_SLUG)}">+ New chat</a>
      <label for="chat-list-toggle" class="button chat__toggle-label">Past chats</label>
    </div>
    <div class="chat__past">
      <form method="get" action="${listHref(view, {})}" class="chat__search" role="search">
        <input type="search" name="q" value="${search}" maxlength="${MAX_CHAT_SEARCH}" placeholder="Search chats…" aria-label="Search past chats">
        <button type="submit" class="button button--small">Search</button>
      </form>
      ${search ? html`<p class="muted chat__found">${count(chats.length, 'chat', 'chats')} found. <a href="${listHref(view, {})}">Show all chats</a></p>` : ''}
      ${chats.length === 0 ? none : ''}
      <ul class="chat-list" id="${CHAT_LIST_ID}"${view.answering.size > 0 ? html` data-pending="true"` : ''}>${chats.map((chat) => listItem(view, chat))}</ul>
      ${view.more
        ? view.all
          ? html`<p class="muted">Only the chats with the newest messages are listed. Search to find an older one.</p>`
          : html`<p><a href="${listHref(view, { search, all: true })}">Show older chats</a></p>`
        : ''}
    </div>
  </nav>`;
}

/** Which part of the open chat its messages are. Left out: they are the whole chat. */
export type ShownPart = Omit<ChatPage<unknown>, 'messages'>;

/** The messages of the open chat as list items, with links to what comes before and after them. */
export function withMoreMessages(chatAddress: string, part: ShownPart | undefined, items: SafeHtml[]): SafeHtml {
  const more = (at: string | null | undefined, text: string) => (at ? html`<li class="conversation__more"><a href="${chatAddress}?at=${at}">${text}</a></li>` : '');
  return html`${more(part?.earlier, 'Show earlier messages')}${items}${more(part?.later, 'Show later messages')}`;
}

export const NO_QUESTION_TEXT = 'The question this answers is not in this chat any more.';

/** Tells of an answer that its question is not there. `messages` are shown together, and an answer always with its question. */
export function lacksQuestion(messages: Pick<AssistantMessage, 'role' | 'turnId'>[]): (message: Pick<AssistantMessage, 'role' | 'turnId'>) => boolean {
  const asked = new Set(messages.filter((m) => m.role === 'user').map((m) => m.turnId));
  return (m) => m.role === 'assistant' && Boolean(m.turnId) && !asked.has(m.turnId);
}

/** The title of the open chat, with the forms that rename and delete it folded away beside it. */
export function chatHead(ctx: PageContext, base: string, chat: Chat, messageCount: number): SafeHtml {
  const href = chatHref(base, chat.id);
  return html`<div class="chat__head">
    <h2 class="chat__title">${chat.title}</h2>
    <details class="chat__action">
      <summary>Rename</summary>
      <form method="post" action="${href}/rename" class="form-row">
        ${csrfField(ctx)}
        <label class="field">New title <input type="text" name="title" value="${chat.title}" maxlength="${MAX_CHAT_TITLE}" required></label>
        <button type="submit" class="button">Save title</button>
      </form>
    </details>
    <details class="chat__action">
      <summary>Delete</summary>
      <form method="post" action="${href}/delete">
        ${csrfField(ctx)}
        <p>Delete this chat and its ${count(messageCount, 'message', 'messages')}? This cannot be undone.</p>
        <button type="submit" class="button">Delete chat</button>
      </form>
    </details>
  </div>`;
}

/** What a new chat shows in place of messages: who it is with, and questions that start it at a tap. */
export function newChatIntro(ctx: PageContext, base: string, options: { heading: string; starters: string[]; waiting: string }): SafeHtml {
  return html`<div class="chat__empty">
    <h2>${options.heading}</h2>
    <p class="muted">${NEW_CHAT_HINT}</p>
    <div class="chat__starters">
      ${options.starters.map(
        (question) => html`<form method="post" action="${askAction(base, null)}" class="inline-form" data-waiting="${options.waiting}">
          ${csrfField(ctx)}<input type="hidden" name="question" value="${question}"><button type="submit" class="button">${question}</button>
        </form>`,
      )}
    </div>
  </div>`;
}

/**
 * The form of a question that came without saying which chat it is for: what the person typed,
 * and a button for each chat it can go into. The list of chats is not beside it on purpose,
 * since following a link would lose the text.
 */
export function whichChatForm(ctx: PageContext, base: string, view: ChatChoiceView, options: { label: string; question: string; waiting: string }): SafeHtml {
  const into = (chat: ChatSummary) => html`<li><button type="submit" class="button" formaction="${askAction(base, chat)}">${chat.title}</button>
    <span class="muted">${shortTime(chat.lastMessageAt)} · ${count(chat.messageCount, 'msg', 'msgs')}</span></li>`;
  const newest = view.chats.slice(0, CHAT_LIST_LIMIT);
  const older = view.chats.slice(CHAT_LIST_LIMIT);
  // The newline after <textarea> is dropped by the browser, so one the person typed first is kept.
  return html`<section class="card">
    <h2>Which chat is this question for?</h2>
    <form method="post" action="${askAction(base, null)}" class="stack-form" data-waiting="${options.waiting}">
      ${csrfField(ctx)}
      <label class="field">${options.label} <textarea name="question" rows="3" maxlength="2000" required>
${options.question}</textarea></label>
      <button type="submit" class="button button--primary">Ask in a new chat</button>
      ${newest.length > 0 ? html`<p>Or ask in one of your chats:</p><ul class="plain-list">${newest.map(into)}</ul>` : ''}
      ${older.length > 0 ? html`<details><summary>Older chats</summary><ul class="plain-list">${older.map(into)}</ul></details>` : ''}
      ${view.more ? html`<p class="muted">Only the chats with the newest messages are listed.</p>` : ''}
    </form>
  </section>`;
}

/** The list of chats beside the open chat. */
export function chatLayout(view: ChatListView, main: SafeHtml): SafeHtml {
  return html`<div class="chat">
    ${chatRail(view)}
    <section class="card chat__main">${main}</section>
  </div>`;
}
