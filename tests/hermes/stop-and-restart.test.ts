import { describe, expect, it } from 'vitest';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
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
    expect(warnings.join('\n')).toContain('while it was starting a run');
    await agents.stop!();
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });
});
