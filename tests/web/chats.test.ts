import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAssistantService } from '../../src/assistant/index.ts';
import { CHAT_BUSY_TEXT, CHAT_LIST_LIMIT, EARLIER_CHAT_TITLE } from '../../src/chats/index.ts';
import { fixedClock } from '../../src/core/clock.ts';
import { ValidationError } from '../../src/core/errors.ts';
import type { Chat, ChatSummary } from '../../src/core/types.ts';
import { ASSISTANT_STARTERS } from '../../src/web/views/assistant.ts';
import { NO_QUESTION_TEXT, chatRail } from '../../src/web/views/chats.ts';
import type { ChatListView } from '../../src/web/views/chats.ts';
import { PERSONAL_STARTERS } from '../../src/web/views/personal-agent.ts';
import { fakeModel } from '../assistant/helpers.ts';
import { Client, NOTES, SHOP, addProject, closeWorlds, escapeHtml, makeWorld, signIn, userIdOf } from './helpers.ts';
import type { Res, World } from './helpers.ts';

afterEach(closeWorlds);

const CHAT_ADDRESS = /\/chats\/(chat_[0-9a-z]+)#newest$/;
/** Asks through a form of the site and returns the id of the chat the page opens afterwards. */
async function ask(client: Client, action: string, question: string): Promise<string> {
  const res = await client.post(action, { _csrf: await client.csrf(), question });
  expect(res.status, res.body).toBe(303);
  const id = CHAT_ADDRESS.exec(res.location ?? '')?.[1];
  if (!id) throw new Error(`unexpected redirect ${res.location}`);
  expect(res.location!.startsWith(action.replace(/(\/chats\/[^/]+)?\/ask$/, '/chats/'))).toBe(true);
  return id;
}

