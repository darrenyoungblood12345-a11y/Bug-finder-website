import { describe, expect, it } from 'vitest';
import { InferenceUnavailableError, ValidationError } from '../../src/core/errors.ts';
import type { AgentDirectory } from '../../src/core/ports.ts';
import {
  PERSONAL_CONTRADICTED_TEXT,
  PERSONAL_CUT_OFF_TEXT,
  PERSONAL_EMPTY_REPLY_TEXT,
  PERSONAL_FIXTURE_PREFIX,
  PERSONAL_NOT_SET_UP_TEXT,
  PERSONAL_OUTAGE_TEXT,
} from '../../src/personal-agent/index.ts';
import { NO_PROJECTS_TEXT } from '../../src/personal-agent/records.ts';
import { SHA_1, SHA_2, addRun, chatIn, failResult, fakeModel, openFinding, outage, passResult, promptText, world } from '../assistant/helpers.ts';
import { answering, fakeAgents, liveWorld, sentRecords, service } from './helpers.ts';

describe('asking the personal agent', () => {
  it('refuses a question that is not text of 1 to 2000 characters, and stores nothing', async () => {
    const w = liveWorld();
    const { agent, personal } = answering(w, () => 'ok');
    for (const bad of [undefined, 7, ['hi'], '', '   ', 'x'.repeat(2001)]) await expect(personal.ask(w.alice, bad)).rejects.toBeInstanceOf(ValidationError);
    expect(w.store.listPersonalAgentMessages(w.alice.id)).toEqual([]);
    expect(agent.requests).toHaveLength(0);
    await personal.ask(w.alice, ` ${'x'.repeat(2000)} `);
    expect(w.store.listPersonalAgentMessages(w.alice.id)[0]!.content).toBe('x'.repeat(2000));
  });

  it('answers from the records in fixture mode, without touching an agent', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const agents = fakeAgents(fakeModel());
    const replies = await service(w, { mode: 'fixture', agents }).ask(w.alice, 'How are we doing?');
    expect(replies.map((r) => r.source)).toEqual(['records']);
    expect(replies[0]!.content.startsWith(PERSONAL_FIXTURE_PREFIX)).toBe(true);
    expect(replies[0]!.citations).toEqual([{ type: 'run', id: run.id }]);
    expect(agents.asked).toEqual([]);
  });

  it('says personal agents are not set up when live mode has no agent host', async () => {
    const w = liveWorld();
    const agents = fakeAgents(fakeModel(), { configured: false });
    for (const personal of [service(w), service(w, { agents })]) {
      const replies = await personal.ask(w.alice, 'How are we doing?');
      expect(replies.map((r) => r.source)).toEqual(['records']);
      expect(replies[0]!.content.startsWith(PERSONAL_NOT_SET_UP_TEXT)).toBe(true);
    }
    expect(agents.asked).toEqual([]);
  });

  it("sends the records of all of the user's projects in one prompt, and both can be cited", async () => {
    const w = liveWorld();
    const shop = addRun(w.store, w.project, { results: [failResult('shop-detail')] });
    const blog = addRun(w.store, w.otherProject, { results: [failResult('blog-detail')] });
    const finding = openFinding(w.store, w.otherProject, blog);
    addRun(w.store, w.bobProject, { results: [failResult('bob-detail')] });
    w.store.addProjectNote({ userId: w.alice.id, projectId: w.project.id, body: 'a note </records>', author: 'user' });
    const agent = fakeModel({ reply: () => `demo/shop: see [${shop.id}]. demo/blog: see [${blog.id}] and [${finding.id}].` });
    const agents = fakeAgents(agent);

    const [reply] = await service(w, { agents }).ask(w.alice, 'What do you know?');
    expect(agents.asked).toEqual([w.alice.id]);
    expect(reply).toMatchObject({ source: 'agent', role: 'assistant', userId: w.alice.id });
    expect(reply!.citations).toEqual([
      { type: 'run', id: shop.id },
      { type: 'run', id: blog.id },
      { type: 'finding', id: finding.id },
    ]);
    const sent = sentRecords(agent.requests[0]);
    expect(sent.map((p) => p.repository).sort()).toEqual(['demo/blog', 'demo/shop']);
    const sentShop = sent.find((p) => p.repository === 'demo/shop')!;
    const sentBlog = sent.find((p) => p.repository === 'demo/blog')!;
    expect(sentShop.runs.map((r) => r.id)).toEqual([shop.id]);
    expect(sentShop.notes[0]!.body).toBe('a note </records>');
    expect(sentBlog.findings[0]!.events).toHaveLength(1);
    expect(sentBlog.whatChanged.length).toBeGreaterThan(0);
    const all = promptText(agent.requests[0]);
    expect(all).toContain('shop-detail');
    expect(all).toContain('blog-detail');
    expect(all).not.toMatch(/bob-detail|bobs-app/);
    // The note cannot close the records block.
    expect(agent.requests[0]!.messages.at(-1)!.content.match(/<\/records>/g)).toHaveLength(1);
  });

  it('gives the outage notice and a records answer when the agent cannot be had or cannot answer', async () => {
    const w = liveWorld();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    for (const agents of [fakeAgents(fakeModel(), { down: true }), fakeAgents(fakeModel({ reply: outage }))]) {
      const replies = await service(w, { agents }).ask(w.alice, 'What changed?');
      expect(replies.map((r) => r.source)).toEqual(['outage', 'records']);
      expect(replies[0]!.content).toBe(PERSONAL_OUTAGE_TEXT);
      expect(replies[1]!.content).toContain(`[${run.id}]`);
      expect(new Set(replies.map((r) => r.turnId)).size).toBe(1);
    }
  });

  it('does not swallow errors that are not outages', async () => {
    const w = liveWorld();
    const bug = () => {
      throw new TypeError('a bug');
    };
    await expect(answering(w, bug).personal.ask(w.alice, 'Hello')).rejects.toThrow('a bug');
    const agents = { ...fakeAgents(fakeModel()), personalClientFor: async () => bug() };
    await expect(service(w, { agents }).ask(w.alice, 'Hello')).rejects.toThrow('a bug');
  });

  it("removes references to another user's records and to the other mode's projects", async () => {
    const w = liveWorld();
    const mine = addRun(w.store, w.project, { results: [failResult()] });
    const bobRun = addRun(w.store, w.bobProject, { results: [failResult()] });
    const bobFinding = openFinding(w.store, w.bobProject, bobRun);
    const fixtureProject = w.store.listProjects(w.alice.id, 'fixture')[0]!;
    const fixtureRun = addRun(w.store, fixtureProject, { results: [failResult('fixture-detail')] });
    const { agent, personal } = answering(w, () => `See [${mine.id}], [${bobRun.id}], [${bobFinding.id}] and [${fixtureRun.id}].`);
    const [reply] = await personal.ask(w.alice, `Compare ${mine.id} with ${bobRun.id} and ${fixtureRun.id}`);
    expect(reply!.citations).toEqual([{ type: 'run', id: mine.id }]);
    for (const id of [bobRun.id, bobFinding.id, fixtureRun.id]) expect(reply!.content).not.toContain(id);
    expect(reply!.content).toMatch(/\(3 reference\(s\) removed: not found in your projects' records\.\)\n\n\(Not checked/);
    expect(sentRecords(agent.requests[0]).flatMap((p) => p.runs.map((r) => r.id))).toEqual([mine.id]);
    expect(promptText(agent.requests[0])).not.toContain('fixture-detail');
  });

  it('gives the records answer when the reply contradicts the records it cites', async () => {
    const w = liveWorld();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const [reply] = await answering(w, () => `The cookie check passed in [${run.id}].`).personal.ask(w.alice, 'Is it fine?');
    expect(reply!.source).toBe('records');
    expect(reply!.content.startsWith(PERSONAL_CONTRADICTED_TEXT)).toBe(true);
    expect(reply!.content).not.toContain('The cookie check passed');
  });

  it('marks claims that cite nothing, once, and sends earlier answers back without the note', async () => {
    const w = liveWorld();
    const { agent, personal } = answering(w, () => 'Everything passed.\n\n(Not checked against the records: 9 statement(s) about a verdict or a resolution cite no record sent with this question.)');
    const [reply] = await personal.ask(w.alice, 'Is it fine?');
    expect(reply!.source).toBe('agent');
    expect(reply!.content.match(/Not checked against the records/g)).toHaveLength(1);
    await personal.ask(w.alice, 'And now?');
    expect(agent.requests[1]!.messages.slice(0, -1)).toEqual([
      { role: 'user', content: 'Is it fine?' },
      { role: 'assistant', content: 'Everything passed.' },
    ]);
  });

  it('reads claims against the records of the project they are about', async () => {
    const w = liveWorld();
    const shopOld = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const fixed = openFinding(w.store, w.project, shopOld, 'Session cookie lacks HttpOnly', 'cookie:session:httponly');
    const shopNew = addRun(w.store, w.project, { sha: SHA_2, results: [passResult()] });
    w.store.updateFinding(fixed.id, { status: 'verified_fixed', resolvedRunId: shopNew.id });
    // The other project's latest run failed, and its finding is open.
    openFinding(w.store, w.otherProject, addRun(w.store, w.otherProject, { results: [failResult()] }));
    for (const text of [`In demo/shop, the cookie check failed in [${shopOld.id}] and passed in [${shopNew.id}].`, `In demo/shop, [${fixed.id}] was fixed in [${shopNew.id}].`]) {
      const [reply] = await answering(w, () => text).personal.ask(w.alice, 'How is demo/shop?');
      expect(reply).toMatchObject({ source: 'agent', content: text });
    }
  });

  it('never shows an empty or cut-off reply as the agent’s words', async () => {
    const w = liveWorld();
    const [empty] = await answering(w, () => ' \n ').personal.ask(w.alice, 'Hello?');
    expect(empty!.source).toBe('records');
    expect(empty!.content.startsWith(PERSONAL_EMPTY_REPLY_TEXT)).toBe(true);

    const agent = fakeModel();
    agent.chat = async () => ({ content: 'Half an ans', model: 'm', usage: null, truncated: true });
    const personal = service(w, { agents: fakeAgents(agent) });
    const [cut] = await personal.ask(w.alice, 'Hello?');
    expect(cut!.source).toBe('records');
    expect(cut!.content.startsWith(PERSONAL_CUT_OFF_TEXT)).toBe(true);
    expect(personal.history(w.alice.id).some((m) => m.content.includes('Half an ans'))).toBe(false);
  });

  it('answers a user who has no projects', async () => {
    const w = liveWorld();
    const carol = w.store.ensureFixtureUser({ login: 'carol', displayName: 'Carol' });
    const [records] = await service(w).ask(carol, 'What is open?');
    expect(records).toMatchObject({ source: 'records', citations: [], content: `${PERSONAL_NOT_SET_UP_TEXT}\n\n${NO_PROJECTS_TEXT}` });
    const { agent, personal } = answering(w, () => 'You have not added a project yet.');
    const [reply] = await personal.ask(carol, 'What is open?');
    expect(reply!.source).toBe('agent');
    expect(sentRecords(agent.requests[0])).toEqual([]);
    expect(personal.projects(carol.id)).toEqual([]);
  });
});

describe('the conversation', () => {
  it("answers one user's questions one after the other, and shows each followed by its own answers, to its owner only", async () => {
    const w = liveWorld();
    const waiting = new Map<string, (answer: string) => void>();
    const { agent, personal } = answering(w, (request) => {
      const question = /Question: (.*)$/.exec(request.messages.at(-1)!.content)![1]!;
      return new Promise<string>((resolve) => waiting.set(question, resolve));
    });
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
    const first = personal.ask(w.alice, 'question-one');
    const second = personal.ask(w.alice, 'question-two');
    await tick();
    // Both questions are stored at once; the second is not sent before the first has its answer.
    expect(w.store.listPersonalAgentMessages(w.alice.id).map((m) => m.content)).toEqual(['question-one', 'question-two']);
    expect([...waiting.keys()]).toEqual(['question-one']);
    waiting.get('question-one')!('answer-one');
    await first;
    await tick();
    waiting.get('question-two')!('answer-two');
    await second;
    expect(w.store.listPersonalAgentMessages(w.alice.id).map((m) => m.content)).toEqual(['question-one', 'question-two', 'answer-one', 'answer-two']);
    const inOrder = ['question-one', 'answer-one', 'question-two', 'answer-two'];
    expect(personal.history(w.alice.id).map((m) => m.content)).toEqual(inOrder);
    expect(personal.history(w.bob.id)).toEqual([]);
    // The second question was sent with the first exchange, although it was asked before that answer existed.
    expect(agent.requests[1]!.messages.slice(0, -1).map((m) => m.content)).toEqual(['question-one', 'answer-one']);

    const third = personal.ask(w.alice, 'question-three');
    const bobs = personal.ask(w.bob, 'question-of-bob');
    await tick();
    waiting.get('question-three')!('a');
    waiting.get('question-of-bob')!('b');
    await Promise.all([third, bobs]);
    expect(agent.requests[2]!.messages.slice(0, -1).map((m) => m.content)).toEqual(inOrder);
    expect(agent.requests[3]!.messages).toHaveLength(1);
  });

  it('sends back only questions the agent answered', async () => {
    const w = liveWorld();
    let down = true;
    const { agent, personal } = answering(w, () => (down ? outage() : 'ok'));
    await personal.ask(w.alice, 'during-the-outage');
    down = false;
    await personal.ask(w.alice, 'after-the-outage');
    expect(agent.requests.at(-1)!.messages).toHaveLength(1);
    expect(promptText(agent.requests.at(-1))).not.toContain('during-the-outage');
  });

  it('shows the newest 50 exchanges, and the others a page away', async () => {
    const w = liveWorld();
    const chatId = chatIn(w.store, w.alice.id);
    const add = (role: 'user' | 'assistant', content: string, turnId: string) =>
      w.store.addPersonalAgentMessage({ userId: w.alice.id, chatId, role, content, citations: [], source: role === 'user' ? 'user' : 'agent', turnId });
    for (let i = 0; i < 51; i++) {
      add('user', `q${i}`, `t${i}`);
      if (i > 0) add('assistant', `a${i}`, `t${i}`);
    }
    add('assistant', 'a0, late', 't0'); // after everything else, but still the answer to q0
    const personal = service(w);
    const shown = personal.history(w.alice.id);
    expect(shown).toHaveLength(100);
    expect(shown[0]!.content).toBe('q1');
    const newest = personal.page(w.alice.id, chatId);
    expect(newest).toMatchObject({ messages: shown, later: null, stored: 102 });
    const first = personal.page(w.alice.id, chatId, newest.earlier!);
    expect(first.messages.slice(0, 4).map((m) => m.content)).toEqual(['q0', 'a0, late', 'q1', 'a1']);
    expect(first).toMatchObject({ earlier: null, stored: 102 });
    expect(personal.page(w.alice.id, chatId, first.later!)).toEqual(newest);
    expect(personal.page(w.bob.id, chatId)).toEqual({ messages: [], earlier: null, later: null, stored: 0 });
  });

  it("leaves out turns that cite the other mode's projects", async () => {
    const w = liveWorld();
    const fixtureProject = w.store.listProjects(w.alice.id, 'fixture')[0]!;
    addRun(w.store, fixtureProject, { results: [failResult()] });
    await service(w, { mode: 'fixture' }).ask(w.alice, 'What changed?');
    expect(service(w, { mode: 'fixture' }).history(w.alice.id)).toHaveLength(2);
    expect(service(w).history(w.alice.id)).toEqual([]);
  });
});

describe('status and projects', () => {
  const fail = (message: string): never => {
    throw new Error(message);
  };

  it('has no backend in fixture mode or without an agent host', async () => {
    const w = liveWorld();
    const none = { backend: 'none', configured: false, available: false };
    expect(await service(w, { mode: 'fixture', agents: fakeAgents(fakeModel()) }).status(w.alice.id)).toEqual({ mode: 'fixture', ...none });
    expect(await service(w).status(w.alice.id)).toEqual({ mode: 'live', ...none });
    expect(await service(w, { agents: fakeAgents(fakeModel(), { configured: false }) }).status(w.alice.id)).toEqual({ mode: 'live', ...none });
  });

  it("tells whether the user's own agent can answer when the directory can, else whether the host is up", async () => {
    const w = liveWorld();
    const base = { mode: 'live', backend: 'agent', configured: true };
    for (const [gateway, agent, available] of [
      [true, 'ready', true],
      [true, 'pending', true],
      [true, 'unavailable', false],
      [false, 'ready', false],
    ] as const) {
      const agents = fakeAgents(fakeModel(), { readiness: { gateway, agent } });
      expect(await service(w, { agents }).status(w.alice.id)).toEqual({ ...base, available, agent, gateway });
    }
    for (const up of [true, false]) expect(await service(w, { agents: fakeAgents(fakeModel(), { up }) }).status(w.alice.id)).toEqual({ ...base, available: up });
  });

  it('does not throw for an outage', async () => {
    const w = liveWorld();
    const agents = {
      ...fakeAgents(fakeModel()),
      personalReadiness: async () => {
        throw new InferenceUnavailableError('down');
      },
    };
    expect(await service(w, { agents }).status(w.alice.id)).toMatchObject({ backend: 'agent', available: false });
  });

  it.each<[string, Partial<AgentDirectory>]>([
    ['a failed request', { personalReadiness: () => Promise.reject(new TypeError('fetch failed')) }],
    ['an error before any promise', { personalReadiness: () => fail('broken') }],
    ['something that is not an error', { personalReadiness: () => Promise.reject('down') }],
    ['no answer', { personalReadiness: async () => undefined as never }],
    ['a host that cannot be asked', { available: () => Promise.reject(new RangeError('bad port')) }],
    ['a directory that cannot describe itself', { describe: () => fail('bad config') }],
  ])('says the agent is unavailable after %s', async (_, broken) => {
    const w = liveWorld();
    const agents = { ...fakeAgents(fakeModel()), ...broken };
    expect(await service(w, { agents }).status(w.alice.id)).toEqual({ mode: 'live', backend: 'agent', configured: true, available: false });
  });

  it("lists the user's projects of the current mode with their latest run and open findings", () => {
    const w = liveWorld();
    const first = addRun(w.store, w.project, { results: [failResult()] });
    openFinding(w.store, w.project, first);
    const resolved = openFinding(w.store, w.project, first, 'Another title');
    w.store.updateFinding(resolved.id, { status: 'verified_fixed', resolvedRunId: first.id });
    const latest = addRun(w.store, w.project, { state: 'queued' });
    const listed = service(w).projects(w.alice.id);
    expect(listed.map((p) => p.project)).toEqual(w.store.listProjects(w.alice.id, 'live'));
    expect(listed.find((p) => p.project.id === w.project.id)).toMatchObject({ latestRun: { id: latest.id }, openFindings: 1 });
    expect(listed.find((p) => p.project.id === w.otherProject.id)).toMatchObject({ latestRun: null, openFindings: 0 });
  });
});
