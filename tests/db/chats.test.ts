import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EARLIER_CHAT_TITLE } from '../../src/chats/index.ts';
import { NotFoundError } from '../../src/core/errors.ts';
import { isId } from '../../src/core/ids.ts';
import { SCHEMA_VERSION, openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { world } from './helpers.ts';
import type { World } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const personal = (w: World, userId: string, chatId: string, content: string) =>
  w.store.addPersonalAgentMessage({ userId, chatId, role: 'user', content, citations: [], source: 'user' });
const inProject = (w: World, userId: string, projectId: string, chatId: string, content: string) =>
  w.store.addAssistantMessage({ userId, projectId, chatId, role: 'user', content, citations: [], source: 'user' });

describe('chats', () => {
  it('makes a chat with the personal agent or with one project, for its owner only', () => {
    const w = world();
    const own = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'About everything' });
    const shop = w.store.createChat({ userId: w.alice.id, projectId: w.aliceProject.id, title: 'About the shop' });
    expect(isId(own.id, 'chat')).toBe(true);
    expect(own).toMatchObject({ userId: w.alice.id, projectId: null, title: 'About everything' });
    expect(own.lastMessageAt).toBe(own.createdAt);
    expect(shop.projectId).toBe(w.aliceProject.id);

    expect(w.store.getChat(w.alice.id, own.id)).toEqual(own);
    expect(w.store.getChat(w.bob.id, own.id)).toBeNull();
    expect(w.store.getChat(w.alice.id, 'chat_missing00000')).toBeNull();

    // Not for a user that does not exist, nor in a project of someone else.
    expect(() => w.store.createChat({ userId: 'usr_missing000000', projectId: null, title: 'x' })).toThrow(NotFoundError);
    expect(() => w.store.createChat({ userId: w.alice.id, projectId: w.bobProject.id, title: 'x' })).toThrow(NotFoundError);
  });

  it('keeps the chats of the personal agent, of each project and of each user apart', () => {
    const w = world();
    const own = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'personal' });
    const shop = w.store.createChat({ userId: w.alice.id, projectId: w.aliceProject.id, title: 'shop' });
    const blog = w.store.createChat({ userId: w.alice.id, projectId: w.aliceOtherProject.id, title: 'blog' });
    const bobs = w.store.createChat({ userId: w.bob.id, projectId: null, title: 'bob' });
    const ids = (userId: string, projectId: string | null) => w.store.listChats(userId, projectId).map((c) => c.id);
    expect(ids(w.alice.id, null)).toEqual([own.id]);
    expect(ids(w.alice.id, w.aliceProject.id)).toEqual([shop.id]);
    expect(ids(w.alice.id, w.aliceOtherProject.id)).toEqual([blog.id]);
    expect(ids(w.bob.id, null)).toEqual([bobs.id]);
    expect(ids(w.bob.id, w.aliceProject.id)).toEqual([]);
    expect(ids(w.alice.id, w.bobProject.id)).toEqual([]);
  });

  it('stores a message only in a chat of the same user and the same place', () => {
    const w = world();
    const own = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'personal' });
    const shop = w.store.createChat({ userId: w.alice.id, projectId: w.aliceProject.id, title: 'shop' });
    const blog = w.store.createChat({ userId: w.alice.id, projectId: w.aliceOtherProject.id, title: 'blog' });
    const bobs = w.store.createChat({ userId: w.bob.id, projectId: null, title: 'bob' });

    expect(personal(w, w.alice.id, own.id, 'hi').chatId).toBe(own.id);
    expect(inProject(w, w.alice.id, w.aliceProject.id, shop.id, 'hi').chatId).toBe(shop.id);

    // Someone else's chat, a project's chat for the personal agent and the other way round, another project's chat.
    expect(() => personal(w, w.alice.id, bobs.id, 'x')).toThrow(NotFoundError);
    expect(() => personal(w, w.alice.id, shop.id, 'x')).toThrow(NotFoundError);
    expect(() => inProject(w, w.alice.id, w.aliceProject.id, own.id, 'x')).toThrow(NotFoundError);
    expect(() => inProject(w, w.alice.id, w.aliceProject.id, blog.id, 'x')).toThrow(NotFoundError);
    expect(() => personal(w, w.alice.id, 'chat_missing00000', 'x')).toThrow(NotFoundError);
    // Nothing of a refused message is left behind.
    expect(w.store.listPersonalAgentMessages(w.alice.id)).toHaveLength(1);
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id)).toHaveLength(1);
    expect(w.store.listPersonalAgentMessages(w.bob.id)).toEqual([]);
  });

  it('lists the messages of one chat only, and the newest of them with a limit', () => {
    const w = world();
    const first = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'first' });
    const second = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'second' });
    for (const content of ['a1', 'a2', 'a3']) personal(w, w.alice.id, first.id, content);
    personal(w, w.alice.id, second.id, 'b1');
    const contents = (chatId: string, limit?: number) => w.store.listPersonalAgentMessages(w.alice.id, { chatId, ...(limit === undefined ? {} : { limit }) }).map((m) => m.content);
    expect(contents(first.id)).toEqual(['a1', 'a2', 'a3']);
    expect(contents(first.id, 2)).toEqual(['a2', 'a3']);
    expect(contents(second.id)).toEqual(['b1']);
    // Another user's id with this chat finds nothing.
    expect(w.store.listPersonalAgentMessages(w.bob.id, { chatId: first.id })).toEqual([]);

    const shop = w.store.createChat({ userId: w.alice.id, projectId: w.aliceProject.id, title: 'shop' });
    const shopAgain = w.store.createChat({ userId: w.alice.id, projectId: w.aliceProject.id, title: 'shop again' });
    inProject(w, w.alice.id, w.aliceProject.id, shop.id, 's1');
    inProject(w, w.alice.id, w.aliceProject.id, shopAgain.id, 's2');
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id, { chatId: shop.id }).map((m) => m.content)).toEqual(['s1']);
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id).map((m) => m.content)).toEqual(['s1', 's2']);
  });

  it('lists the chat with the newest message first, with how many messages each holds', () => {
    const w = world();
    const first = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'first' });
    w.clock.advance(1000);
    const second = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'second' });
    w.clock.advance(1000);
    const third = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'third' });
    const order = () => w.store.listChats(w.alice.id, null).map((c) => c.title);
    expect(order()).toEqual(['third', 'second', 'first']);

    w.clock.advance(1000);
    const said = personal(w, w.alice.id, first.id, 'hello');
    personal(w, w.alice.id, first.id, 'again');
    expect(order()).toEqual(['first', 'third', 'second']);
    const listed = w.store.listChats(w.alice.id, null);
    expect(listed[0]).toMatchObject({ id: first.id, messageCount: 2, lastMessageAt: said.createdAt });
    expect(listed[1]).toMatchObject({ id: third.id, messageCount: 0 });
    expect(w.store.getChat(w.alice.id, first.id)!.lastMessageAt).toBe(said.createdAt);

    expect(w.store.listChats(w.alice.id, null, { limit: 2 }).map((c) => c.id)).toEqual([first.id, third.id]);
    expect(second.title).toBe('second');
  });

  it('searches titles and messages as plain text, whatever the case', () => {
    const w = world();
    const cookies = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'Cookie flags' });
    const other = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'Something else' });
    const percent = w.store.createChat({ userId: w.alice.id, projectId: null, title: '100% done_now' });
    personal(w, w.alice.id, other.id, 'Is the HttpOnly flag set?');
    const bobs = w.store.createChat({ userId: w.bob.id, projectId: null, title: 'bob' });
    personal(w, w.bob.id, bobs.id, 'httponly in a chat of Bob');

    const found = (search: string) => w.store.listChats(w.alice.id, null, { search }).map((c) => c.id).sort();
    expect(found('cookie')).toEqual([cookies.id]);
    expect(found('HTTPONLY')).toEqual([other.id]);
    expect(found('  flag ')).toEqual([cookies.id, other.id].sort());
    expect(found('nothing like it')).toEqual([]);
    // The signs a pattern would give a meaning to are plain text here.
    expect(found('%')).toEqual([percent.id]);
    expect(found('_')).toEqual([percent.id]);
    expect(found('')).toHaveLength(3);

    const shop = w.store.createChat({ userId: w.alice.id, projectId: w.aliceProject.id, title: 'shop' });
    inProject(w, w.alice.id, w.aliceProject.id, shop.id, 'the HttpOnly flag again');
    expect(w.store.listChats(w.alice.id, w.aliceProject.id, { search: 'httponly' }).map((c) => c.id)).toEqual([shop.id]);
    // A search of the personal agent's chats does not reach into a project's.
    expect(found('again')).toEqual([]);

    // It names the newest message with the text, and none when only the title has it.
    const flag = personal(w, w.alice.id, other.id, 'the flag once more');
    personal(w, w.alice.id, other.id, 'something else');
    expect(w.store.listChats(w.alice.id, null, { search: 'FLAG' }).map((c) => [c.id, c.match])).toEqual([[other.id, flag.id], [cookies.id, undefined]]);
    expect(w.store.listChats(w.alice.id, null).every((c) => c.match === undefined)).toBe(true);
  });

  it('reads the messages for a search only, not each time the chats are listed', () => {
    const pragma = vi.spyOn(Database.prototype, 'pragma');
    const w = world();
    const db = pragma.mock.contexts[0] as Database.Database;
    pragma.mockRestore();
    const read: unknown[] = [];
    db.function('lower', { deterministic: true }, (text) => {
      read.push(text);
      return String(text).toLowerCase();
    });
    const own = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'One' });
    const shop = w.store.createChat({ userId: w.alice.id, projectId: w.aliceProject.id, title: 'Two' });
    personal(w, w.alice.id, own.id, 'a long story');
    inProject(w, w.alice.id, w.aliceProject.id, shop.id, 'another one');

    expect(w.store.listChats(w.alice.id, null).map((c) => c.id)).toEqual([own.id]);
    expect(w.store.listChats(w.alice.id, w.aliceProject.id).map((c) => c.id)).toEqual([shop.id]);
    expect(read).toEqual([]);
    expect(w.store.listChats(w.alice.id, null, { search: 'story' })).toHaveLength(1);
    expect(read).toContain('a long story');
  });

  it('renames and deletes only for the owner, and a deleted chat takes its messages along', () => {
    const w = world();
    const keep = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'keep' });
    const gone = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'gone' });
    const shop = w.store.createChat({ userId: w.alice.id, projectId: w.aliceProject.id, title: 'shop' });
    personal(w, w.alice.id, keep.id, 'kept');
    personal(w, w.alice.id, gone.id, 'deleted');
    inProject(w, w.alice.id, w.aliceProject.id, shop.id, 'in the shop');

    expect(w.store.renameChat(w.bob.id, keep.id, 'taken')).toBe(false);
    expect(w.store.renameChat(w.alice.id, keep.id, 'renamed')).toBe(true);
    expect(w.store.getChat(w.alice.id, keep.id)!.title).toBe('renamed');

    expect(w.store.deleteChat(w.bob.id, gone.id)).toBe(false);
    expect(w.store.deleteChat(w.alice.id, gone.id)).toBe(true);
    expect(w.store.deleteChat(w.alice.id, gone.id)).toBe(false);
    expect(w.store.getChat(w.alice.id, gone.id)).toBeNull();
    expect(w.store.listPersonalAgentMessages(w.alice.id).map((m) => m.content)).toEqual(['kept']);

    expect(w.store.deleteChat(w.alice.id, shop.id)).toBe(true);
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id)).toEqual([]);
  });
});