/** The chats a page lists, in order: address, title, and the line under the title. */
function listed(body: string): Array<{ href: string; title: string; meta: string; current: boolean }> {
  const item = /<a class="chat-list__item( chat-list__item--current)?" href="([^"]+)"( aria-current="true")?>\s*<span class="chat-list__title">([^<]*)<\/span>\s*<span class="chat-list__meta">([^<]*)<\/span>/g;
  return [...body.matchAll(item)].map((m) => ({ href: m[2]!, title: m[4]!, meta: m[5]!, current: m[1] !== undefined && m[3] !== undefined }));
}
const questionsShown = (body: string) => [...body.matchAll(/conversation__message--user"[^>]*>\s*<p[^>]*>.*?<\/p>\s*<div class="prewrap"[^>]*>([^<]*)</g)].map((m) => m[1]);

/** The two places with chats, so that every rule below is checked for both. */
interface Place {
  name: string;
  /** Signs a user in and returns the address the chats live under. */
  open(world: World, client: Client): Promise<string>;
  starters: string[];
}
const PLACES: Place[] = [
  { name: 'personal agent', open: async () => '/agent', starters: PERSONAL_STARTERS },
  { name: 'project assistant', open: async (_world, client) => `/projects/${await addProject(client, SHOP.id)}/assistant`, starters: ASSISTANT_STARTERS },
];

describe.each(PLACES)('chats of the $name', (place) => {
  it('opens on a new chat with questions to start from, and lists no chats', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const base = await place.open(world, alex);
    for (const url of [base, `${base}/chats/new`]) {
      const page = await alex.get(url);
      expect(page.status).toBe(200);
      expect(page.body).toContain('class="chat__empty"');
      expect(page.body).toContain('No chats yet.');
      expect(listed(page.body)).toEqual([]);
      expect(page.body).toContain(`<a class="button" href="${base}/chats/new">+ New chat</a>`);
      // The question box and every starter send to a chat that does not exist yet.
      expect(page.body.split(`<form method="post" action="${base}/chats/new/ask"`)).toHaveLength(2 + place.starters.length);
      for (const starter of place.starters) expect(page.body).toContain(`<input type="hidden" name="question" value="${escapeHtml(starter)}"><button type="submit" class="button">${escapeHtml(starter)}</button>`);
      expect(page.body).not.toContain('data-pending');
    }
  });

  it('starts a chat with a question, names it after the question, and opens it at the answer', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const base = await place.open(world, alex);
    const id = await ask(alex, `${base}/chats/new/ask`, place.starters[0]!);
    for (const url of [`${base}/chats/${id}`, ...(base === '/agent' ? [] : [base])]) {
      const page = await alex.get(url);
      expect(page.status).toBe(200);
      expect(page.body).toContain(`<h2 class="chat__title">${escapeHtml(place.starters[0]!)}</h2>`);
      expect(questionsShown(page.body)).toEqual([escapeHtml(place.starters[0]!)]);
      expect(page.body).toContain('From the records');
      expect(page.body.match(/id="newest"/g)).toHaveLength(1);
      expect(page.body).not.toContain('class="chat__empty"');
      // The next question goes on in this chat.
      expect(page.body).toContain(`<form method="post" action="${base}/chats/${id}/ask" class="stack-form"`);
      expect(listed(page.body)).toEqual([{ href: `${base}/chats/${id}`, title: escapeHtml(place.starters[0]!), meta: expect.stringMatching(/^\d\d-\d\d \d\d:\d\d UTC · 2 msgs$/), current: true }]);
    }
  });

  it('keeps each chat to its own questions, and lists the one asked in last first', async () => {
    // All messages can arrive within the clock's millisecond resolution.
    const world = makeWorld({ clock: fixedClock() });
    const alex = await signIn(world.app);
    const base = await place.open(world, alex);
    const first = await ask(alex, `${base}/chats/new/ask`, 'first chat, first question');
    const second = await ask(alex, `${base}/chats/new/ask`, 'second chat, first question');
    expect(second).not.toBe(first);
    expect(await ask(alex, `${base}/chats/${first}/ask`, 'first chat, second question')).toBe(first);

    const one = await alex.get(`${base}/chats/${first}`);
    expect(questionsShown(one.body)).toEqual(['first chat, first question', 'first chat, second question']);
    expect(listed(one.body).map((c) => [c.title, c.meta.replace(/^.* · /, ''), c.current])).toEqual([
      ['first chat, first question', '4 msgs', true],
      ['second chat, first question', '2 msgs', false],
    ]);
    const two = await alex.get(`${base}/chats/${second}`);
    expect(questionsShown(two.body)).toEqual(['second chat, first question']);
    expect(listed(two.body).map((c) => c.current)).toEqual([false, true]);
    // Personal agent starts fresh; the project assistant still opens the most recent chat.
    expect(questionsShown((await alex.get(base)).body)).toEqual(base === '/agent' ? [] : ['first chat, first question', 'first chat, second question']);
    // A new chat is still one click away, and empty.
    const fresh = await alex.get(`${base}/chats/new`);
    expect(questionsShown(fresh.body)).toEqual([]);
    expect(listed(fresh.body).map((c) => c.current)).toEqual([false, false]);
  });

  it('searches the titles and the messages of the chats, and keeps the open chat open', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const base = await place.open(world, alex);
    const cookies = await ask(alex, `${base}/chats/new/ask`, 'What about the cookie flags?');
    const other = await ask(alex, `${base}/chats/new/ask`, 'Which findings are open?');
    const found = await alex.get(`${base}/chats/${other}?q=${encodeURIComponent('COOKIE flags')}`);
    expect(found.status).toBe(200);
    // The match is in the title and in the answer or question it names: the chat opens at that message.
    const [match] = listed(found.body).map((c) => c.href);
    expect(match).toMatch(new RegExp(`^${base}/chats/${cookies}\\?at=(msg_[0-9a-z]+)#\\1$`));
    const opened = await alex.get(match!.replace(/#.*$/, ''));
    expect(opened.body).toContain(`id="${/#(.*)$/.exec(match!)![1]}"`);
    expect(found.body).toContain('1 chat found.');
    expect(found.body).toContain(`<a href="${base}/chats/${other}">Show all chats</a>`);
    expect(found.body).toContain('name="q" value="COOKIE flags"');
    expect(found.body).toContain('<h2 class="chat__title">Which findings are open?</h2>');
    // The search form sends back to the page that is open, and the list is unfolded on a phone.
    expect(found.body).toContain(`<form method="get" action="${base}/chats/${other}" class="chat__search" role="search">`);
    expect(found.body).toContain('<input type="checkbox" id="chat-list-toggle" class="chat__toggle" checked>');

    const none = await alex.get(`${base}?q=${encodeURIComponent('<b>nothing</b>')}`);
    expect(listed(none.body)).toEqual([]);
    expect(none.body).toContain('No chat has “&lt;b&gt;nothing&lt;/b&gt;” in its title or its messages.');
    expect(none.body).not.toContain('<b>nothing</b>');
    // Without a search the list is folded on a phone.
    expect((await alex.get(base)).body).toContain('<input type="checkbox" id="chat-list-toggle" class="chat__toggle">');
  });

  it(`lists ${CHAT_LIST_LIMIT} chats, and the older ones when asked`, async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const base = await place.open(world, alex);
    const userId = userIdOf(world, alex);
    const projectId = /^\/projects\/(prj_[0-9a-z]+)\//.exec(base)?.[1] ?? null;
    for (let i = 0; i < CHAT_LIST_LIMIT; i++) world.services.store.createChat({ userId, projectId, title: `chat number ${i}` });
    const exact = await alex.get(`${base}/chats/new`);
    expect(listed(exact.body)).toHaveLength(CHAT_LIST_LIMIT);
    expect(exact.body).not.toContain('Show older chats');

    world.services.store.createChat({ userId, projectId, title: 'one more chat' });
    const cut = await alex.get(`${base}/chats/new?q=chat`);
    expect(listed(cut.body)).toHaveLength(CHAT_LIST_LIMIT);
    expect(cut.body).toContain(`<a href="${base}/chats/new?q=chat&amp;all=1">Show older chats</a>`);
    const all = await alex.get(`${base}/chats/new?all=1`);
    expect(listed(all.body)).toHaveLength(CHAT_LIST_LIMIT + 1);
    expect(all.body).not.toContain('Show older chats');
    expect(listed(all.body).every((c) => c.meta.endsWith('· 0 msgs'))).toBe(true);
  });

  it('renames a chat, and says why when the title is not accepted', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const base = await place.open(world, alex);
    const id = await ask(alex, `${base}/chats/new/ask`, 'A first question');
    const csrf = await alex.csrf();
    const page = await alex.get(`${base}/chats/${id}`);
    expect(page.body).toContain(`<form method="post" action="${base}/chats/${id}/rename" class="form-row">`);
    expect(page.body).toContain('name="title" value="A first question" maxlength="80" required>');

    const done = await alex.post(`${base}/chats/${id}/rename`, { _csrf: csrf, title: '  <i>Cookie</i>   flags ' });
    expect(done.status).toBe(303);
    expect(done.location).toBe(`${base}/chats/${id}`);
    const after = await alex.get(`${base}/chats/${id}`);
    expect(after.body).toContain('<h2 class="chat__title">&lt;i&gt;Cookie&lt;/i&gt; flags</h2>');
    expect(listed(after.body)[0]!.title).toBe('&lt;i&gt;Cookie&lt;/i&gt; flags');
    expect(after.body).not.toContain('<i>Cookie</i>');

    for (const title of ['   ', 't'.repeat(81)]) {
      const refused = await alex.post(`${base}/chats/${id}/rename`, { _csrf: csrf, title });
      expect(refused.status).toBe(400);
      expect(refused.body).toContain('The chat was not renamed. The title must be between 1 and 80 characters.');
      expect(refused.body).toContain('<h2 class="chat__title">&lt;i&gt;Cookie&lt;/i&gt; flags</h2>');
    }
    const missing = await alex.post(`${base}/chats/${id}/rename`, { _csrf: csrf });
    expect(missing.status).toBe(400);
    expect(missing.body).toContain('The chat was not renamed. The title must be text.');
  });

  it('deletes a chat with its messages after asking, and leaves the others', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const base = await place.open(world, alex);
    const gone = await ask(alex, `${base}/chats/new/ask`, 'to be deleted');
    const kept = await ask(alex, `${base}/chats/new/ask`, 'to be kept');
    const page = await alex.get(`${base}/chats/${gone}`);
    // The question before anything is removed is on the page, behind "Delete".
    expect(page.body).toMatch(/<summary>Delete<\/summary>\s*<form method="post" action="[^"]+\/delete">[\s\S]*?<p>Delete this chat and its 2 messages\? This cannot be undone\.<\/p>\s*<button type="submit" class="button">Delete chat<\/button>/);

    const res = await alex.post(`${base}/chats/${gone}/delete`, { _csrf: await alex.csrf() });
    expect(res.status).toBe(303);
    expect(res.location).toBe(base);
    expect((await alex.get(`${base}/chats/${gone}`)).status).toBe(404);
    const after = await alex.get(base);
    expect(listed(after.body).map((c) => c.href)).toEqual([`${base}/chats/${kept}`]);
    expect(after.body).not.toContain('to be deleted');
    expect(questionsShown(after.body)).toEqual(base === '/agent' ? [] : ['to be kept']);
    expect(questionsShown((await alex.get(`${base}/chats/${kept}`)).body)).toEqual(['to be kept']);
    // Deleting it again finds nothing.
    expect((await alex.post(`${base}/chats/${gone}/delete`, { _csrf: await alex.csrf() })).status).toBe(404);
  });

  it('keeps what was typed when a question is refused, in the chat it was typed in', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const base = await place.open(world, alex);
    const id = await ask(alex, `${base}/chats/new/ask`, 'A first question');
    const typed = `${'<long> '.repeat(300)}`;
    const inChat = await alex.post(`${base}/chats/${id}/ask`, { _csrf: await alex.csrf(), question: typed });
    expect(inChat.status).toBe(400);
    expect(inChat.body).toContain('Your question was not sent. The question must be between 1 and 2000 characters.');
    expect(inChat.body).toContain(escapeHtml(typed));
    expect(inChat.body).not.toContain('<long>');
    expect(inChat.body).toContain(`<form method="post" action="${base}/chats/${id}/ask" class="stack-form"`);
    expect(questionsShown(inChat.body)).toEqual(['A first question']);

    const inNew = await alex.post(`${base}/chats/new/ask`, { _csrf: await alex.csrf(), question: '   ' });
    expect(inNew.status).toBe(400);
    expect(inNew.body).toContain('class="chat__empty"');
    // No chat was made for it.
    expect(listed(inNew.body)).toHaveLength(1);
  });

  it("answers 404 for another user's chat, a chat that does not exist and a malformed id, on every address of a chat", async () => {
    const world = makeWorld();
    const alex = await signIn(world.app, 'fixture-alex');
    const blake = await signIn(world.app, 'fixture-blake');
    const base = await place.open(world, alex);
    const blakeBase = await place.open(world, blake);
    const id = await ask(alex, `${base}/chats/new/ask`, 'A question only Alex asked');
    const madeUp = await blake.get('/findings/fnd_doesnotexist0000');
    const csrf = await blake.csrf();

    for (const chat of [id, 'chat_doesnotexist0000', 'not-an-id', 'run_wrongprefix0000']) {
      // Through Alex's addresses (a project of Alex's is itself not found for Blake) and through Blake's own.
      for (const under of [base, blakeBase]) {
        const page = await blake.get(`${under}/chats/${chat}`);
        expect(page.status, `${under} ${chat}`).toBe(404);
        expect(page.body).toBe(madeUp.body);
        for (const [action, form] of [
          ['ask', { question: 'let me in' }],
          ['rename', { title: 'Taken over' }],
          ['delete', {}],
        ] as const) {
          const res = await blake.post(`${under}/chats/${chat}/${action}`, { _csrf: csrf, ...form });
          expect(res.status, `${under} ${chat} ${action}`).toBe(404);
          expect(res.body).toBe(madeUp.body);
        }
      }
    }
    // Nothing of Alex's changed, and Blake sees none of it.
    const mine = await alex.get(`${base}/chats/${id}`);
    expect(mine.body).toContain('<h2 class="chat__title">A question only Alex asked</h2>');
    expect(questionsShown(mine.body)).toEqual(['A question only Alex asked']);
    const theirs = await blake.get(`${blakeBase}?q=Alex`);
    expect(listed(theirs.body)).toEqual([]);
    expect(theirs.body).not.toContain('only Alex asked');
  });

  it('needs a sign-in for every address, and the CSRF token for every change', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const base = await place.open(world, alex);
    const id = await ask(alex, `${base}/chats/new/ask`, 'A first question');
    const visitor = new Client(world.app);
    const changes: Array<[string, Record<string, string>]> = [
      [`${base}/chats/new/ask`, { question: 'What changed?' }],
      [`${base}/chats/${id}/ask`, { question: 'What changed?' }],
      [`${base}/chats/${id}/rename`, { title: 'Renamed' }],
      [`${base}/chats/${id}/delete`, {}],
    ];
    const signedOut: Res[] = [await visitor.get(`${base}/chats/new`), await visitor.get(`${base}/chats/${id}`)];
    for (const [url, form] of changes) signedOut.push(await visitor.post(url, form));
    for (const res of signedOut) {
      expect(res.status).toBe(303);
      expect(res.location).toBe('/');
    }
    const otherToken = await (await signIn(world.app, 'fixture-blake')).csrf();
    for (const [url, form] of changes) {
      expect((await alex.post(url, form)).status, url).toBe(403);
      expect((await alex.post(url, { ...form, _csrf: otherToken })).status, url).toBe(403);
    }
    const page = await alex.get(base);
    expect(listed(page.body).map((c) => [c.title, c.meta.replace(/^.* · /, '')])).toEqual([['A first question', '2 msgs']]);
  });
});

