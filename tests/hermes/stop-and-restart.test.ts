import { describe, expect, it } from 'vitest';
import { AgentBusyError, InferenceUnavailableError } from '../../src/core/errors.ts';
import { openStore } from '../../src/db/index.ts';
import { createHermesAgents } from '../../src/hermes/agents.ts';
import type { HermesAgentsOptions } from '../../src/hermes/agents.ts';
import { agentNameFor } from '../../src/hermes/names.ts';
import { CHAT, MODEL_LIMITS, fakeHost, fakeTime, hermesConfig } from './helpers.ts';
import type { FakeHost, FakeRun, RunEnd } from './helpers.ts';

const NAME = agentNameFor('usr_alice', 'prj_shop');
const moment = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function site(host: FakeHost, store: ReturnType<typeof openStore>, options: Partial<HermesAgentsOptions> = {}) {
  const warnings: string[] = [];
  const time = fakeTime();
  const agents = createHermesAgents({
    hermes: hermesConfig(),
    model: { ...MODEL_LIMITS, timeoutMs: 3_600_000 },
    fetch: host.fetch,
    logger: { info: () => undefined, warn: (m) => warnings.push(m), error: (m) => warnings.push(m) },
    client: { sleep: time.sleep, now: time.now, settleMs: 3_600_000 },
    runs: store,
    ...options,
  });
  agents.recover!();
  return { agents, warnings };
}

/** A run as a killed site leaves it: still going on the host, and recorded. */
function leftBehind(host: FakeHost, store: ReturnType<typeof openStore>, runId: string | null) {
  host.homes.add(NAME);
  host.served.add(NAME);
  if (runId) host.runs.set(runId, { id: runId, agent: NAME, body: {}, status: 'running', stopRequested: false } satisfies FakeRun);
  const id = store.beginAgentRun(NAME);
  if (runId) store.setAgentRunId(id, runId);
}

