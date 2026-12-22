import { describe, expect, it } from 'vitest';
import { AgentBusyError, ValidationError } from '../../src/core/errors.ts';
import { MAX_UNANSWERED_ON_SITE, MAX_UNANSWERED_PER_USER, PERSONAL_BUSY_TEXT, PERSONAL_FAILED_TEXT, PERSONAL_FIXTURE_PREFIX, PERSONAL_STOPPED_TEXT, createPersonalAgentService } from '../../src/personal-agent/index.ts';
import { fakeModel, fakeReviews, world } from '../assistant/helpers.ts';
import { answering, fakeAgents, liveWorld, service } from './helpers.ts';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

/** An agent that answers a question only when the test says so. */
function held(w: ReturnType<typeof liveWorld>) {
  const release = new Map<string, (answer: string) => void>();
  const { agent, personal } = answering(w, (request) => {
    const question = /Question: (.*)$/.exec(request.messages.at(-1)!.content)![1]!;
    return new Promise<string>((resolve) => release.set(question, resolve));
  });
  return { agent, personal, release };
}

describe('the line of questions to the personal agent', () => {
  it('takes a question at once and answers it in the background', async () => {
    const w = liveWorld();
    const { personal, release } = held(w);
    const asked = personal.submit(w.alice, 'first');
    expect(asked).toMatchObject({ role: 'user', content: 'first', userId: w.alice.id });
    expect(personal.history(w.alice.id).map((m) => m.content)).toEqual(['first']);
    expect(personal.waiting(w.alice.id)).toEqual([{ turnId: asked.turnId, chatId: asked.chatId, ahead: 0 }]);

    await tick();
    release.get('first')!('the answer');
    await personal.idle();
    expect(personal.waiting(w.alice.id)).toEqual([]);
    expect(personal.history(w.alice.id).map((m) => [m.source, m.content])).toEqual([
      ['user', 'first'],
      ['agent', 'the answer'],
    ]);
  });

  it('refuses a bad question before anything is stored or put in line', () => {
    const w = liveWorld();
    const { personal } = held(w);
    for (const bad of [undefined, '', '   ', 'x'.repeat(2001)]) expect(() => personal.submit(w.alice, bad)).toThrow(ValidationError);
    expect(personal.history(w.alice.id)).toEqual([]);
    expect(personal.waiting(w.alice.id)).toEqual([]);
  });

  it('keeps the order questions were asked in, and tells each how many are ahead of it', async () => {
    const w = liveWorld();
    const { agent, personal, release } = held(w);
    const one = personal.submit(w.alice, 'alice-one');
    const bobs = personal.submit(w.bob, 'bob-one');
    const two = personal.submit(w.alice, 'alice-two');
    expect(personal.waiting(w.alice.id)).toEqual([
      { turnId: one.turnId, chatId: one.chatId, ahead: 0 },
      { turnId: two.turnId, chatId: two.chatId, ahead: 2 },
    ]);
    // Bob learns how many are ahead of him and nothing else about them.
    expect(personal.waiting(w.bob.id)).toEqual([{ turnId: bobs.turnId, chatId: bobs.chatId, ahead: 1 }]);

    await tick();
    release.get('alice-one')!('answer-one');
    await tick();
    expect(personal.waiting(w.alice.id)).toEqual([{ turnId: two.turnId, chatId: two.chatId, ahead: 1 }]);
    release.get('bob-one')!('answer-bob');
    await tick();
    expect(personal.waiting(w.bob.id)).toEqual([]);
    expect(personal.waiting(w.alice.id)).toEqual([{ turnId: two.turnId, chatId: two.chatId, ahead: 0 }]);
    release.get('alice-two')!('answer-two');
    await personal.idle();

    expect(personal.history(w.alice.id).map((m) => m.content)).toEqual(['alice-one', 'answer-one', 'alice-two', 'answer-two']);
    expect(personal.history(w.bob.id).map((m) => m.content)).toEqual(['bob-one', 'answer-bob']);
    // The question that waited was sent with the exchange before it.
    const second = agent.requests.find((r) => r.messages.at(-1)!.content.endsWith('Question: alice-two'))!;
    expect(second.messages.slice(0, -1).map((m) => m.content)).toEqual(['alice-one', 'answer-one']);
  });

  it('answers a question from the records, saying why, when the line of that user is full', async () => {
    const w = liveWorld();
    const { agent, personal, release } = held(w);
    const inLine = Array.from({ length: MAX_UNANSWERED_PER_USER }, (_, i) => personal.submit(w.alice, `question-${i}`));
    const over = personal.submit(w.alice, 'one-too-many');
    await tick();
    expect(personal.waiting(w.alice.id).map((x) => x.turnId)).toEqual(inLine.map((m) => m.turnId));
    const reply = personal.history(w.alice.id).filter((m) => m.turnId === over.turnId && m.role === 'assistant');
    expect(reply.map((m) => m.source)).toEqual(['records']); // not an outage notice: nothing is down
    expect(reply[0]!.content.startsWith(PERSONAL_BUSY_TEXT)).toBe(true);
    // Another user's line is their own.
    const bobs = personal.submit(w.bob, 'bob-asks');
    expect(personal.waiting(w.bob.id)).toEqual([{ turnId: bobs.turnId, chatId: bobs.chatId, ahead: MAX_UNANSWERED_PER_USER }]);

    for (let i = 0; i < MAX_UNANSWERED_PER_USER; i++) {
      await tick();
      release.get(`question-${i}`)!(`answer-${i}`);
    }
    await tick();
    release.get('bob-asks')!('answer-bob');
    await personal.idle();
    expect(agent.requests).toHaveLength(MAX_UNANSWERED_PER_USER + 1);
    expect(agent.requests.some((r) => r.messages.at(-1)!.content.endsWith('Question: one-too-many'))).toBe(false);
  });

  it('answers from the records when the whole site has too many questions waiting, whoever asks', async () => {
    const w = liveWorld();
    const { agent, personal } = held(w);
    const people = Array.from({ length: MAX_UNANSWERED_ON_SITE }, (_, i) => w.store.ensureFixtureUser({ login: `user-${i}`, displayName: `User ${i}` }));
    for (const user of people) personal.submit(user, 'a question');
    personal.submit(w.alice, 'one more');
    await tick();
    expect(personal.waiting(w.alice.id)).toEqual([]);
    expect(personal.history(w.alice.id).at(-1)!.content.startsWith(PERSONAL_BUSY_TEXT)).toBe(true);
    expect(agent.requests).toHaveLength(MAX_UNANSWERED_ON_SITE);
    await personal.stop();
  });

  it('answers everything from the records when the site stops, once, and takes nothing new to the agent', async () => {
    const w = liveWorld();
    const { agent, personal, release } = held(w);
    personal.submit(w.alice, 'being-answered');
    personal.submit(w.alice, 'waiting');
    const asked = personal.ask(w.bob, 'waited-for');
    await tick();
    await personal.stop();
    expect((await asked).map((m) => m.source)).toEqual(['records']);
    release.get('being-answered')!('too late');
    personal.submit(w.alice, 'after');
    await personal.idle();
    await tick();
    const history = personal.history(w.alice.id);
    expect(history.map((m) => m.source)).toEqual(['user', 'records', 'user', 'records', 'user', 'records']);
    for (const m of history.filter((x) => x.role === 'assistant')) expect(m.content.startsWith(PERSONAL_STOPPED_TEXT)).toBe(true);
    expect(personal.waiting(w.alice.id)).toEqual([]);
    expect(agent.requests).toHaveLength(2);
  });

  it('gives the same answer when the agent host itself says the agent is busy', async () => {
    const w = liveWorld();
    const { personal } = answering(w, () => {
      throw new AgentBusyError();
    });
    const replies = await personal.ask(w.alice, 'anything');
    expect(replies.map((m) => m.source)).toEqual(['records']);
    expect(replies[0]!.content.startsWith(PERSONAL_BUSY_TEXT)).toBe(true);
  });

  it('tells a failure of the site in the conversation, logs it, and carries on with the next question', async () => {
    const w = liveWorld();
    const errors: string[] = [];
    let broken = true;
    const agent = fakeModel({
      reply: () => {
        if (broken) throw new Error('SQLITE_FULL: internal detail');
        return 'fine again';
      },
    });
    const personal = createPersonalAgentService({ store: w.store, agents: fakeAgents(agent), reviews: fakeReviews(w.store), mode: 'live', logger: { error: (msg) => errors.push(msg) } });
    const failed = personal.submit(w.alice, 'breaks');
    await personal.idle();
    broken = false;
    personal.submit(w.alice, 'works');
    await personal.idle();

    const history = personal.history(w.alice.id);
    expect(history.map((m) => m.source)).toEqual(['user', 'records', 'user', 'agent']);
    expect(history[1]!.turnId).toBe(failed.turnId);
    expect(history[1]!.content.startsWith(PERSONAL_FAILED_TEXT)).toBe(true);
    expect(history[1]!.content).not.toMatch(/SQLITE|internal detail/);
    expect(history[3]!.content).toBe('fine again');
    expect(errors).toHaveLength(1);
    expect(personal.waiting(w.alice.id)).toEqual([]);
  });

  it('still throws a failure of the site to a caller that waits for the answer', async () => {
    const w = liveWorld();
    const { personal } = answering(w, () => {
      throw new Error('boom');
    });
    await expect(personal.ask(w.alice, 'breaks')).rejects.toThrow('boom');
    expect(personal.waiting(w.alice.id)).toEqual([]);
    await personal.idle();
  });

  it('has nothing waiting in fixture mode once the question is taken', async () => {
    const w = world();
    const personal = service(w, { mode: 'fixture', agents: fakeAgents(fakeModel()) });
    personal.submit(w.alice, 'How are we doing?');
    await personal.idle();
    expect(personal.waiting(w.alice.id)).toEqual([]);
    const history = personal.history(w.alice.id);
    expect(history.map((m) => m.source)).toEqual(['user', 'records']);
    expect(history[1]!.content.startsWith(PERSONAL_FIXTURE_PREFIX)).toBe(true);
  });
});
