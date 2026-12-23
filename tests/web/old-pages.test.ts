import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { EARLIER_CHAT_TITLE } from '../../src/chats/index.ts';
import type { AppConfig } from '../../src/config.ts';
import { BEFORE_CHATS, FIRST_WITH_CHATS, addOldChat, addOldProject, addOldUser, migrateTo, oldDatabase, oldWriter } from '../db/old-database.ts';
import { SHOP, closeWorlds, escapeHtml, fixtureConfig, makeWorld, signIn } from './helpers.ts';
import type { Client, World } from './helpers.ts';

/**
 * A page from before chats existed knew one conversation and sends its question without naming a
 * chat. Such a page can still be open in a browser when the site has been upgraded.
 */

afterEach(closeWorlds);

const ALEX = 'usr_old00000000a';
const SHOP_PROJECT = 'prj_old00000000a';
const at = (minute: number) => `2026-12-21T10:${String(minute).padStart(2, '0')}:00.000Z`;

interface Place {
  name: string;
  base: string;
  projectId: string | null;
}
const PLACES: Place[] = [
  { name: 'personal agent', base: '/agent', projectId: null },
  { name: 'project assistant', base: `/projects/${SHOP_PROJECT}/assistant`, projectId: SHOP_PROJECT },
];

/** The site started on a database of the version before chats, or (`with chats`) of the first version that had them. */
function upgraded(options: { conversation: boolean; upgradedBefore?: (db: Database.Database) => void }): World {
  return makeWorld({}, (dir): AppConfig => {
    const config = fixtureConfig(dir);
    const db = oldDatabase(path.join(dir, path.basename(config.databasePath)), BEFORE_CHATS);
    addOldUser(db, ALEX, 'fixture-alex', at(0));
    addOldProject(db, SHOP_PROJECT, ALEX, SHOP.id, SHOP.fullName, at(0));
    if (options.conversation) {
      const write = oldWriter(db);
      const question = { id: 'msg_old000000001', userId: ALEX, role: 'user', content: 'asked long ago', source: 'user', createdAt: at(1), turnId: 't1' } as const;
      const answer = { id: 'msg_old000000002', userId: ALEX, role: 'assistant', content: 'answered long ago', source: 'records', createdAt: at(2), turnId: 't1' } as const;
      write.personal(question);
      write.personal(answer);
      write.inProject(SHOP_PROJECT, question);
      write.inProject(SHOP_PROJECT, answer);
    }
    if (options.upgradedBefore) {
      migrateTo(db, FIRST_WITH_CHATS);
      options.upgradedBefore(db);
    }
    db.close();
    return config;
  });
}

const ask = async (client: Client, action: string, question: string) => client.post(action, { _csrf: await client.csrf(), question });
const chatOf = (location: string | undefined) => /\/chats\/(chat_[0-9a-z]+)#newest$/.exec(location ?? '')?.[1];
const said = (world: World, place: Place, chatId: string) =>
  (place.projectId === null
    ? world.services.store.listPersonalAgentMessages(ALEX, { chatId })
    : world.services.store.listAssistantMessages(ALEX, place.projectId, { chatId })
  )
    .filter((m) => m.role === 'user')
    .map((m) => m.content);
const chats = (world: World, place: Place) => world.services.store.listChats(ALEX, place.projectId);

