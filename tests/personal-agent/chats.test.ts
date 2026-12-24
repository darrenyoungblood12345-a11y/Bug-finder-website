import { describe, expect, it, vi } from 'vitest';
import { CHAT_BUSY_TEXT, NEW_CHAT } from '../../src/chats/index.ts';
import { NotFoundError, ValidationError } from '../../src/core/errors.ts';
import type { ModelChatRequest } from '../../src/core/ports.ts';
import { answering, liveWorld, service } from './helpers.ts';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
/** The earlier conversation sent with a request: everything before its last message. */
const earlier = (request: ModelChatRequest | undefined) => request!.messages.slice(0, -1).map((m) => m.content);

describe('chats with the personal agent', () => {
  it('starts a chat with the first question and goes on in it when no chat is named', async () => {
    const w = liveWorld();
    const { personal } = answering(w, () => 'An answer.');
    expect(personal.chats(w.alice.id)).toEqual([]);
    expect(personal.history(w.alice.id)).toEqual([]);

    const [first] = await personal.ask(w.alice, 'What changed since my last run?');
    const [second] = await personal.ask(w.alice, 'And before that?');
    const chats = personal.chats(w.alice.id);
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ title: 'What changed since my last run?', projectId: null, messageCount: 4 });
    expect(first!.chatId).toBe(chats[0]!.id);
    expect(second!.chatId).toBe(chats[0]!.id);
    expect(personal.history(w.alice.id).map((m) => m.content)).toEqual(['What changed since my last run?', 'An answer.', 'And before that?', 'An answer.']);
  });

  it('sends along only the earlier exchanges of the same chat', async () => {
    const w = liveWorld();
    const { agent, personal } = answering(w, (request) => `Answer to: ${/Question: (.*)$/.exec(request.messages.at(-1)!.content)![1]}`);
    const [a1] = await personal.ask(w.alice, 'alpha-one', NEW_CHAT);
    const [b1] = await personal.ask(w.alice, 'beta-one', NEW_CHAT);
    const alpha = a1!.chatId!;
    const beta = b1!.chatId!;
    expect(alpha).not.toBe(beta);
    // A new chat starts clean.
    expect(earlier(agent.requests[1])).toEqual([]);

    await personal.ask(w.alice, 'alpha-two', alpha);
    expect(earlier(agent.requests[2])).toEqual(['alpha-one', 'Answer to: alpha-one']);
    await personal.ask(w.alice, 'beta-two', beta);
    expect(earlier(agent.requests[3])).toEqual(['beta-one', 'Answer to: beta-one']);
    for (const request of agent.requests.slice(2)) expect(JSON.stringify(request.messages)).not.toContain(request === agent.requests[2] ? 'beta-' : 'alpha-');

    expect(personal.history(w.alice.id, alpha).map((m) => m.content)).toEqual(['alpha-one', 'Answer to: alpha-one', 'alpha-two', 'Answer to: alpha-two']);
    expect(personal.history(w.alice.id, beta).map((m) => m.content)).toEqual(['beta-one', 'Answer to: beta-one', 'beta-two', 'Answer to: beta-two']);
    // Without a chat, the one with the newest message.
    expect(personal.history(w.alice.id).map((m) => m.content)).toEqual(personal.history(w.alice.id, beta).map((m) => m.content));
    expect(personal.chats(w.alice.id).map((c) => [c.title, c.messageCount])).toEqual([
      ['beta-one', 4],
      ['alpha-one', 4],
    ]);
  });

  it('regression: reads the texts only of what is shown or sent, however long the chat is', async () => {
    const w = liveWorld();
    // Without a project of the other mode, whose records would have to be looked for in the texts.
    vi.spyOn(w.store, 'listProjects').mockImplementation((_userId, mode) => (mode === 'live' ? [w.project] : []));
    const { agent, personal } = answering(w, () => 'An answer.');
    const chat = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'Long' });
    for (let i = 0; i < 180; i++) {
      const message = { userId: w.alice.id, chatId: chat.id, citations: [], turnId: `t${i}` };
      w.store.addPersonalAgentMessage({ ...message, role: 'user', content: `q${i}`, source: 'user' });
      w.store.addPersonalAgentMessage({ ...message, role: 'assistant', content: `a${i}`, source: 'agent' });
    }
    const whole = vi.spyOn(w.store, 'listPersonalAgentMessages');
    const texts = vi.spyOn(w.store, 'getPersonalAgentMessages');
    const page = personal.page(w.alice.id, chat.id);
    expect([page.messages[0]!.content, page.messages.at(-1)!.content, page.messages.length, page.stored]).toEqual(['q130', 'a179', 100, 360]);
    expect(personal.page(w.alice.id, chat.id, page.earlier!).messages[0]!.content).toBe('q80');
    await personal.ask(w.alice, 'the next question', chat.id);
    expect(earlier(agent.requests[0])).toEqual(['q177', 'a177', 'q178', 'a178', 'q179', 'a179']);
    expect(texts.mock.calls.map(([, ids]) => ids.length)).toEqual([100, 100, 6]);
    expect(whole).not.toHaveBeenCalled();
  });

  it('still asks the same one agent of the user, whatever the chat', async () => {
    const w = liveWorld();
    const { agent, personal } = answering(w, () => 'ok');
    await personal.ask(w.alice, 'one', NEW_CHAT);
    await personal.ask(w.alice, 'two', NEW_CHAT);
    expect(agent.requests).toHaveLength(2);
    // Every question carries the records of all of the user's projects, in any chat.
    for (const request of agent.requests) expect(request.messages.at(-1)!.content).toContain('<records>');
  });

  it('keeps one line for all of a user\'s chats, and says which chat each waiting question is in', async () => {
    const w = liveWorld();
    const release = new Map<string, (answer: string) => void>();
    const { agent, personal } = answering(w, (request) => {
      const question = /Question: (.*)$/.exec(request.messages.at(-1)!.content)![1]!;
      return new Promise<string>((resolve) => release.set(question, resolve));
    });
    const one = personal.submit(w.alice, 'in the first chat', NEW_CHAT);
    const two = personal.submit(w.alice, 'in the second chat', NEW_CHAT);
    expect(one.chatId).not.toBe(two.chatId);
    expect(personal.waiting(w.alice.id)).toEqual([
      { turnId: one.turnId, chatId: one.chatId, ahead: 0 },
      { turnId: two.turnId, chatId: two.chatId, ahead: 1 },
    ]);
    await tick();
    // The second chat's question waits for the first chat's answer: one agent, one writer.
    expect(agent.requests).toHaveLength(1);
    release.get('in the first chat')!('first answer');
    await tick();
    await tick();
    expect(agent.requests).toHaveLength(2);
    release.get('in the second chat')!('second answer');
    await personal.idle();
    expect(personal.history(w.alice.id, one.chatId!).map((m) => m.content)).toEqual(['in the first chat', 'first answer']);
    expect(personal.history(w.alice.id, two.chatId!).map((m) => m.content)).toEqual(['in the second chat', 'second answer']);
  });

  it('refuses a chat that is not one of the user\'s own with the personal agent, and stores nothing', async () => {
    const w = liveWorld();
    const { agent, personal } = answering(w, () => 'ok');
    const [mine] = await personal.ask(w.alice, 'mine');
    const project = w.store.createChat({ userId: w.bob.id, projectId: w.bobProject.id, title: 'about a project' });
    for (const chatId of [mine!.chatId!, project.id, 'chat_missing00000']) {
      await expect(personal.ask(w.bob, 'let me in', chatId)).rejects.toBeInstanceOf(NotFoundError);
      expect(() => personal.submit(w.bob, 'let me in', chatId)).toThrow(NotFoundError);
    }
    expect(personal.chat(w.bob.id, mine!.chatId!)).toBeNull();
    expect(personal.chat(w.bob.id, project.id)).toBeNull();
    expect(personal.history(w.bob.id, mine!.chatId!)).toEqual([]);
    expect(personal.chats(w.bob.id)).toEqual([]);
    expect(w.store.listPersonalAgentMessages(w.bob.id)).toEqual([]);
    expect(agent.requests).toHaveLength(1);
  });

  it('makes no chat for a question that is refused', async () => {
    const w = liveWorld();
    const { personal } = answering(w, () => 'ok');
    for (const bad of ['', '   ', 'q'.repeat(2001), undefined]) {
      await expect(personal.ask(w.alice, bad, NEW_CHAT)).rejects.toBeInstanceOf(ValidationError);
      expect(() => personal.submit(w.alice, bad, NEW_CHAT)).toThrow(ValidationError);
    }
    expect(personal.chats(w.alice.id)).toEqual([]);
  });

  it('finds chats by their title and by what was said in them', async () => {
    const w = liveWorld();
    const { personal } = answering(w, (request) => (request.messages.at(-1)!.content.includes('cookies') ? 'The HttpOnly flag is missing.' : 'Nothing to report.'));
    await personal.ask(w.alice, 'What about cookies?', NEW_CHAT);
    await personal.ask(w.alice, 'Anything else?', NEW_CHAT);
    expect(personal.chats(w.alice.id, { search: 'COOKIES' }).map((c) => c.title)).toEqual(['What about cookies?']);
    expect(personal.chats(w.alice.id, { search: 'httponly' }).map((c) => c.title)).toEqual(['What about cookies?']);
    expect(personal.chats(w.alice.id, { search: 'nothing to report' }).map((c) => c.title)).toEqual(['Anything else?']);
    expect(personal.chats(w.alice.id, { search: 'unheard of' })).toEqual([]);
    expect(personal.chats(w.alice.id, { limit: 1 })).toHaveLength(1);
  });

  it('renames a chat for its owner only', async () => {
    const w = liveWorld();
    const { personal } = answering(w, () => 'ok');
    const [answer] = await personal.ask(w.alice, 'A first question');
    const chatId = answer!.chatId!;
    expect(personal.renameChat(w.alice.id, chatId, '  Cookie   flags ').title).toBe('Cookie flags');
    expect(personal.chat(w.alice.id, chatId)!.title).toBe('Cookie flags');
    expect(() => personal.renameChat(w.alice.id, chatId, '')).toThrow(ValidationError);
    expect(() => personal.renameChat(w.alice.id, chatId, 't'.repeat(81))).toThrow(ValidationError);
    expect(() => personal.renameChat(w.bob.id, chatId, 'Taken over')).toThrow(NotFoundError);
    expect(personal.chat(w.alice.id, chatId)!.title).toBe('Cookie flags');
  });

  it('deletes a chat with its messages for its owner only, and leaves the other chats alone', async () => {
    const w = liveWorld();
    const { personal } = answering(w, () => 'ok');
    const [gone] = await personal.ask(w.alice, 'to be deleted', NEW_CHAT);
    const [kept] = await personal.ask(w.alice, 'to be kept', NEW_CHAT);
    expect(() => personal.deleteChat(w.bob.id, gone!.chatId!)).toThrow(NotFoundError);
    personal.deleteChat(w.alice.id, gone!.chatId!);
    expect(personal.chat(w.alice.id, gone!.chatId!)).toBeNull();
    expect(personal.history(w.alice.id, gone!.chatId!)).toEqual([]);
    expect(() => personal.deleteChat(w.alice.id, gone!.chatId!)).toThrow(NotFoundError);
    expect(personal.chats(w.alice.id).map((c) => c.id)).toEqual([kept!.chatId]);
    expect(w.store.listPersonalAgentMessages(w.alice.id).map((m) => m.content)).toEqual(['to be kept', 'ok']);
  });

  it('keeps a chat while a question in it has no answer, so the answer has somewhere to go', async () => {
    const w = liveWorld();
    let release: (answer: string) => void = () => undefined;
    const { personal } = answering(w, () => new Promise<string>((resolve) => (release = resolve)));
    const asked = personal.submit(w.alice, 'still waiting', NEW_CHAT);
    await tick();
    expect(() => personal.deleteChat(w.alice.id, asked.chatId!)).toThrow(new ValidationError(CHAT_BUSY_TEXT));
    release('here it is');
    await personal.idle();
    expect(personal.history(w.alice.id, asked.chatId!).map((m) => m.content)).toEqual(['still waiting', 'here it is']);
    personal.deleteChat(w.alice.id, asked.chatId!);
    expect(personal.chats(w.alice.id)).toEqual([]);
  });

  it('works the same without an agent: answers from the records, each in its chat', async () => {
    const w = liveWorld();
    const personal = service(w, { mode: 'fixture' });
    const [one] = await personal.ask(w.alice, 'What changed?', NEW_CHAT);
    const [two] = await personal.ask(w.alice, 'Which findings are open?', NEW_CHAT);
    expect(one!.source).toBe('records');
    expect(one!.chatId).not.toBe(two!.chatId);
    expect(personal.chats(w.alice.id).map((c) => c.title)).toEqual(['Which findings are open?', 'What changed?']);
  });
});
