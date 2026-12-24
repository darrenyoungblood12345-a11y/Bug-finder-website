import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { createAssistantService } from '../../src/assistant/index.ts';
import { EARLIER_CHAT_TITLE } from '../../src/chats/index.ts';
import { isId } from '../../src/core/ids.ts';
import type { Store } from '../../src/core/ports.ts';
import { openStore } from '../../src/db/index.ts';
import { createPersonalAgentService } from '../../src/personal-agent/index.ts';
import { fakeModel, fakeReviews } from '../assistant/helpers.ts';
import { world } from './helpers.ts';
import { BEFORE_CHATS, FIRST_WITH_CHATS, FIRST_WITH_LATE_MESSAGES, addOldChat, addOldProject, addOldUser, migrateTo, oldDatabase, oldWriter } from './old-database.ts';
import type { OldMessage } from './old-database.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const ALEX = 'usr_old00000000a';
const BLAKE = 'usr_old00000000b';
const SHOP = 'prj_old00000000a';
const at = (minute: number) => `2026-12-21T10:${String(minute).padStart(2, '0')}:00.000Z`;

/** A database of the version before chats, with two users and a project of the first one. */
function beforeChats(): { path: string; old: Database.Database } {
  const dir = mkdtempSync(join(tmpdir(), 'bug-finder-earlier-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'store.sqlite');
  const old = oldDatabase(path, BEFORE_CHATS);
  cleanups.push(() => old.close());
  addOldUser(old, ALEX, 'alex', at(0));
  addOldUser(old, BLAKE, 'blake', at(0));
  addOldProject(old, SHOP, ALEX, 1, 'demo/shop', at(0));
  return { path, old };
}

function opened(path: string): Store {
  const store = openStore({ path });
  cleanups.push(() => store.close());
  return store;
}

let made = 0;
const message = (userId: string, role: 'user' | 'assistant', content: string, minute: number, turnId: string | null): OldMessage => ({
  id: `msg_old${String(++made).padStart(9, '0')}`,
  userId,
  role,
  content,
  source: role === 'user' ? 'user' : 'agent',
  createdAt: at(minute),
  turnId,
});

describe('the chat of what was said before chats existed', () => {
  it('is known after an upgrade that made it just now, and after one that made it long ago', () => {
    for (const long of [false, true]) {
      const { path, old } = beforeChats();
      const write = oldWriter(old);
      write.personal(message(ALEX, 'user', 'personal question', 1, 't1'));
      write.inProject(SHOP, message(ALEX, 'user', 'shop question', 2, null));
      if (long) {
        migrateTo(old, FIRST_WITH_CHATS);
        // Since then: renamed, and chats of the site's own that look like it in every other way.
        old.prepare('UPDATE chats SET title = ?').run('Renamed since');
        addOldChat(old, { id: 'chat_0123456789abcdef', userId: ALEX, projectId: null, title: EARLIER_CHAT_TITLE, at: at(1) });
        addOldChat(old, { id: 'chat_fedcba9876543210', userId: ALEX, projectId: SHOP, title: EARLIER_CHAT_TITLE, at: at(2) });
      }
      const store = opened(path);
      const personal = store.getEarlierChat(ALEX, null)!.chatId!;
      const inShop = store.getEarlierChat(ALEX, SHOP)!.chatId!;
      expect(store.listPersonalAgentMessages(ALEX, { chatId: personal }).map((m) => m.content)).toEqual(['personal question']);
      expect(store.listAssistantMessages(ALEX, SHOP, { chatId: inShop }).map((m) => m.content)).toEqual(['shop question']);
      expect(store.getEarlierChat(BLAKE, null)).toBeNull();
      expect(store.getEarlierChat(BLAKE, SHOP)).toBeNull();
    }
  });

  it('is not named where there are chats but it cannot be told whether one was deleted', () => {
    const { path, old } = beforeChats();
    oldWriter(old).personal(message(ALEX, 'user', 'personal question', 1, 't1'));
    migrateTo(old, FIRST_WITH_CHATS);
    old.prepare('DELETE FROM chats').run();
    addOldChat(old, { id: 'chat_0123456789abcdef', userId: ALEX, projectId: null, title: EARLIER_CHAT_TITLE, at: at(3) });
    const store = opened(path);
    expect(store.getEarlierChat(ALEX, null)).toEqual({ chatId: null });
    // Nothing at all is there in the project, nor for the other user.
    expect(store.getEarlierChat(ALEX, SHOP)).toBeNull();
    expect(store.getEarlierChat(BLAKE, null)).toBeNull();
  });

  it('is remembered as gone once it was deleted', () => {
    const { path, old } = beforeChats();
    oldWriter(old).personal(message(ALEX, 'user', 'personal question', 1, 't1'));
    const store = opened(path);
    const { chatId } = store.getEarlierChat(ALEX, null)!;
    const other = store.createChat({ userId: ALEX, projectId: null, title: EARLIER_CHAT_TITLE });
    expect(store.deleteChat(ALEX, other.id)).toBe(true);
    expect(store.getEarlierChat(ALEX, null)).toEqual({ chatId });
    expect(store.deleteChat(ALEX, chatId!)).toBe(true);
    expect(store.getEarlierChat(ALEX, null)).toEqual({ chatId: null });
  });

  it('does not exist in a database that always had chats, whatever a chat is called', () => {
    const w = world();
    const chat = w.store.createChat({ userId: w.alice.id, projectId: null, title: EARLIER_CHAT_TITLE });
    w.store.addPersonalAgentMessage({ userId: w.alice.id, chatId: chat.id, role: 'user', content: 'hi', citations: [], source: 'user' });
    expect(w.store.getEarlierChat(w.alice.id, null)).toBeNull();
  });
});

describe('messages stored without a chat by a site of the version before chats', () => {
  const personalIn = (store: Store, chatId: string) => store.listPersonalAgentMessages(ALEX, { chatId }).map((m) => m.content);
  const shopIn = (store: Store, chatId: string) => store.listAssistantMessages(ALEX, SHOP, { chatId }).map((m) => m.content);
  const homeless = (db: Database.Database) =>
    db.prepare('SELECT (SELECT COUNT(*) FROM personal_agent_messages WHERE chat_id IS NULL) + (SELECT COUNT(*) FROM assistant_messages WHERE chat_id IS NULL) AS n').get();

  it('puts a late answer into the chat of its question, while that site is still running', () => {
    const { path, old } = beforeChats();
    const write = oldWriter(old); // its statements are older than the upgrade, as in a site that runs on
    write.personal(message(ALEX, 'user', 'personal question', 1, 't1'));
    write.inProject(SHOP, message(ALEX, 'user', 'shop question', 2, 't2'));
    const store = opened(path);
    const [personal] = store.listChats(ALEX, null);
    const [shop] = store.listChats(ALEX, SHOP);
    store.renameChat(ALEX, personal!.id, 'Renamed since');
    const newer = store.createChat({ userId: ALEX, projectId: null, title: 'newer' });

    write.personal(message(ALEX, 'assistant', 'late personal answer', 5, 't1'));
    write.inProject(SHOP, message(ALEX, 'assistant', 'late shop answer', 6, 't2'));

    expect(personalIn(store, personal!.id)).toEqual(['personal question', 'late personal answer']);
    expect(shopIn(store, shop!.id)).toEqual(['shop question', 'late shop answer']);
    expect(store.listChats(ALEX, null).map((c) => [c.id, c.messageCount])).toEqual([[newer.id, 0], [personal!.id, 2]]);
    expect(store.getChat(ALEX, personal!.id)!.lastMessageAt).toBe(at(5));
    expect(store.getChat(ALEX, shop!.id)!.lastMessageAt).toBe(at(6));
    expect(store.listChats(ALEX, null, { search: 'late personal' }).map((c) => c.id)).toEqual([personal!.id]);
    expect(store.listChats(ALEX, SHOP, { search: 'late shop' }).map((c) => c.id)).toEqual([shop!.id]);
  });

  it('puts whole exchanges into the earlier conversation, and makes that chat when there is none', () => {
    const { path, old } = beforeChats();
    const write = oldWriter(old);
    write.personal(message(ALEX, 'user', 'before the upgrade', 1, 't1'));
    const store = opened(path);
    const [earlier] = store.listChats(ALEX, null);
    store.createChat({ userId: ALEX, projectId: null, title: EARLIER_CHAT_TITLE });

    write.personal(message(ALEX, 'user', 'late question', 3, 't2'));
    write.personal(message(ALEX, 'assistant', 'late answer', 4, 't2'));
    write.inProject(SHOP, message(ALEX, 'user', 'late shop question', 5, null)); // from before turn ids, too
    write.inProject(SHOP, message(ALEX, 'assistant', 'late shop answer', 6, null));
    write.personal(message(BLAKE, 'user', 'late question of Blake', 7, 't1')); // the same turn id as one of Alex's

    expect(personalIn(store, earlier!.id)).toEqual(['before the upgrade', 'late question', 'late answer']);
    expect(store.getChat(ALEX, earlier!.id)!.lastMessageAt).toBe(at(4));
    const shop = store.listChats(ALEX, SHOP);
    expect(shop).toMatchObject([{ title: EARLIER_CHAT_TITLE, projectId: SHOP, messageCount: 2, createdAt: at(5), lastMessageAt: at(6) }]);
    expect(isId(shop[0]!.id, 'chat')).toBe(true);
    expect(shopIn(store, shop[0]!.id)).toEqual(['late shop question', 'late shop answer']);
    const blake = store.listChats(BLAKE, null);
    expect(blake).toMatchObject([{ title: EARLIER_CHAT_TITLE, projectId: null, messageCount: 1, lastMessageAt: at(7) }]);
    // These are the chats that the pages of that version go on in.
    expect(store.getEarlierChat(ALEX, null)).toEqual({ chatId: earlier!.id });
    expect(store.getEarlierChat(ALEX, SHOP)).toEqual({ chatId: shop[0]!.id });
    expect(store.getEarlierChat(BLAKE, null)).toEqual({ chatId: blake[0]!.id });
  });

  it('never moves the time of the newest message back', () => {
    const { path, old } = beforeChats();
    const write = oldWriter(old);
    write.personal(message(ALEX, 'user', 'first', 1, 't1'));
    write.personal(message(ALEX, 'user', 'second', 9, 't2'));
    const store = opened(path);
    const { chatId } = store.getEarlierChat(ALEX, null)!;
    write.personal(message(ALEX, 'assistant', 'answer with an earlier clock', 5, 't1'));
    expect(store.getChat(ALEX, chatId!)).toMatchObject({ createdAt: at(1), lastMessageAt: at(9) });
  });

  it('keeps late messages in a chat of their own when the earlier conversation was deleted, which stays deleted', () => {
    const { path, old } = beforeChats();
    const write = oldWriter(old);
    write.personal(message(ALEX, 'user', 'personal question', 1, 't1'));
    write.inProject(SHOP, message(ALEX, 'user', 'shop question', 1, 't1'));
    const store = opened(path);
    for (const projectId of [null, SHOP]) store.deleteChat(ALEX, store.getEarlierChat(ALEX, projectId)!.chatId!);
    write.personal(message(ALEX, 'user', 'late question', 3, 't2'));
    write.personal(message(ALEX, 'assistant', 'late answer to what was deleted', 4, 't1'));
    write.inProject(SHOP, message(ALEX, 'user', 'late shop question', 3, 't2'));
    write.inProject(SHOP, message(ALEX, 'assistant', 'late shop answer', 4, 't2'));
    expect(homeless(old)).toEqual({ n: 0 });
    const late = store.listChats(ALEX, null);
    const lateInShop = store.listChats(ALEX, SHOP);
    expect(late).toMatchObject([{ title: EARLIER_CHAT_TITLE, messageCount: 2, createdAt: at(3), lastMessageAt: at(4) }]);
    expect(lateInShop).toMatchObject([{ title: EARLIER_CHAT_TITLE, messageCount: 2 }]);
    expect(personalIn(store, late[0]!.id)).toEqual(['late question', 'late answer to what was deleted']);
    expect(shopIn(store, lateInShop[0]!.id)).toEqual(['late shop question', 'late shop answer']);
    // No chat takes the place of the deleted one for the pages of that time.
    expect(store.getEarlierChat(ALEX, null)).toEqual({ chatId: null });
    expect(store.getEarlierChat(ALEX, SHOP)).toEqual({ chatId: null });

    // Nor when the chat of the late messages is deleted as well and more of them come.
    store.deleteChat(ALEX, late[0]!.id);
    write.personal(message(ALEX, 'user', 'later still', 5, 't3'));
    const again = store.listChats(ALEX, null);
    expect(again.map((c) => c.messageCount)).toEqual([1]);
    expect(again[0]!.id).not.toBe(late[0]!.id);
    expect(store.getEarlierChat(ALEX, null)).toEqual({ chatId: null });
  });

  it('does not show a late answer to a deleted question under another one', () => {
    const { path, old } = beforeChats();
    const write = oldWriter(old);
    write.personal(message(ALEX, 'user', 'deleted', 1, null));
    write.inProject(SHOP, message(ALEX, 'user', 'deleted', 1, null));
    const store = opened(path);
    for (const projectId of [null, SHOP]) store.deleteChat(ALEX, store.getEarlierChat(ALEX, projectId)!.chatId!);
    // The question between the two would stand after an exchange of theirs.
    for (const late of [message(ALEX, 'user', 'late question', 3, null), message(ALEX, 'user', 'another', 4, 't4'), message(ALEX, 'assistant', 'answer to the deleted one', 5, null)]) {
      write.personal(late);
      write.inProject(SHOP, { ...late, id: `${late.id}s` });
    }
    const deps = { store, reviews: fakeReviews(store), agents: null, mode: 'fixture' as const };
    const shown = [
      createPersonalAgentService(deps).page(ALEX, store.listChats(ALEX, null)[0]!.id),
      createAssistantService({ ...deps, model: fakeModel() }).page(ALEX, SHOP, store.listChats(ALEX, SHOP)[0]!.id),
    ];
    for (const page of shown) expect(page.messages.map((m) => m.content)).toEqual(['late question', 'another', 'answer to the deleted one']);
  });

  it('takes the place of the deleted conversation back from a chat that an earlier version gave it', () => {
    const { path, old } = beforeChats();
    const write = oldWriter(old);
    for (const user of [ALEX, BLAKE]) write.personal(message(user, 'user', 'personal question', 1, `t1${user}`));
    write.inProject(SHOP, message(ALEX, 'user', 'shop question', 1, 't1'));
    migrateTo(old, FIRST_WITH_LATE_MESSAGES);
    addOldChat(old, { id: 'chat_0123456789abcdef', userId: BLAKE, projectId: null, title: 'made by the site', at: at(2) });
    const gone = old.prepare('SELECT chat_id FROM earlier_chats WHERE user_id = ? AND project_id IS NULL').pluck().get(ALEX);
    old.prepare('DELETE FROM chats WHERE id = ?').run(gone);
    write.personal(message(ALEX, 'user', 'late question', 3, 't2'));
    const replaced = old.prepare('SELECT chat_id FROM earlier_chats WHERE user_id = ? AND project_id IS NULL').pluck().get(ALEX) as string;
    expect(replaced).toMatch(/^chat_/);

    const store = opened(path);
    expect(store.getEarlierChat(ALEX, null)).toEqual({ chatId: null });
    expect(personalIn(store, replaced)).toEqual(['late question']);
    // More late messages still join it, and the real earlier conversations are where they were.
    write.personal(message(ALEX, 'assistant', 'late answer', 4, 't2'));
    write.personal(message(ALEX, 'user', 'later question', 5, 't3'));
    expect(personalIn(store, replaced)).toEqual(['late question', 'late answer', 'later question']);
    const ofBlake = store.getEarlierChat(BLAKE, null)!.chatId!;
    expect(store.listPersonalAgentMessages(BLAKE, { chatId: ofBlake }).map((m) => m.content)).toEqual(['personal question']);
    expect(shopIn(store, store.getEarlierChat(ALEX, SHOP)!.chatId!)).toEqual(['shop question']);
  });

  it('tells such a chat by its age as well when the site had made no chat yet', () => {
    const { path, old } = beforeChats();
    const write = oldWriter(old);
    for (const user of [ALEX, BLAKE]) write.personal(message(user, 'user', 'personal question', 1, `t1${user}`));
    migrateTo(old, FIRST_WITH_LATE_MESSAGES);
    old
      .prepare(`INSERT INTO token_use (id, user_id, mode, source, model, created_at) VALUES ('use1', ?, 'fixture', 'personal_agent', 'm', ?)`)
      .run(BLAKE, at(2));
    old.prepare('DELETE FROM chats WHERE user_id = ?').run(ALEX);
    write.personal(message(ALEX, 'user', 'late question', 3, 't2'));
    const store = opened(path);
    expect(store.getEarlierChat(ALEX, null)).toEqual({ chatId: null });
    expect(store.listChats(ALEX, null)).toMatchObject([{ messageCount: 1 }]);
    expect(store.getEarlierChat(BLAKE, null)).toEqual({ chatId: store.listChats(BLAKE, null)[0]!.id });
  });

  it('picks up what was left without a chat by an upgrade that happened before', () => {
    const { path, old } = beforeChats();
    const write = oldWriter(old);
    write.personal(message(ALEX, 'user', 'personal question', 1, 't1'));
    migrateTo(old, FIRST_WITH_CHATS);
    const mine = 'chat_0123456789abcdef';
    addOldChat(old, { id: mine, userId: ALEX, projectId: SHOP, title: EARLIER_CHAT_TITLE, at: at(8) });
    write.personal(message(ALEX, 'assistant', 'late personal answer', 5, 't1'));
    write.personal(message(ALEX, 'user', 'late question', 6, 't2'));
    write.inProject(SHOP, message(ALEX, 'user', 'late shop question', 3, 't3'));
    write.inProject(SHOP, message(ALEX, 'assistant', 'late shop answer', 4, 't3'));
    write.personal(message(BLAKE, 'assistant', 'an answer without its question', 7, 't1'));
    expect(homeless(old)).toEqual({ n: 5 });

    const store = opened(path);
    expect(homeless(old)).toEqual({ n: 0 });
    expect(store.listChats(ALEX, null)).toMatchObject([{ messageCount: 3, createdAt: at(1), lastMessageAt: at(6) }]);
    expect(personalIn(store, store.getEarlierChat(ALEX, null)!.chatId!)).toEqual(['personal question', 'late personal answer', 'late question']);
    // The chat the site made itself is left alone, although it has the same title.
    const [, late] = store.listChats(ALEX, SHOP);
    expect(store.listChats(ALEX, SHOP).map((c) => [c.id, c.messageCount, c.lastMessageAt])).toEqual([[mine, 0, at(8)], [late!.id, 2, at(4)]]);
    expect(shopIn(store, late!.id)).toEqual(['late shop question', 'late shop answer']);
    // Whether there had been an earlier conversation, deleted since, is still not known there.
    expect(store.getEarlierChat(ALEX, SHOP)).toEqual({ chatId: null });
    expect(store.listChats(BLAKE, null)).toMatchObject([{ title: EARLIER_CHAT_TITLE, messageCount: 1, createdAt: at(7), lastMessageAt: at(7) }]);
    // Nor for the other user: this chat is newer than one the site made, as a replacement would be.
    expect(store.getEarlierChat(BLAKE, null)).toEqual({ chatId: null });
  });

  it('puts a late answer to a question that is in another chat into that chat', () => {
    const { path, old } = beforeChats();
    const write = oldWriter(old);
    write.personal(message(ALEX, 'user', 'before the upgrade', 1, 't1'));
    const store = opened(path);
    const other = store.createChat({ userId: ALEX, projectId: null, title: 'other' });
    store.addPersonalAgentMessage({ userId: ALEX, chatId: other.id, role: 'user', content: 'asked there', citations: [], source: 'user', turnId: 't9' });
    write.personal(message(ALEX, 'assistant', 'answered there', 2, 't9'));
    expect(personalIn(store, other.id).sort()).toEqual(['answered there', 'asked there']);
  });
});
