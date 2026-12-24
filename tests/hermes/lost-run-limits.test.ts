import { describe, expect, it } from 'vitest';
import { AgentBusyError } from '../../src/core/errors.ts';
import type { AgentRun } from '../../src/core/ports.ts';
import { openStore } from '../../src/db/index.ts';
import { createHermesAgents } from '../../src/hermes/agents.ts';
import { createHermesAgentClient } from '../../src/hermes/client.ts';
import { agentNameFor } from '../../src/hermes/names.ts';
import { CHAT, GATEWAY, MODEL_LIMITS, SHARED_KEY, fakeHost, hermesConfig } from './helpers.ts';
import type { FakeHost } from './helpers.ts';

// Regression: looking for a run whose id was never learned asked after every stored session of the
// agent, five seconds each at most, and looked at the clock only after the last of them. A question
// did that when its turn had come, so everybody else waited for the model meanwhile.

const ALICE = agentNameFor('usr_alice', 'prj_shop');
const moment = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The host, but `slow` requests take `ms`, or until they are cut off. */
function slowly(host: FakeHost, slow: (method: string, url: string) => boolean, ms: number): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (slow(init.method ?? 'GET', String(input))) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal!.reason);
        });
      });
    }
    return host.fetch(input, init);
  }) as typeof fetch;
}

function setup(fetch: (host: FakeHost) => typeof globalThis.fetch, options: { settleMs?: number } = {}) {
  const host = fakeHost();
  host.homes.add(ALICE);
  host.served.add(ALICE);
  const ended: string[] = [];
  const warnings: string[] = [];
  const client = createHermesAgentClient(
    { baseUrl: GATEWAY, agentName: ALICE, apiKey: SHARED_KEY, ...MODEL_LIMITS },
    { fetch: fetch(host), settleMs: options.settleMs ?? 50, runs: { beginAgentRun: () => 'x', setAgentRunId: () => undefined, endAgentRun: (id) => void ended.push(id) }, logger: { warn: (m) => warnings.push(m) } },
  );
  const lost = (runId: string | null): AgentRun => ({ id: 'agr_1', agentName: ALICE, runId, owner: null, startedAt: new Date(Date.now() - 60_000).toISOString() });
  return { host, client, ended, warnings, lost };
}

async function timed<T>(work: Promise<T>): Promise<{ result: T; ms: number }> {
  const started = performance.now();
  const result = await work;
  return { result, ms: performance.now() - started };
}