describe('personal agent landing', () => {
  it('marks only an unfiltered empty history as no-history and retains the list', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const first = await alex.get('/agent');
    expect(first.body).toContain('personal-agent--no-history');
    expect(first.body).toContain('id="chat-list"');
    for (const query of ['?q=missing', '?all=1']) {
      expect((await alex.get(`/agent${query}`)).body).not.toContain('personal-agent--no-history');
    }
    await ask(alex, '/agent/chats/new/ask', 'Existing chat');
    expect((await alex.get('/agent')).body).not.toContain('personal-agent--no-history');
  });

  it('opens a fresh composer with history after the first question, and reopens the conversation', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const id = await ask(alex, '/agent/chats/new/ask', 'How are my projects?');
    const landing = await alex.get('/agent');
    expect(landing.body).toContain('class="personal-agent personal-agent--new"');
    expect(landing.body).toContain('What would you like to know?');
    expect(landing.body).toContain('action="/agent/chats/new/ask"');
    expect(questionsShown(landing.body)).toEqual([]);
    expect(listed(landing.body).map((c) => [c.href, c.current])).toEqual([[`/agent/chats/${id}`, false]]);
    const reopened = await alex.get(`/agent/chats/${id}`);
    expect(reopened.body).toContain('class="personal-agent personal-agent--active"');
    expect(questionsShown(reopened.body)).toEqual(['How are my projects?']);
    expect(reopened.body).toContain(`action="/agent/chats/${id}/ask"`);
  });
});

