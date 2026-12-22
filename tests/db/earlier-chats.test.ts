import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { EARLIER_CHAT_TITLE } from '../../src/chats/index.ts';
import type { Store } from '../../src/core/ports.ts';
import { openStore } from '../../src/db/index.ts';
import { world } from './helpers.ts';
import { BEFORE_CHATS, FIRST_WITH_CHATS, addOldChat, addOldProject, addOldUser, migrateTo, oldDatabase, oldWriter } from './old-database.ts';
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