describe.each(PLACES)('a page of the $name from before chats existed', (place) => {
  it.each([
    ['straight to this version', undefined],
    ['by way of the first version with chats', () => undefined],
  ])('goes on in the earlier conversation, not in a newer chat, after an upgrade %s', async (_how, upgradedBefore) => {
    const world = upgraded({ conversation: true, ...(upgradedBefore ? { upgradedBefore } : {}) });
    const alex = await signIn(world.app);
    const [earlier] = chats(world, place);
    expect(earlier!.title).toBe(EARLIER_CHAT_TITLE);
    // In another tab: a new chat with a newer message, given the name of the earlier one, which gets another.
    const newer = chatOf((await ask(alex, `${place.base}/chats/new/ask`, 'something else entirely')).location)!;
    const csrf = await alex.csrf();
    await alex.post(`${place.base}/chats/${newer}/rename`, { _csrf: csrf, title: EARLIER_CHAT_TITLE });
    await alex.post(`${place.base}/chats/${earlier!.id}/rename`, { _csrf: csrf, title: 'Renamed since' });
    expect(chats(world, place)[0]!.id).toBe(newer);

    const res = await ask(alex, `${place.base}/ask`, 'and what about that?');
    expect(res.status).toBe(303);
    expect(chatOf(res.location)).toBe(earlier!.id);
    expect(said(world, place, earlier!.id)).toEqual(['asked long ago', 'and what about that?']);
    expect(said(world, place, newer)).toEqual(['something else entirely']);
  });

  it('starts a chat when nothing had been said before, whatever was asked since', async () => {
    const world = upgraded({ conversation: false });
    const alex = await signIn(world.app);
    const first = chatOf((await ask(alex, `${place.base}/ask`, 'a first question')).location)!;
    const other = chatOf((await ask(alex, `${place.base}/chats/new/ask`, 'something else entirely')).location)!;
    const second = chatOf((await ask(alex, `${place.base}/ask`, 'from the old empty page')).location)!;
    expect(new Set([first, other, second]).size).toBe(3);
    expect(said(world, place, second)).toEqual(['from the old empty page']);
  });

  it('starts a chat for someone without any chat, also when the upgrade to chats was an earlier one', async () => {
    const world = upgraded({ conversation: false, upgradedBefore: () => undefined });
    const alex = await signIn(world.app);
    const made = chatOf((await ask(alex, `${place.base}/ask`, 'a first question')).location)!;
    expect(said(world, place, made)).toEqual(['a first question']);
  });

  it('stores nothing and asks which chat is meant when the earlier conversation was deleted', async () => {
    const world = upgraded({ conversation: true });
    const alex = await signIn(world.app);
    const [earlier] = chats(world, place);
    const newer = chatOf((await ask(alex, `${place.base}/chats/new/ask`, 'something <else> entirely')).location)!;
    await alex.post(`${place.base}/chats/${earlier!.id}/delete`, { _csrf: await alex.csrf() });

    const typed = '\nand what about </textarea><script>alert(1)</script>?';
    const page = await ask(alex, `${place.base}/ask`, typed);
    expect(page.status).toBe(409);
    expect(chats(world, place).map((c) => [c.id, c.messageCount])).toEqual([[newer, 2]]);
    // What was typed is there to send again, exactly as typed and harmless.
    expect(page.body).toContain(`<textarea name="question" rows="3" maxlength="2000" required>\n${escapeHtml(typed)}</textarea>`);
    expect(page.body).not.toContain('<script>alert(1)');
    expect(page.body).toContain('Your question was not sent.');
    // One form with a button per chat, and one for a new chat.
    expect(page.body).toContain(`<form method="post" action="${place.base}/chats/new/ask" class="stack-form"`);
    expect(page.body).toContain(`formaction="${place.base}/chats/${newer}/ask"`);
    expect(page.body).toContain('something &lt;else&gt; entirely');
    // No button on the page sends another question in its place.
    expect(page.body).not.toContain('<input type="hidden" name="question"');

    const sent = await ask(alex, `${place.base}/chats/${newer}/ask`, typed);
    expect(chatOf(sent.location)).toBe(newer);
    expect(said(world, place, newer)).toEqual(['something <else> entirely', typed.trim()]);
  });

  it('asks as well when messages of a site from before chats came after the deletion', async () => {
    const world = upgraded({ conversation: true });
    const alex = await signIn(world.app);
    const [earlier] = chats(world, place);
    await alex.post(`${place.base}/chats/${earlier!.id}/delete`, { _csrf: await alex.csrf() });
    // That site is still stopping, and stores what it was asked last.
    const db = new Database(fixtureConfig(world.dir).databasePath);
    const late = { id: 'msg_old000000009', userId: ALEX, role: 'user', content: 'a late question about something else', source: 'user', createdAt: new Date().toISOString(), turnId: 't9' } as const;
    if (place.projectId === null) oldWriter(db).personal(late);
    else oldWriter(db).inProject(place.projectId, late);
    db.close();
    const [kept] = chats(world, place);
    expect(said(world, place, kept!.id)).toEqual(['a late question about something else']);

    const page = await ask(alex, `${place.base}/ask`, 'and what about that?');
    expect(page.status).toBe(409);
    expect(page.body).toContain('Your question was not sent.');
    expect(page.body).toContain(`formaction="${place.base}/chats/${kept!.id}/ask"`);
    expect(chats(world, place).map((c) => [c.id, c.messageCount])).toEqual([[kept!.id, 1]]);
  });

  it('asks as well when chats exist and it is not known whether an earlier one was deleted', async () => {
    const mine = 'chat_0123456789abcdef';
    const world = upgraded({
      conversation: false,
      upgradedBefore: (db) => addOldChat(db, { id: mine, userId: ALEX, projectId: place.projectId, title: EARLIER_CHAT_TITLE, at: at(9) }),
    });
    const alex = await signIn(world.app);
    const page = await ask(alex, `${place.base}/ask`, 'and what about that?');
    expect(page.status).toBe(409);
    expect(page.body).toContain(`formaction="${place.base}/chats/${mine}/ask"`);
    expect(chats(world, place).map((c) => [c.id, c.messageCount])).toEqual([[mine, 0]]);
  });

  it('keeps a question that is not acceptable on the page of the earlier conversation', async () => {
    const world = upgraded({ conversation: true });
    const alex = await signIn(world.app);
    await ask(alex, `${place.base}/chats/new/ask`, 'something else entirely');
    const page = await ask(alex, `${place.base}/ask`, `${'long '.repeat(500)}question`);
    expect(page.status).toBe(400);
    expect(page.body).toContain(`<h2 class="chat__title">${EARLIER_CHAT_TITLE}</h2>`);
    expect(page.body).toContain('long question</textarea>');
  });
});