describe('cleaning up a lost run takes no longer than it is given', () => {
  it('with more stored sessions than there is time to ask after, which later tries do not ask after again', async () => {
    const { host, client, ended, lost } = setup((h) => slowly(h, (_m, url) => url.includes('/v1/runs/'), 10));
    for (let i = 0; i < 60; i++) host.storedSessions.push({ agent: ALICE, id: `20261222_1015${String(i).padStart(2, '0')}_by_hand` });
    host.runs.set('run_lost0001', { id: 'run_lost0001', agent: ALICE, body: {}, status: 'running', stopRequested: false });
    host.storedSessions.push({ agent: ALICE, id: 'run_lost0001' });
    const byHand = new Set<string>();
    let tries = 0;
    for (let over = false; !over; tries++) {
      expect(tries).toBeLessThan(40);
      const { result, ms } = await timed(client.cleanUp(lost(null), { within: 150, byHand, others: () => new Set() }));
      expect(ms).toBeLessThan(3000);
      over = result;
    }
    expect(tries).toBeGreaterThan(1);
    expect(ended).toEqual(['agr_1']);
    expect(host.runs.get('run_lost0001')!.status).toBe('cancelled');
    const asked = host.calls.map((c) => c.path).filter((path) => path.includes('_by_hand'));
    expect(asked).toHaveLength(60);
  });

  it.each([
    ['the list of sessions', (_m: string, url: string) => url.includes('/api/sessions?')],
    ['the state of a run', (m: string, url: string) => m === 'GET' && url.includes('/v1/runs/')],
    ['stopping a run', (m: string) => m === 'POST'],
    ['deleting a session', (m: string) => m === 'DELETE'],
  ])('when the host never answers: %s', async (_name, slow) => {
    for (const runId of ['run_lost0001', null]) {
      const { host, client, ended, warnings, lost } = setup((h) => slowly(h, slow, 60_000));
      host.runs.set('run_lost0001', { id: 'run_lost0001', agent: ALICE, body: {}, status: 'running', stopRequested: false });
      if (runId !== null && slow('GET', '/api/sessions?')) continue; // not asked for
      const { result, ms } = await timed(client.cleanUp(lost(runId), { within: 200, others: () => new Set() }));
      expect(ms).toBeLessThan(3000);
      expect(result).toBe(false);
      // Still recorded, so somebody goes on with it, and the operator is not told to.
      expect(ended).toEqual([]);
      expect(warnings.join('\n')).not.toContain('by hand');
    }
  });

  it('looks once, and waits for nothing, for a run that is too old to be going', async () => {
    const { host, client, lost } = setup((h) => h.fetch);
    host.cancelOnStop = false;
    host.runs.set('run_lost0001', { id: 'run_lost0001', agent: ALICE, body: {}, status: 'running', stopRequested: false });
    expect(await client.cleanUp(lost('run_lost0001'), { within: 60_000, once: true, others: () => new Set() })).toBe(false);
    expect(host.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
    host.runs.get('run_lost0001')!.status = 'cancelled';
    expect(await client.cleanUp(lost('run_lost0001'), { within: 60_000, once: true, others: () => new Set() })).toBe(true);
  });
});

describe('a question to an agent with a lost run', () => {
  /** Alice's agent has a lost run, and nothing that is asked about it gets an answer. */
  async function hanging(settleMs: number) {
    const host = fakeHost();
    host.homes.add(ALICE);
    host.served.add(ALICE);
    const store = openStore({ path: ':memory:' });
    const fetch = slowly(host, (_m, url) => url.includes(ALICE) && url.includes('/api/sessions?'), 60_000);
    const agents = createHermesAgents({ hermes: hermesConfig(), model: MODEL_LIMITS, fetch, runs: store, client: { settleMs } });
    store.beginAgentRun(ALICE);
    const alice = await agents.clientFor('usr_alice', 'prj_shop');
    const ask = () => alice.chat(CHAT).then(() => 'answered', (error: unknown) => (error instanceof AgentBusyError ? 'busy' : String(error)));
    return { host, store, agents, ask };
  }

  it('keeps nobody else waiting', async () => {
    const { host, store, agents, ask } = await hanging(120_000);
    let over = false;
    const asked = ask().then(() => (over = true));
    await moment(5);
    const bob = await agents.clientFor('usr_bob', 'prj_app');
    expect((await bob.chat(CHAT)).content).toContain('answer from');
    // Bob has his answer while the lost run is still being looked for.
    expect(over).toBe(false);
    expect(host.calls.some((c) => c.path.includes(ALICE) && c.path.endsWith('/v1/models'))).toBe(false);
    await agents.stop!();
    await asked;
    store.close();
  });

  it('is turned away when the host does not answer in time', async () => {
    const { host, store, agents, ask } = await hanging(300);
    const { result, ms } = await timed(ask());
    expect(result).toBe('busy');
    expect(ms).toBeLessThan(5000);
    expect(host.runStarts()).toHaveLength(0);
    await agents.stop!();
    store.close();
  });

  it('asks once the lost run is over, and lets the next question to the same agent wait for its own turn', async () => {
    const host = fakeHost();
    host.homes.add(ALICE);
    host.served.add(ALICE);
    host.cancelOnStop = false;
    const store = openStore({ path: ':memory:' });
    const agents = createHermesAgents({ hermes: hermesConfig(), model: MODEL_LIMITS, fetch: host.fetch, runs: store, client: { settleMs: 10_000 } });
    host.runs.set('run_lost0001', { id: 'run_lost0001', agent: ALICE, body: {}, status: 'running', stopRequested: false });
    store.setAgentRunId(store.beginAgentRun(ALICE), 'run_lost0001');
    const alice = await agents.clientFor('usr_alice', 'prj_shop');
    const asked = [alice.chat(CHAT), alice.chat(CHAT)];
    for (let i = 0; i < 200 && host.stops.length === 0; i++) await moment(5);
    expect(host.stops).toEqual(['run_lost0001']);
    expect(host.runStarts()).toHaveLength(0);
    host.runs.get('run_lost0001')!.status = 'cancelled';
    for (const answer of await Promise.all(asked)) expect(answer.content).toContain('answer from');
    expect(host.runStarts()).toHaveLength(2);
    expect(host.stops).toEqual(['run_lost0001']);
    await agents.stop!();
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });
});