describe('chats: what belongs to which place', () => {
  it("does not open a project's chat under another project, nor under the personal agent, nor the other way round", async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const shop = `/projects/${await addProject(alex, SHOP.id)}/assistant`;
    const notes = `/projects/${await addProject(alex, NOTES.id)}/assistant`;
    const inShop = await ask(alex, `${shop}/chats/new/ask`, 'about the shop');
    const inNotes = await ask(alex, `${notes}/chats/new/ask`, 'about the notes');
    const own = await ask(alex, '/agent/chats/new/ask', 'about everything');
    const csrf = await alex.csrf();
    for (const [base, chat] of [
      [shop, inNotes],
      [shop, own],
      [notes, inShop],
      ['/agent', inShop],
    ] as const) {
      expect((await alex.get(`${base}/chats/${chat}`)).status, `${base} ${chat}`).toBe(404);
      expect((await alex.post(`${base}/chats/${chat}/ask`, { _csrf: csrf, question: 'in the wrong place' })).status).toBe(404);
      expect((await alex.post(`${base}/chats/${chat}/delete`, { _csrf: csrf })).status).toBe(404);
    }
    // Each place lists its own chats only.
    expect(listed((await alex.get(shop)).body).map((c) => c.title)).toEqual(['about the shop']);
    expect(listed((await alex.get(notes)).body).map((c) => c.title)).toEqual(['about the notes']);
    expect(listed((await alex.get('/agent')).body).map((c) => c.title)).toEqual(['about everything']);
    expect((await alex.get(`${shop}?q=notes`)).body).not.toContain('about the notes');
  });

  it('keeps the open project chat or new-chat page after adding and deleting a note', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const base = `/projects/${projectId}/assistant`;
    const first = await ask(alex, `${base}/chats/new/ask`, 'first chat');
    await ask(alex, `${base}/chats/new/ask`, 'most recent chat');
    const csrf = await alex.csrf();
    const page = await alex.get(`${base}/chats/${first}`);
    expect(page.body).toContain(`name="chatId" value="${first}"`);
    const added = await alex.post(`/projects/${projectId}/notes`, { _csrf: csrf, chatId: first, body: 'remember this' });
    expect(added.location).toBe(`${base}/chats/${first}`);
    const note = world.services.assistant.listNotes(userIdOf(world, alex), projectId)[0]!;
    const withNote = await alex.get(added.location!);
    expect(withNote.body).toContain('remember this');
    expect(withNote.body.split(`name="chatId" value="${first}"`)).toHaveLength(3);
    const deleted = await alex.post(`/projects/${projectId}/notes/${note.id}/delete`, { _csrf: csrf, chatId: first });
    expect(deleted.location).toBe(`${base}/chats/${first}`);
    expect((await alex.get(deleted.location!)).body).not.toContain('remember this');
    const fresh = await alex.get(`${base}/chats/new`);
    expect(fresh.body).toContain('name="chatId" value="new"');
    const inNew = await alex.post(`/projects/${projectId}/notes`, { _csrf: csrf, chatId: 'new', body: 'another note' });
    expect(inNew.location).toBe(`${base}/chats/new`);
  });

  it('uses a safe note return for invalid, missing, foreign and stale chat IDs, and enforces CSRF', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app, 'fixture-alex');
    const blake = await signIn(world.app, 'fixture-blake');
    const projectId = await addProject(alex, SHOP.id);
    const otherId = await addProject(alex, NOTES.id);
    const blakeProject = await addProject(blake, SHOP.id);
    const base = `/projects/${projectId}/assistant`;
    const foreign = await ask(blake, `/projects/${blakeProject}/assistant/chats/new/ask`, 'foreign');
    const otherProject = await ask(alex, `/projects/${otherId}/assistant/chats/new/ask`, 'different project');
    const personal = await ask(alex, '/agent/chats/new/ask', 'personal');
    const stale = await ask(alex, `${base}/chats/new/ask`, 'deleted');
    const csrf = await alex.csrf();
    await alex.post(`${base}/chats/${stale}/delete`, { _csrf: csrf });
    const addUrl = `/projects/${projectId}/notes`;
    for (const chatId of ['', 'not-an-id', '//evil.example', 'chat_doesnotexist0000', foreign, otherProject, personal, stale]) {
      const added = await alex.post(addUrl, { _csrf: csrf, chatId, body: 'note' });
      expect(added.status).toBe(303);
      expect(added.location).toBe(base);
      const note = world.services.assistant.listNotes(userIdOf(world, alex), projectId)[0]!;
      const deleted = await alex.post(`${addUrl}/${note.id}/delete`, { _csrf: csrf, chatId });
      expect(deleted.status).toBe(303);
      expect(deleted.location).toBe(base);
    }
    expect((await alex.post(addUrl, { _csrf: csrf, body: 'legacy' })).location).toBe(base);
    const note = world.services.assistant.listNotes(userIdOf(world, alex), projectId)[0]!;
    for (const token of ['', await blake.csrf()]) {
      expect((await alex.post(addUrl, { _csrf: token, chatId: 'new', body: 'bad' })).status).toBe(403);
      expect((await alex.post(`${addUrl}/${note.id}/delete`, { _csrf: token, chatId: 'new' })).status).toBe(403);
    }
    expect(world.services.assistant.listNotes(userIdOf(world, alex), projectId).map((n) => n.id)).toEqual([note.id]);
  });

  it('gives duplicate and hostile note text distinct escaped delete names', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const body = 'same "<script>" & note';
    const userId = userIdOf(world, alex);
    const first = world.services.store.addProjectNote({ userId, projectId, body, author: 'user' });
    const second = world.services.store.addProjectNote({ userId, projectId, body, author: 'user' });
    const page = await alex.get(`/projects/${projectId}/assistant`);
    expect(page.body).toContain(`aria-label="Delete note: same &quot;&lt;script&gt;&quot; &amp; note (${first.id})"`);
    expect(page.body).toContain(`aria-label="Delete note: same &quot;&lt;script&gt;&quot; &amp; note (${second.id})"`);
    expect(page.body).not.toContain('<script>');
  });

  it('identifies a persisted question with no recorded answer after an unexpected error', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const base = `/projects/${projectId}/assistant`;
    const chat = await ask(alex, `${base}/chats/new/ask`, 'earlier question');
    const add = world.services.store.addAssistantMessage.bind(world.services.store);
    const fault = vi.spyOn(world.services.store, 'addAssistantMessage').mockImplementation((input) => {
      if (input.role === 'assistant') throw new Error('simulated storage failure');
      return add(input);
    });
    const response = await alex.post(`${base}/chats/${chat}/ask`, { _csrf: await alex.csrf(), question: 'saved before error' });
    expect(response.status).toBe(500);
    fault.mockRestore();
    const page = await alex.get(`${base}/chats/${chat}`);
    expect(questionsShown(page.body)).toEqual(['earlier question', 'saved before error']);
    expect(page.body).toContain('No answer is recorded for this question on this page. It may still be processing.');
    expect(page.body).not.toContain('Your question was not sent');
    expect(page.body).not.toContain('Retry');
  });

  it('does not call an in-flight turn failed, and matches late answers by turn', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const base = `/projects/${projectId}/assistant`;
    const chat = await ask(alex, `${base}/chats/new/ask`, 'first question');
    let release!: (value: string) => void;
    let started!: () => void;
    const gate = new Promise<string>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    let calls = 0;
    const model = fakeModel({ reply: () => { if (++calls === 1) { started(); return gate; } return 'fast answer'; } });
    world.services.assistant = createAssistantService({ store: world.services.store, reviews: world.services.reviews, model, mode: 'live' });
    const csrf = await alex.csrf();
    const pending = alex.post(`${base}/chats/${chat}/ask`, { _csrf: csrf, question: 'slow question' });
    try {
      await entered;
      const fast = await alex.post(`${base}/chats/${chat}/ask`, { _csrf: csrf, question: 'fast question' });
      expect(fast.status).toBe(303);
      const during = (await alex.get(`${base}/chats/${chat}`)).body;
      const marker = 'No answer is recorded for this question on this page. It may still be processing.';
      expect(during.split(marker)).toHaveLength(2);
      expect(during.indexOf('slow question')).toBeLessThan(during.indexOf(marker));
      expect(during.indexOf(marker)).toBeLessThan(during.indexOf('fast question'));
      expect(during).not.toContain('failed');
      release('slow answer');
      expect((await pending).status).toBe(303);
      const after = (await alex.get(`${base}/chats/${chat}`)).body;
      expect(after).toContain('slow answer');
      expect(after).toContain('fast answer');
      expect(after).not.toContain(marker);
    } finally {
      release('slow answer');
      await pending;
    }
  });

  it('does not infer missing answers for legacy messages with no turn identity', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const userId = userIdOf(world, alex);
    const { store } = world.services;
    const chat = store.createChat({ userId, projectId, title: 'legacy' });
    for (const [role, content] of [['user', 'old question one'], ['user', 'old question two'], ['assistant', 'ambiguous answer']] as const) {
      store.addAssistantMessage({ userId, projectId, chatId: chat.id, role, content, citations: [], source: role === 'user' ? 'user' : 'records' });
    }
    const page = await alex.get(`/projects/${projectId}/assistant/chats/${chat.id}`);
    expect(page.body).toContain('old question one');
    expect(page.body).toContain('ambiguous answer');
    expect(page.body).not.toContain('No answer is recorded for this question');
  });

  it("keeps a project's own cards on its assistant page, under the chat", async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const base = `/projects/${await addProject(alex, SHOP.id)}/assistant`;
    await ask(alex, `${base}/chats/new/ask`, 'A first question');
    const { body } = await alex.get(base);
    const at = (text: string) => {
      expect(body).toContain(text);
      return body.indexOf(text);
    };
    expect(at('<div class="chat">')).toBeLessThan(at('<h2>What changed since the last run</h2>'));
    expect(at('<h2>What changed since the last run</h2>')).toBeLessThan(at('<h2>Notes</h2>'));
    // A note added from the page comes back to the chat that is open.
    const noted = await alex.post(base.replace('/assistant', '/notes'), { _csrf: await alex.csrf(), body: 'remember this' });
    expect(noted.status).toBe(303);
    expect((await alex.get(noted.location!)).body).toContain('remember this');
  });
});