describe('the choice of a chat for a question from an old page', () => {
  it("offers only the user's own chats of that place, all of them, the older ones folded away", async () => {
    const world = upgraded({
      conversation: false,
      upgradedBefore: (db) => {
        addOldUser(db, 'usr_old00000000b', 'fixture-blake', at(0));
        addOldChat(db, { id: 'chat_blake00000000000', userId: 'usr_old00000000b', projectId: null, title: 'of Blake', at: at(9) });
        addOldChat(db, { id: 'chat_shop000000000000', userId: ALEX, projectId: SHOP_PROJECT, title: 'about the shop', at: at(9) });
        for (let n = 10; n < 50; n++) addOldChat(db, { id: `chat_alex0000000000${n}`, userId: ALEX, projectId: null, title: `Chat ${n}`, at: at(n) });
      },
    });
    const alex = await signIn(world.app);
    const page = await ask(alex, '/agent/ask', 'which one?');
    const offered = [...page.body.matchAll(/formaction="\/agent\/chats\/([^"/]+)\/ask"/g)].map((m) => m[1]);
    expect(offered).toEqual(Array.from({ length: 40 }, (_, i) => `chat_alex0000000000${49 - i}`));
    expect(page.body.indexOf('chat_alex000000000019/ask')).toBeGreaterThan(page.body.indexOf('<summary>Older chats</summary>'));
    expect(page.body.indexOf('chat_alex000000000020/ask')).toBeLessThan(page.body.indexOf('<summary>Older chats</summary>'));
  });
});
