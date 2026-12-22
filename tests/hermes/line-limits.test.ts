import { describe, expect, it } from 'vitest';
import { AgentBusyError } from '../../src/core/errors.ts';
import { MAX_IN_LINE_ON_SITE, MAX_IN_LINE_PER_AGENT, MAX_IN_LINE_PER_USER, createHermesAgents } from '../../src/hermes/agents.ts';
import { createPersonalAgentService, PERSONAL_BUSY_TEXT } from '../../src/personal-agent/index.ts';
import { fakeReviews } from '../assistant/helpers.ts';
import { liveWorld } from '../personal-agent/helpers.ts';
import { CHAT, MODEL_LIMITS, fakeHost, fakeTime, hermesConfig } from './helpers.ts';
import type { RunEnd } from './helpers.ts';

const moment = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A stand-in host whose runs go on until the test ends them, and the site's agents on top of it. */
function heldHost(options: { waitMs?: number } = {}) {
  const host = fakeHost();
  const releases: Array<(end: RunEnd) => void> = [];
  host.answer = () => new Promise<RunEnd>((resolve) => releases.push(resolve));
  const time = fakeTime();
  const agents = createHermesAgents({
    hermes: hermesConfig(),
    model: { ...MODEL_LIMITS, timeoutMs: 3_600_000 },
    fetch: host.fetch,
    client: { sleep: time.sleep, now: time.now, settleMs: 3_600_000 },
    ...options,
  });
  const finishAll = async (pending: Array<Promise<unknown>>) => {
    let done = false;
    void Promise.allSettled(pending).then(() => (done = true));
    while (!done) {
      for (const release of releases.splice(0)) release('done');
      await moment(2);
    }
  };
  return { host, agents, releases, finishAll };
}

describe('the line in front of the agent host is bounded', () => {
  it('turns a question away as busy when its turn has not come in time, and never sends it', async () => {
    const { host, agents, releases } = heldHost({ waitMs: 40 });
    const first = (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    // One waits behind the same agent, one behind another agent of the site.
    const waiting = [(await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT), (await agents.clientFor('usr_bob', 'prj_app')).chat(CHAT)];
    for (const result of await Promise.allSettled(waiting)) expect(result).toMatchObject({ status: 'rejected', reason: expect.any(AgentBusyError) });
    expect(host.runStarts()).toHaveLength(1);
    // The one being answered is not held to that limit, and those that gave up are out of the way.
    releases[0]!('the answer');
    expect((await first).content).toBe('the answer');
    const next = (await agents.clientFor('usr_bob', 'prj_app')).chat(CHAT);
    await moment();
    releases[1]!('for bob');
    expect((await next).content).toBe('for bob');
    expect(host.runStarts()).toHaveLength(2);
  });

  it('holds one user to a number of questions over all of their agents, and leaves the others alone', async () => {
    const { agents, finishAll } = heldHost();
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < MAX_IN_LINE_PER_USER; i++) pending.push((await agents.clientFor('usr_alice', `prj_${i}`)).chat(CHAT));
    await expect((await agents.clientFor('usr_alice', 'prj_more')).chat(CHAT)).rejects.toBeInstanceOf(AgentBusyError);
    await expect((await agents.personalClientFor('usr_alice')).chat(CHAT)).rejects.toBeInstanceOf(AgentBusyError);
    const bob = (await agents.personalClientFor('usr_bob')).chat(CHAT);
    await finishAll([...pending, bob]);
    await expect(bob).resolves.toMatchObject({ content: 'done' });
  });

  it('holds the whole site to a number of questions, and has room again afterwards', async () => {
    const { agents, finishAll } = heldHost();
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < MAX_IN_LINE_ON_SITE; i++) pending.push((await agents.personalClientFor(`usr_${i}`)).chat(CHAT));
    const late = await agents.personalClientFor('usr_late');
    await expect(late.chat(CHAT)).rejects.toBeInstanceOf(AgentBusyError);
    await finishAll(pending);
    const again = late.chat(CHAT);
    await finishAll([again]);
    await expect(again).resolves.toMatchObject({ content: 'done' });
    expect(MAX_IN_LINE_PER_AGENT).toBeLessThanOrEqual(MAX_IN_LINE_PER_USER);
    expect(MAX_IN_LINE_PER_USER).toBeLessThan(MAX_IN_LINE_ON_SITE);
  });

  it('gives a turn back when the caller does not ask after all', async () => {
    const { host, agents, releases } = heldHost();
    const alice = await agents.clientFor('usr_alice', 'prj_shop');
    await alice.waitForTurn!();
    // Nothing is asked (the prompt was too large, say). The next question gets through.
    const bob = (await agents.clientFor('usr_bob', 'prj_app')).chat(CHAT);
    await moment();
    expect(host.runStarts()).toHaveLength(1);
    // And a question asked later than that simply waits in line.
    const lateAsk = alice.chat(CHAT);
    await moment();
    expect(host.runStarts()).toHaveLength(1);
    releases[0]!('for bob');
    await bob;
    await moment();
    releases[1]!('for alice');
    expect((await lateAsk).content).toBe('for alice');
  });
});