describe('chats that were there before chats existed', () => {
  it('shows the earlier conversation as one chat, which can be asked in, renamed and deleted like any other', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const { store } = world.services;
    // As the upgrade leaves it (tests/db/chats.test.ts): one chat with the old messages.
    const chat = store.createChat({ userId, projectId: null, title: EARLIER_CHAT_TITLE });
    store.addPersonalAgentMessage({ userId, chatId: chat.id, role: 'user', content: 'asked long ago', citations: [], source: 'user', turnId: 't1' });
    store.addPersonalAgentMessage({ userId, chatId: chat.id, role: 'assistant', content: 'answered long ago', citations: [], source: 'records', turnId: 't1' });
    const page = await alex.get(`/agent/chats/${chat.id}`);
    expect(page.body).toContain(`<h2 class="chat__title">${EARLIER_CHAT_TITLE}</h2>`);
    expect(questionsShown(page.body)).toEqual(['asked long ago']);
    expect(await ask(alex, `/agent/chats/${chat.id}/ask`, 'asked today')).toBe(chat.id);
    expect(questionsShown((await alex.get(`/agent/chats/${chat.id}`)).body)).toEqual(['asked long ago', 'asked today']);
  });
});

describe.each(PLACES)('a long chat of the $name', (place) => {
  const contents = (body: string) => [...body.matchAll(/<div class="prewrap" id="msg_[0-9a-z]+">([^<]*)</g)].map((m) => m[1]);
  const more = (body: string, text: string) => new RegExp(`<li class="conversation__more"><a href="([^"]+)">${text}</a></li>`).exec(body)?.[1];

  it('has every message within reach, and an answer that came late with its question', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const base = await place.open(world, alex);
    const { store } = world.services;
    const userId = userIdOf(world, alex);
    const projectId = /^\/projects\/(prj_[0-9a-z]+)\//.exec(base)?.[1] ?? null;
    const chat = store.createChat({ userId, projectId, title: 'Long' });
    const add = (role: 'user' | 'assistant', content: string, turnId: string) => {
      const message = { userId, chatId: chat.id, role, content, citations: [], source: role === 'user' ? ('user' as const) : ('records' as const), turnId };
      if (projectId === null) store.addPersonalAgentMessage(message);
      else store.addAssistantMessage({ ...message, projectId });
    };
    add('user', 'slow question', 'slow');
    for (let i = 1; i <= 120; i++) {
      add('user', `question ${i}`, `t${i}`);
      add('assistant', `answer ${i}`, `t${i}`);
    }
    add('assistant', 'the late reply', 'slow');
    add('assistant', 'a reply to a question that was deleted', 'gone');
    const address = `${base}/chats/${chat.id}`;

    // The newest page says that there is more; the one before it, and the first, are links away.
    const newest = (await alex.get(address)).body;
    expect(contents(newest).at(-1)).toBe('a reply to a question that was deleted');
    expect(newest.split(NO_QUESTION_TEXT)).toHaveLength(2);
    expect(newest).toContain('Delete this chat and its 243 messages?');
    expect(more(newest, 'Show later messages')).toBeUndefined();
    const seen = new Set(contents(newest));
    let body = newest;
    for (let link = more(body, 'Show earlier messages'); link; link = more(body, 'Show earlier messages')) {
      body = (await alex.get(link)).body;
      expect(body).not.toContain('id="newest"');
      for (const text of contents(body)) seen.add(text);
    }
    expect(seen.size).toBe(243);
    expect(contents(body).slice(0, 3)).toEqual(['slow question', 'the late reply', 'question 1']);
    // And back again to the newest.
    for (let link = more(body, 'Show later messages'); link; link = more(body, 'Show later messages')) body = (await alex.get(link)).body;
    expect(contents(body)).toEqual(contents(newest));
    expect(body).toContain('id="newest"');

    // A search opens the chat at the message that has the text.
    const [found] = listed((await alex.get(`${base}?q=late+reply`)).body);
    const opened = (await alex.get(found!.href.replace(/#.*$/, ''))).body;
    expect(contents(opened).slice(0, 2)).toEqual(['slow question', 'the late reply']);
    expect(opened).toContain(`<div class="prewrap" id="${/#(.*)$/.exec(found!.href)![1]}">the late reply</div>`);

    // An address that names no message of this chat shows the newest page.
    for (const at of ['msg_0000000000000000', '%3Cb%3E', '']) expect(contents((await alex.get(`${address}?at=${at}`)).body)).toEqual(contents(newest));
  });
});

describe('the list of chats', () => {
  const at = '2026-12-21T18:01:22.000Z';
  const chat = (id: string, title: string, messageCount: number): ChatSummary => ({ id, userId: 'usr_view0000', projectId: null, title, createdAt: at, lastMessageAt: at, messageCount });
  const view = (overrides: Partial<ChatListView> = {}): ChatListView => ({
    base: '/agent',
    chats: [chat('chat_aaaa0000', 'First', 1), chat('chat_bbbb0000', 'Second', 14)],
    current: null,
    search: '',
    more: false,
    all: false,
    answering: new Set(),
    ...overrides,
  });

  it('shows when the last message was, and how many there are', () => {
    const body = chatRail(view()).value;
    expect(listed(body).map((c) => c.meta)).toEqual(['12-21 18:01 UTC · 1 msg', '12-21 18:01 UTC · 14 msgs']);
    expect(body).not.toContain('data-pending');
  });

  it('says "answering" for a chat with a question that waits, and has the page script keep the list fresh', () => {
    const body = chatRail(view({ answering: new Set(['chat_bbbb0000']) })).value;
    expect(listed(body).map((c) => c.meta)).toEqual(['12-21 18:01 UTC · 1 msg', '12-21 18:01 UTC · answering']);
    expect(body).toContain('<ul class="chat-list" id="chat-list" data-pending="true">');
  });

  it('marks the open chat, also when a search leaves it out of the list', () => {
    const open: Chat = chat('chat_bbbb0000', 'Second', 14);
    expect(listed(chatRail(view({ current: open })).value).map((c) => c.current)).toEqual([false, true]);
    const searched = chatRail(view({ current: open, chats: [chat('chat_aaaa0000', 'First', 1)], search: 'first' })).value;
    expect(listed(searched).map((c) => c.current)).toEqual([false]);
    // The search and "show all" stay on the page of the open chat.
    expect(searched).toContain('action="/agent/chats/chat_bbbb0000"');
    expect(searched).toContain('<a href="/agent/chats/chat_bbbb0000">Show all chats</a>');
  });

  it('escapes titles and the searched text', () => {
    const body = chatRail(view({ chats: [chat('chat_aaaa0000', '<script>alert(1)</script>', 1)], search: '"><img src=x>' })).value;
    expect(body).not.toContain('<script>alert(1)</script>');
    expect(body).not.toContain('<img src=x>');
    expect(body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(body).toContain('value="&quot;&gt;&lt;img src=x&gt;"');
  });

  it('says so when even the full list is cut', () => {
    expect(chatRail(view({ more: true })).value).toContain('<a href="/agent/chats/new?all=1">Show older chats</a>');
    const full = chatRail(view({ more: true, all: true })).value;
    expect(full).not.toContain('Show older chats');
    expect(full).toContain('Only the chats with the newest messages are listed.');
  });
});

describe('a chat that cannot be deleted yet', () => {
  it('says why on the page of the chat, and deletes nothing', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const id = await ask(alex, '/agent/chats/new/ask', 'A first question');
    // A question that waits in this chat: the stand-in refuses as the service does then (tests/personal-agent/chats.test.ts).
    world.services.personalAgent.deleteChat = () => {
      throw new ValidationError(CHAT_BUSY_TEXT);
    };
    const res = await alex.post(`/agent/chats/${id}/delete`, { _csrf: await alex.csrf() });
    expect(res.status).toBe(400);
    expect(res.body).toContain(`The chat was not deleted. ${CHAT_BUSY_TEXT}`);
    expect(res.body).toContain('<h2 class="chat__title">A first question</h2>');
    expect(listed(res.body)).toHaveLength(1);
  });
});
