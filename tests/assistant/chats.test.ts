import { describe, expect, it, vi } from 'vitest';
import { createAssistantService } from '../../src/assistant/index.ts';
import { CHAT_BUSY_TEXT, NEW_CHAT } from '../../src/chats/index.ts';
import { NotFoundError, ValidationError } from '../../src/core/errors.ts';
import type { ModelChatRequest } from '../../src/core/ports.ts';
import { fakeModel, fakeReviews, world } from './helpers.ts';
import type { FakeModel, World } from './helpers.ts';

function assistantOf(w: World, reply: FakeModel['reply'] = (request) => `Answer to: ${/Question: (.*)$/.exec(request.messages.at(-1)!.content)?.[1] ?? 'it'}`) {
  const model = fakeModel({ reply });
  return { model, assistant: createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' }) };
}
/** The earlier conversation sent with a request: everything before its last message. */
const earlier = (request: ModelChatRequest | undefined) => request!.messages.slice(0, -1).map((m) => m.content);

describe("chats with a project's assistant", () => {
  it('starts a chat with the first question and goes on in it when no chat is named', async () => {
    const w = world();
    const { assistant } = assistantOf(w, () => 'An answer.');
    expect(assistant.chats(w.alice.id, w.project.id)).toEqual([]);
    expect(assistant.history(w.alice.id, w.project.id)).toEqual([]);

    const [first] = await assistant.ask(w.alice, w.project.id, 'What changed since my last run?');
    const [second] = await assistant.ask(w.alice, w.project.id, 'And before that?');
    const chats = assistant.chats(w.alice.id, w.project.id);
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ title: 'What changed since my last run?', projectId: w.project.id, messageCount: 4 });
    expect([first!.chatId, second!.chatId]).toEqual([chats[0]!.id, chats[0]!.id]);
    expect(assistant.history(w.alice.id, w.project.id).map((m) => m.content)).toEqual(['What changed since my last run?', 'An answer.', 'And before that?', 'An answer.']);
  });

  it('sends along only the earlier exchanges of the same chat', async () => {
    const w = world();
    const { model, assistant } = assistantOf(w, (request) => `Reply ${request.messages.length}`);
    const [a1] = await assistant.ask(w.alice, w.project.id, 'alpha-one', NEW_CHAT);
    const [b1] = await assistant.ask(w.alice, w.project.id, 'beta-one', NEW_CHAT);
    const alpha = a1!.chatId!;
    const beta = b1!.chatId!;
    expect(alpha).not.toBe(beta);
    // A new chat starts clean.
    expect(earlier(model.requests[1])).toEqual([]);

    await assistant.ask(w.alice, w.project.id, 'alpha-two', alpha);
    expect(earlier(model.requests[2])).toEqual(['alpha-one', 'Reply 1']);
    await assistant.ask(w.alice, w.project.id, 'beta-two', beta);
    expect(earlier(model.requests[3])).toEqual(['beta-one', 'Reply 1']);
    expect(JSON.stringify(model.requests[2]!.messages)).not.toContain('beta-');
    expect(JSON.stringify(model.requests[3]!.messages)).not.toContain('alpha-');

    expect(assistant.history(w.alice.id, w.project.id, alpha).map((m) => m.content)).toEqual(['alpha-one', 'Reply 1', 'alpha-two', 'Reply 3']);
    expect(assistant.history(w.alice.id, w.project.id, beta).map((m) => m.content)).toEqual(['beta-one', 'Reply 1', 'beta-two', 'Reply 3']);
    expect(assistant.chats(w.alice.id, w.project.id).map((c) => [c.title, c.messageCount])).toEqual([
      ['beta-one', 4],
      ['alpha-one', 4],
    ]);
  });

  it('regression: reads the texts only of what is shown or sent, however long the chat is', async () => {
    const w = world();
    const { model, assistant } = assistantOf(w, () => 'An answer.');
    const chat = w.store.createChat({ userId: w.alice.id, projectId: w.project.id, title: 'Long' });
    for (let i = 0; i < 180; i++) {
      const message = { userId: w.alice.id, projectId: w.project.id, chatId: chat.id, citations: [], turnId: `t${i}` };
      w.store.addAssistantMessage({ ...message, role: 'user', content: `q${i}`, source: 'user' });
      w.store.addAssistantMessage({ ...message, role: 'assistant', content: `a${i}`, source: 'model' });
    }
    const whole = vi.spyOn(w.store, 'listAssistantMessages');
    const texts = vi.spyOn(w.store, 'getAssistantMessages');
    const page = assistant.page(w.alice.id, w.project.id, chat.id);
    expect([page.messages[0]!.content, page.messages.at(-1)!.content, page.messages.length, page.stored]).toEqual(['q130', 'a179', 100, 360]);
    expect(assistant.page(w.alice.id, w.project.id, chat.id, page.earlier!).messages[0]!.content).toBe('q80');
    await assistant.ask(w.alice, w.project.id, 'the next question', chat.id);
    expect(earlier(model.requests[0])).toEqual(['q177', 'a177', 'q178', 'a178', 'q179', 'a179']);
    expect(texts.mock.calls.map(([, , ids]) => ids.length)).toEqual([100, 100, 6]);
    expect(whole).not.toHaveBeenCalled();
  });

  it("keeps each project's chats, and each user's, to themselves", async () => {
    const w = world();
    const { model, assistant } = assistantOf(w, () => 'ok');
    const [shop] = await assistant.ask(w.alice, w.project.id, 'about the first project');
    const [other] = await assistant.ask(w.alice, w.otherProject.id, 'about the other project');
    const [bobs] = await assistant.ask(w.bob, w.bobProject.id, 'a question of Bob');
    expect(assistant.chats(w.alice.id, w.project.id).map((c) => c.id)).toEqual([shop!.chatId]);
    expect(assistant.chats(w.alice.id, w.otherProject.id).map((c) => c.id)).toEqual([other!.chatId]);

    // A chat is found only under its own project and its own user.
    expect(assistant.chat(w.alice.id, w.project.id, shop!.chatId!)).not.toBeNull();
    expect(assistant.chat(w.alice.id, w.otherProject.id, shop!.chatId!)).toBeNull();
    expect(assistant.chat(w.bob.id, w.bobProject.id, shop!.chatId!)).toBeNull();
    expect(assistant.history(w.alice.id, w.otherProject.id, shop!.chatId!)).toEqual([]);
    expect(() => assistant.chats(w.bob.id, w.project.id)).toThrow(NotFoundError);

    const asked = model.requests.length;
    // Another project's chat, another user's chat, a chat of nobody: refused before anything is stored or asked.
    await expect(assistant.ask(w.alice, w.project.id, 'wrong project', other!.chatId!)).rejects.toBeInstanceOf(NotFoundError);
    await expect(assistant.ask(w.alice, w.project.id, 'wrong user', bobs!.chatId!)).rejects.toBeInstanceOf(NotFoundError);
    await expect(assistant.ask(w.alice, w.project.id, 'no such chat', 'chat_missing00000')).rejects.toBeInstanceOf(NotFoundError);
    await expect(assistant.ask(w.bob, w.project.id, 'not my project', shop!.chatId!)).rejects.toBeInstanceOf(NotFoundError);
    expect(model.requests).toHaveLength(asked);
    expect(w.store.listAssistantMessages(w.alice.id, w.project.id).map((m) => m.content)).toEqual(['about the first project', 'ok']);
  });

  it('makes no chat for a question that is refused', async () => {
    const w = world();
    const { assistant } = assistantOf(w);
    for (const bad of ['', '   ', 'q'.repeat(2001)]) await expect(assistant.ask(w.alice, w.project.id, bad, NEW_CHAT)).rejects.toBeInstanceOf(ValidationError);
    expect(assistant.chats(w.alice.id, w.project.id)).toEqual([]);
  });

  it('finds, renames and deletes chats for their owner only', async () => {
    const w = world();
    const { assistant } = assistantOf(w, (request) => (request.messages.at(-1)!.content.includes('cookies') ? 'The HttpOnly flag is missing.' : 'Nothing to report.'));
    const [cookies] = await assistant.ask(w.alice, w.project.id, 'What about cookies?', NEW_CHAT);
    const [rest] = await assistant.ask(w.alice, w.project.id, 'Anything else?', NEW_CHAT);
    const titles = (search: string) => assistant.chats(w.alice.id, w.project.id, { search }).map((c) => c.title);
    expect(titles('COOKIES')).toEqual(['What about cookies?']);
    expect(titles('httponly')).toEqual(['What about cookies?']);
    expect(titles('unheard of')).toEqual([]);

    expect(assistant.renameChat(w.alice.id, w.project.id, cookies!.chatId!, ' Cookie  flags ').title).toBe('Cookie flags');
    expect(() => assistant.renameChat(w.alice.id, w.project.id, cookies!.chatId!, '')).toThrow(ValidationError);
    expect(() => assistant.renameChat(w.alice.id, w.otherProject.id, cookies!.chatId!, 'Moved')).toThrow(NotFoundError);
    expect(() => assistant.renameChat(w.bob.id, w.bobProject.id, cookies!.chatId!, 'Taken')).toThrow(NotFoundError);

    expect(() => assistant.deleteChat(w.bob.id, w.bobProject.id, rest!.chatId!)).toThrow(NotFoundError);
    expect(() => assistant.deleteChat(w.alice.id, w.otherProject.id, rest!.chatId!)).toThrow(NotFoundError);
    assistant.deleteChat(w.alice.id, w.project.id, rest!.chatId!);
    expect(assistant.chats(w.alice.id, w.project.id).map((c) => c.title)).toEqual(['Cookie flags']);
    expect(w.store.listAssistantMessages(w.alice.id, w.project.id).map((m) => m.content)).toEqual(['What about cookies?', 'The HttpOnly flag is missing.']);
  });

  it('keeps a chat while a question in it is being answered, so the answer has somewhere to go', async () => {
    const w = world();
    let release: (answer: string) => void = () => undefined;
    const { assistant } = assistantOf(w, () => new Promise<string>((resolve) => (release = resolve)));
    const chat = w.store.createChat({ userId: w.alice.id, projectId: w.project.id, title: 'open' });
    const answer = assistant.ask(w.alice, w.project.id, 'still being answered', chat.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(() => assistant.deleteChat(w.alice.id, w.project.id, chat.id)).toThrow(new ValidationError(CHAT_BUSY_TEXT));
    release('here it is');
    await answer;
    expect(assistant.history(w.alice.id, w.project.id, chat.id).map((m) => m.content)).toEqual(['still being answered', 'here it is']);
    assistant.deleteChat(w.alice.id, w.project.id, chat.id);
    expect(assistant.chats(w.alice.id, w.project.id)).toEqual([]);
  });

  it('lets a chat go again after a question in it failed', async () => {
    const w = world();
    const { assistant } = assistantOf(w, () => {
      throw new Error('the model client broke');
    });
    const chat = w.store.createChat({ userId: w.alice.id, projectId: w.project.id, title: 'open' });
    await expect(assistant.ask(w.alice, w.project.id, 'this one fails', chat.id)).rejects.toThrow('the model client broke');
    assistant.deleteChat(w.alice.id, w.project.id, chat.id);
    expect(assistant.chats(w.alice.id, w.project.id)).toEqual([]);
  });
});