describe('personal agent questions in that line', () => {
  it('are built into a prompt only when their turn has come, with the records of that moment', async () => {
    const { host, agents, releases } = heldHost();
    const w = liveWorld();
    const personal = createPersonalAgentService({ store: w.store, agents, reviews: fakeReviews(w.store), mode: 'live' });
    let reads = 0;
    const listProjectNotes = w.store.listProjectNotes.bind(w.store);
    w.store.listProjectNotes = (userId, projectId) => {
      if (userId === w.bob.id) reads += 1;
      return listProjectNotes(userId, projectId);
    };
    personal.submit(w.alice, 'first');
    personal.submit(w.bob, 'second');
    await moment();
    expect(host.runStarts()).toHaveLength(1);
    expect(reads).toBe(0); // Bob's records are not read, let alone held, while he waits
    w.store.addProjectNote({ userId: w.bob.id, projectId: w.bobProject.id, body: 'written while waiting', author: 'user' });
    releases[0]!('for alice');
    await moment(40);
    expect(host.runStarts()).toHaveLength(2);
    expect(JSON.stringify(host.runStarts()[1]!.body)).toContain('written while waiting');
    releases[1]!('for bob');
    await personal.idle();
    expect(personal.history(w.bob.id).at(-1)).toMatchObject({ source: 'agent', content: 'for bob' });
  });

  it('are answered from the records when they waited too long, counted from when they were asked', async () => {
    const { host, agents, releases } = heldHost({ waitMs: 3_600_000 });
    const w = liveWorld();
    const personal = createPersonalAgentService({ store: w.store, agents, reviews: fakeReviews(w.store), mode: 'live', waitMs: 60 });
    const asked = [personal.submit(w.alice, 'one'), personal.submit(w.alice, 'two'), personal.submit(w.alice, 'three')];
    personal.submit(w.bob, 'bob asks');
    await moment(150);
    // Alice's first question is being answered; everything behind it, in either line, has its answer.
    expect(personal.waiting(w.alice.id).map((x) => x.turnId)).toEqual([asked[0]!.turnId]);
    expect(personal.waiting(w.bob.id)).toEqual([]);
    for (const reply of [...personal.history(w.alice.id).filter((m) => m.role === 'assistant'), personal.history(w.bob.id).at(-1)!]) {
      expect(reply.source).toBe('records');
      expect(reply.content.startsWith(PERSONAL_BUSY_TEXT)).toBe(true);
    }
    // A question asked now still waits for the one in progress: one user's questions never overlap.
    personal.submit(w.alice, 'four');
    await moment();
    expect(host.runStarts()).toHaveLength(1);
    releases[0]!('answer one');
    await moment(30);
    expect(host.runStarts()).toHaveLength(2);
    releases[1]!('answer four');
    await personal.idle();
    expect(personal.history(w.alice.id).filter((m) => m.source === 'agent').map((m) => m.content)).toEqual(['answer one', 'answer four']);
  });
});