describe('migration to chats', () => {
  it('puts what was said before into one chat per user, and per project for the assistant, and loses nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bug-finder-chats-'));
    dirs.push(dir);
    const path = join(dir, 'store.sqlite');

    // A database as the version before chats left it.
    const raw = new Database(path);
    const before = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE chats'));
    for (const sql of MIGRATIONS.slice(0, before)) raw.exec(sql);
    raw.pragma(`user_version = ${before}`);
    const at = (minute: number) => `2026-12-21T10:${String(minute).padStart(2, '0')}:00.000Z`;
    for (const [id, login] of [['usr_old00000000a', 'alex'], ['usr_old00000000b', 'blake'], ['usr_old00000000c', 'casey']]) {
      raw.prepare(`INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at) VALUES (?, NULL, ?, ?, 1, ?)`).run(id, login, login, at(0));
    }
    const project = raw.prepare(
      `INSERT INTO projects (id, user_id, mode, repo_id, repo_full_name, installation_id, default_branch, access_state, access_checked_at, created_at)
       VALUES (?, ?, 'fixture', ?, ?, NULL, 'main', 'ok', NULL, ?)`,
    );
    project.run('prj_old00000000a', 'usr_old00000000a', 1, 'demo/shop', at(0));
    project.run('prj_old00000000b', 'usr_old00000000a', 2, 'demo/blog', at(0));
    const own = raw.prepare(`INSERT INTO personal_agent_messages (id, user_id, role, content, citations, source, created_at, turn_id) VALUES (?, ?, ?, ?, '[]', ?, ?, ?)`);
    own.run('msg_old000000001', 'usr_old00000000a', 'user', 'first question', 'user', at(1), 't1');
    own.run('msg_old000000002', 'usr_old00000000a', 'assistant', 'first answer', 'agent', at(2), 't1');
    own.run('msg_old000000003', 'usr_old00000000a', 'user', 'second question', 'user', at(9), 't2');
    own.run('msg_old000000004', 'usr_old00000000b', 'user', 'a question of Blake', 'user', at(4), 't3');
    const about = raw.prepare(
      `INSERT INTO assistant_messages (id, user_id, project_id, role, content, citations, source, created_at, turn_id) VALUES (?, 'usr_old00000000a', ?, ?, ?, '[]', ?, ?, NULL)`,
    );
    about.run('msg_old000000005', 'prj_old00000000a', 'user', 'about the shop', 'user', at(5));
    about.run('msg_old000000006', 'prj_old00000000a', 'assistant', 'the shop answer', 'model', at(6));
    about.run('msg_old000000007', 'prj_old00000000b', 'user', 'about the blog', 'user', at(7));
    raw.close();

    const store = openStore({ path });
    const check = new Database(path, { readonly: true });
    expect(check.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(check.prepare('SELECT COUNT(*) AS n FROM personal_agent_messages WHERE chat_id IS NULL').get()).toEqual({ n: 0 });
    expect(check.prepare('SELECT COUNT(*) AS n FROM assistant_messages WHERE chat_id IS NULL').get()).toEqual({ n: 0 });
    expect(check.prepare('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 4 });
    check.close();

    const alex = store.listChats('usr_old00000000a', null);
    expect(alex).toHaveLength(1);
    expect(alex[0]).toMatchObject({ title: EARLIER_CHAT_TITLE, projectId: null, messageCount: 3, createdAt: at(1), lastMessageAt: at(9) });
    expect(isId(alex[0]!.id, 'chat')).toBe(true);
    expect(store.listPersonalAgentMessages('usr_old00000000a', { chatId: alex[0]!.id }).map((m) => m.content)).toEqual(['first question', 'first answer', 'second question']);

    const blake = store.listChats('usr_old00000000b', null);
    expect(blake).toHaveLength(1);
    expect(blake[0]!.id).not.toBe(alex[0]!.id);
    expect(store.listPersonalAgentMessages('usr_old00000000b', { chatId: blake[0]!.id }).map((m) => m.content)).toEqual(['a question of Blake']);
    // Someone who never asked anything gets no chat.
    expect(store.listChats('usr_old00000000c', null)).toEqual([]);

    const shop = store.listChats('usr_old00000000a', 'prj_old00000000a');
    const blog = store.listChats('usr_old00000000a', 'prj_old00000000b');
    expect(shop).toHaveLength(1);
    expect(shop[0]).toMatchObject({ title: EARLIER_CHAT_TITLE, projectId: 'prj_old00000000a', messageCount: 2, lastMessageAt: at(6) });
    expect(blog[0]).toMatchObject({ projectId: 'prj_old00000000b', messageCount: 1 });
    expect(store.listAssistantMessages('usr_old00000000a', 'prj_old00000000a', { chatId: shop[0]!.id }).map((m) => m.content)).toEqual(['about the shop', 'the shop answer']);

    // The upgraded database goes on as a new one does: the next message joins the chat and moves it up.
    const next = store.addPersonalAgentMessage({ userId: 'usr_old00000000a', chatId: alex[0]!.id, role: 'user', content: 'after the upgrade', citations: [], source: 'user' });
    expect(store.listChats('usr_old00000000a', null)[0]).toMatchObject({ messageCount: 4, lastMessageAt: next.createdAt });
    store.close();
  });

  it('leaves a database without messages without chats', () => {
    const w = world();
    expect(w.store.listChats(w.alice.id, null)).toEqual([]);
    expect(w.store.listChats(w.alice.id, w.aliceProject.id)).toEqual([]);
  });
});