describe('stopping the site while agents are asked', () => {
  it('stops the run in progress, turns away the ones waiting, and takes no more', async () => {
    const host = fakeHost();
    host.answer = () => new Promise<RunEnd>(() => undefined);
    const store = openStore({ path: ':memory:' });
    const { agents } = site(host, store);
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    const asked = [client.chat(CHAT), client.chat(CHAT), (await agents.personalClientFor('usr_bob')).chat(CHAT)];
    const results = Promise.allSettled(asked);
    await moment();
    const [run] = [...host.runs.values()];
    expect(store.listAgentRuns()).toMatchObject([{ agentName: NAME, runId: run!.id }]);

    await agents.stop!();
    for (const result of await results) expect(result).toMatchObject({ status: 'rejected', reason: expect.any(InferenceUnavailableError) });
    expect(host.stops).toEqual([run!.id]);
    expect(run!.status).toBe('cancelled');
    expect(host.deletedSessions).toEqual([run!.id]);
    expect(store.listAgentRuns()).toEqual([]);

    await expect(client.chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    await expect(client.waitForTurn!()).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(host.runStarts()).toHaveLength(1);
    store.close();
  });

  it('keeps no record of a run that ended by itself, whichever way', async () => {
    const host = fakeHost();
    const store = openStore({ path: ':memory:' });
    const { agents } = site(host, store);
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    const ends: RunEnd[] = ['fine', { failed: 'model down' }];
    for (const end of ends) {
      host.answer = () => end;
      await client.chat(CHAT).catch(() => undefined);
    }
    await agents.stop!();
    expect(host.deletedSessions).toHaveLength(2);
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });

  it('does not start a run that could not be recorded', async () => {
    const host = fakeHost();
    const store = openStore({ path: ':memory:' });
    const broken = { ...store, beginAgentRun: () => { throw new Error('disk full'); } };
    const { agents } = site(host, store, { runs: broken });
    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('disk full');
    expect(host.runStarts()).toHaveLength(0);
    store.close();
  });
});

describe('starting the site after it was killed', () => {
  it('stops the run it left behind and deletes its session before the same agent is asked again', async () => {
    const host = fakeHost();
    host.cancelOnStop = false; // the run takes a while to wind down
    const store = openStore({ path: ':memory:' });
    leftBehind(host, store, 'run_left0001');
    const { agents, warnings } = site(host, store);
    const same = (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    const other = (await agents.clientFor('usr_bob', 'prj_app')).chat(CHAT);
    expect((await other).content).toContain('answer from'); // another agent's home is not touched by it
    await moment();
    expect(host.stops).toEqual(['run_left0001']);
    expect(host.runStarts()).toHaveLength(1);

    host.runs.get('run_left0001')!.status = 'cancelled';
    expect((await same).content).toBe(`answer from ${NAME}`);
    expect(host.deletedSessions).toContain('run_left0001');
    // Only what was asked now was asked: the question of the lost run is not repeated.
    expect(host.runStarts()).toHaveLength(2);
    expect(warnings.join('\n')).toContain(NAME);
    await agents.stop!();
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });

  it('deletes the session when the run is long gone from the host', async () => {
    const host = fakeHost();
    const store = openStore({ path: ':memory:' });
    leftBehind(host, store, 'run_left0002');
    host.runs.clear();
    site(host, store);
    await moment();
    expect(host.deletedSessions).toEqual(['run_left0002']);
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });

  it('gives a run whose name it never learned the time to end before the same agent is asked again', async () => {
    const host = fakeHost();
    const store = openStore({ path: ':memory:' });
    leftBehind(host, store, null);
    const { agents, warnings } = site(host, store, { client: { settleMs: 80 } });
    const asked = (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    await moment(30);
    expect(host.runStarts()).toHaveLength(0);
    expect((await asked).content).toBe(`answer from ${NAME}`);
    expect(warnings.join('\n')).toContain('a run was left over');
    await agents.stop!();
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });

  it('finds a run whose name it never learned among the stored sessions, stops it, and leaves the sessions of others alone', async () => {
    const host = fakeHost();
    const store = openStore({ path: ':memory:' });
    leftBehind(host, store, 'run_lost0001');
    store.endAgentRun(store.listAgentRuns()[0]!.id);
    store.beginAgentRun(NAME); // the site was killed before it could note the name
    host.storedSessions.push({ agent: NAME, id: 'run_before0001' }, { agent: NAME, id: '20261222_101500_by_hand' });
    const { agents } = site(host, store);
    expect((await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).content).toBe(`answer from ${NAME}`);
    expect(host.stops).toEqual(['run_lost0001']);
    expect(host.runs.get('run_lost0001')!.status).toBe('cancelled');
    await agents.stop!();
    // Also what a run from before the host itself restarted has left. Not what somebody did with the agent by hand.
    expect(host.deletedSessions).toEqual(['run_lost0001', 'run_before0001', 'run_test0001']);
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });

  it('does not take the run of another record for the lost one', async () => {
    const host = fakeHost();
    host.cancelOnStop = false;
    const store = openStore({ path: ':memory:' });
    leftBehind(host, store, null);
    leftBehind(host, store, 'run_other0001');
    const time = fakeTime();
    const { agents } = site(host, store, { client: { sleep: time.sleep, now: time.now, settleMs: 60_000 } });
    await moment();
    // Both are this agent's and both are left over, but the first record says nothing about this run.
    expect(store.listAgentRuns()).toHaveLength(2);
    host.runs.get('run_other0001')!.status = 'cancelled';
    await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    expect(host.deletedSessions.filter((id) => id === 'run_other0001')).toHaveLength(1);
    await agents.stop!();
    store.close();
  });

  it('asks nothing while the sessions cannot be read, but does not lock the agent up for ever', async () => {
    const host = fakeHost();
    const store = openStore({ path: ':memory:' });
    leftBehind(host, store, null);
    host.sessionListFails = 500;
    const { agents, warnings } = site(host, store, { model: { ...MODEL_LIMITS, timeoutMs: 400 }, client: { settleMs: 40 } });
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    await expect(client.chat(CHAT)).rejects.toBeInstanceOf(AgentBusyError);
    expect(warnings.join('\n')).toContain('a question was turned away');
    expect(host.runStarts()).toHaveLength(0);
    expect(store.listAgentRuns()).toHaveLength(1);

    await moment(450); // longer than any answer goes on
    expect((await client.chat(CHAT)).content).toBe(`answer from ${NAME}`);
    expect(warnings.join('\n')).toContain('never confirmed over');
    expect(store.listAgentRuns()).toContainEqual(expect.objectContaining({ runId: null })); // it is still not known

    host.sessionListFails = null;
    await client.chat(CHAT);
    await agents.stop!();
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });

  it('regression: finds the lost run when Hermes has more sessions than it lists at a time', async () => {
    const host = fakeHost();
    const store = openStore({ path: ':memory:' });
    for (let i = 0; i < 450; i++) host.storedSessions.push({ agent: NAME, id: `20261222_1015${String(i).padStart(3, '0')}_by_hand` });
    leftBehind(host, store, null);
    host.storedSessions.push({ agent: NAME, id: 'run_lost0001' });
    const { agents } = site(host, store, { client: { settleMs: 60 } });
    expect((await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).content).toBe(`answer from ${NAME}`);
    await agents.stop!();
    expect(host.deletedSessions).toEqual(['run_lost0001', 'run_test0001']);
    expect(store.listAgentRuns()).toEqual([]);
    // Each of the sessions that are no run's was asked after once, however often the list was read.
    const asked = host.calls.map((c) => c.path).filter((path) => path.includes('_by_hand'));
    expect(asked).toHaveLength(450);
    store.close();
  });

  it('regression: keeps a user from their agent no longer than an answer can go on, and costs their questions no time after that', async () => {
    const host = fakeHost();
    const began = Date.now();
    // A clock a hundred times as fast. The run was begun 250 seconds ago, by it.
    const now = () => began + (Date.now() - began) * 100;
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms / 100));
    const store = openStore({ path: ':memory:', clock: { now: () => new Date(began - 250_000) } });
    leftBehind(host, store, null);
    host.sessionListFails = 500; // it can never be told what became of it
    const { agents } = site(host, store, { model: { ...MODEL_LIMITS, timeoutMs: 200_000 }, client: { now, sleep } });
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    const ask = () => client.chat(CHAT).then(() => 'answered', (error: unknown) => (error instanceof AgentBusyError ? 'busy' : String(error)));

    // An answer goes on for 200 seconds at most, and is given 120 more to stop.
    let turnedAway = 0;
    while ((await ask()) === 'busy') turnedAway += 1;
    expect(turnedAway).toBeGreaterThan(0);
    expect(now() - began).toBeGreaterThan(70_000);
    expect(now() - began).toBeLessThan(160_000);
    for (let i = 0; i < 3; i++) {
      const asked = now();
      expect(await ask()).toBe('answered');
      expect(now() - asked).toBeLessThan(60_000);
    }
    await agents.stop!();
    expect(store.listAgentRuns()).toHaveLength(1);
    store.close();
  });
});

describe('a run whose start or end the site did not see', () => {
  /** The host works on the request, but its reply is lost on the way back. */
  function replyLost(host: FakeHost, reply: () => Response): typeof fetch {
    return (async (input: string | URL | Request, init: RequestInit = {}) => {
      const response = await host.fetch(input, init);
      return init.method === 'POST' && String(input).endsWith('/v1/runs') ? reply() : response;
    }) as typeof fetch;
  }
  const losses: Array<[string, () => Response]> = [
    ['the connection broke', () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }); }],
    ['the door in front of the host gave up', () => new Response('', { status: 502 })],
    ['the reply was cut short', () => new Response('{"run_', { status: 202 })],
  ];
  for (const [name, reply] of losses) {
    it(`is found and stopped before the agent is asked again: ${name}`, async () => {
      const host = fakeHost();
      host.answer = () => new Promise<RunEnd>(() => undefined);
      const store = openStore({ path: ':memory:' });
      const { agents } = site(host, store, { fetch: replyLost(host, reply) });
      const client = await agents.clientFor('usr_alice', 'prj_shop');
      await expect(client.chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
      const again = client.chat(CHAT).catch(() => undefined);
      await moment();
      const [run] = [...host.runs.values()];
      expect(run!.status).toBe('cancelled');
      expect(host.deletedSessions).toContain(run!.id);
      const order = host.calls.map((c) => `${c.method} ${c.path}`);
      expect(order.lastIndexOf(`POST /p/${NAME}/v1/runs`)).toBeGreaterThan(order.indexOf(`DELETE /p/${NAME}/api/sessions/${run!.id}`));
      await again;
      await agents.stop!();
      store.close();
    });
  }

  it('is not looked for when the host was never reached', async () => {
    const host = fakeHost();
    const store = openStore({ path: ':memory:' });
    const refused = (async (input: string | URL | Request, init: RequestInit = {}) => {
      if (init.method === 'POST') throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
      return host.fetch(input, init);
    }) as typeof fetch;
    const { agents } = site(host, store, { fetch: refused });
    await expect((await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('could not be reached');
    expect(store.listAgentRuns()).toEqual([]);
    expect(host.calls.filter((c) => c.path.endsWith('/api/sessions'))).toEqual([]);
    await agents.stop!();
    store.close();
  });

  it('stays recorded when its end is not confirmed, and is looked after until it is', async () => {
    const host = fakeHost();
    host.cancelOnStop = false;
    host.answer = () => new Promise<RunEnd>(() => undefined);
    const store = openStore({ path: ':memory:' });
    const { agents } = site(host, store, { client: { settleMs: 40 } });
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    const givenUp = new AbortController();
    const asked = client.chat({ ...CHAT, signal: givenUp.signal }).catch(() => undefined);
    await moment();
    givenUp.abort();
    await asked;
    await expect(client.chat(CHAT)).rejects.toBeInstanceOf(AgentBusyError); // it may still write to the agent's home
    const [run] = [...host.runs.values()];
    expect(store.listAgentRuns()).toMatchObject([{ runId: run!.id }]);
    expect(host.runStarts()).toHaveLength(1);

    run!.status = 'cancelled';
    for (let i = 0; i < 300 && store.listAgentRuns().length > 0; i++) await moment(10);
    expect(store.listAgentRuns()).toEqual([]);
    expect(host.deletedSessions).toEqual([run!.id]);
    await agents.stop!();
    store.close();
  });
});
