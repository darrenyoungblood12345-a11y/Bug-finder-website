import { describe, expect, it } from 'vitest';
import { LATEST_CHAT, MAX_CHAT_SEARCH, MAX_CHAT_TITLE, NEW_CHAT, chatForQuestion, createAskingCount, latestChat, ownedChat, requireTitle, searchText, titleFromQuestion } from '../../src/chats/index.ts';
import { NotFoundError, ValidationError } from '../../src/core/errors.ts';
import { world } from '../db/helpers.ts';

describe('the title of a chat', () => {
  it('is the first question on one line', () => {
    expect(titleFromQuestion('What changed?')).toBe('What changed?');
    expect(titleFromQuestion('  What\n\nchanged\t since   yesterday? ')).toBe('What changed since yesterday?');
    expect(titleFromQuestion('x'.repeat(60))).toBe('x'.repeat(60));
  });

  it('is cut at a word, with a sign that there was more', () => {
    const title = titleFromQuestion('Which of the findings in the shop are still open, and which of them came back after a fix?');
    expect(title).toBe('Which of the findings in the shop are still open, and which…');
    expect(title.length).toBeLessThanOrEqual(61);
    // One long word is cut where the room ends.
    expect(titleFromQuestion('y'.repeat(200))).toBe(`${'y'.repeat(60)}…`);
    // A cut never ends on a comma or a space before the sign.
    expect(titleFromQuestion(`${'word '.repeat(11)}tail, and more to say after that`)).toBe(`${'word '.repeat(11).trim()} tail…`);
  });

  it('typed by a person is one line of 1 to 80 characters', () => {
    expect(requireTitle('  Cookie   flags\n')).toBe('Cookie flags');
    expect(requireTitle('t'.repeat(MAX_CHAT_TITLE))).toHaveLength(MAX_CHAT_TITLE);
    for (const bad of ['', '   ', 't'.repeat(MAX_CHAT_TITLE + 1), undefined, 7, ['a']]) expect(() => requireTitle(bad)).toThrow(ValidationError);
  });
});

describe('the text a list of chats is searched for', () => {
  it('is trimmed text, cut to a length, and nothing at all for anything else', () => {
    expect(searchText('  cookie  flags ')).toBe('cookie flags');
    expect(searchText('s'.repeat(500))).toHaveLength(MAX_CHAT_SEARCH);
    for (const none of ['', '   ', undefined, null, 3, ['a', 'b']]) expect(searchText(none)).toBeUndefined();
  });
});

describe('the chat a question goes into', () => {
  it('is a new one when asked for, named after the question', () => {
    const w = world();
    const first = chatForQuestion(w.store, w.alice.id, null, NEW_CHAT, 'What changed?');
    const second = chatForQuestion(w.store, w.alice.id, null, NEW_CHAT, 'And now?');
    expect(first.title).toBe('What changed?');
    expect(second.id).not.toBe(first.id);
    expect(w.store.listChats(w.alice.id, null)).toHaveLength(2);
  });

  it('is the one with the newest message when none is named, and a first one when there is none', () => {
    const w = world();
    expect(latestChat(w.store, w.alice.id, null)).toBeNull();
    const made = chatForQuestion(w.store, w.alice.id, null, undefined, 'First ever');
    expect(made.title).toBe('First ever');
    expect(chatForQuestion(w.store, w.alice.id, null, LATEST_CHAT, 'Next').id).toBe(made.id);
    expect(chatForQuestion(w.store, w.alice.id, null, undefined, 'Next').id).toBe(made.id);

    w.clock.advance(1000);
    const newer = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'newer' });
    expect(chatForQuestion(w.store, w.alice.id, null, LATEST_CHAT, 'Next').id).toBe(newer.id);
    w.clock.advance(1000);
    w.store.addPersonalAgentMessage({ userId: w.alice.id, chatId: made.id, role: 'user', content: 'again', citations: [], source: 'user' });
    expect(chatForQuestion(w.store, w.alice.id, null, LATEST_CHAT, 'Next').id).toBe(made.id);
    // The newest chat of a project is found among that project's chats only.
    expect(chatForQuestion(w.store, w.alice.id, w.aliceProject.id, LATEST_CHAT, 'About the shop').projectId).toBe(w.aliceProject.id);
  });

  it('is the named one only when it is this user\'s chat in this place', () => {
    const w = world();
    const own = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'personal' });
    const shop = w.store.createChat({ userId: w.alice.id, projectId: w.aliceProject.id, title: 'shop' });
    expect(chatForQuestion(w.store, w.alice.id, null, own.id, 'q').id).toBe(own.id);
    expect(chatForQuestion(w.store, w.alice.id, w.aliceProject.id, shop.id, 'q').id).toBe(shop.id);
    expect(ownedChat(w.store, w.alice.id, null, shop.id)).toBeNull();
    for (const [userId, projectId, chatId] of [
      [w.bob.id, null, own.id],
      [w.alice.id, null, shop.id],
      [w.alice.id, w.aliceProject.id, own.id],
      [w.alice.id, w.aliceOtherProject.id, shop.id],
      [w.alice.id, null, 'chat_missing00000'],
    ] as const) {
      expect(() => chatForQuestion(w.store, userId, projectId, chatId, 'q')).toThrow(NotFoundError);
    }
    // A refused choice makes no chat.
    expect(w.store.listChats(w.bob.id, null)).toEqual([]);
    expect(w.store.listChats(w.alice.id, null)).toHaveLength(1);
  });
});

describe('the count of questions being answered in a chat', () => {
  it('holds a chat for as long as any question in it is open', () => {
    const asking = createAskingCount();
    expect(asking.has('chat_a')).toBe(false);
    asking.begin('chat_a');
    asking.begin('chat_a');
    asking.begin('chat_b');
    asking.end('chat_a');
    expect(asking.has('chat_a')).toBe(true);
    asking.end('chat_a');
    expect(asking.has('chat_a')).toBe(false);
    expect(asking.has('chat_b')).toBe(true);
    // Ending more often than beginning never leaves a negative count behind.
    asking.end('chat_a');
    asking.begin('chat_a');
    expect(asking.has('chat_a')).toBe(true);
  });
});
