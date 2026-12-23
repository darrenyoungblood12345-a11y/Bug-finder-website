import { describe, expect, it } from 'vitest';
import { createHermesAgents } from '../../src/hermes/agents.ts';
import { agentNameFor, personalAgentNameFor } from '../../src/hermes/names.ts';
import { MANAGER, MODEL_LIMITS, fakeHost, hermesConfig } from './helpers.ts';
import type { FakeHost } from './helpers.ts';

const NAME = agentNameFor('usr_alice', 'prj_shop');

/** The stand-in host, with every request answered after `delayMs` (null: never), unless its signal ends first. */
function slow(host: FakeHost, delayMs: number | null): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    await new Promise<void>((resolve, reject) => {
      const signal = init.signal;
      const fail = () => reject(new DOMException('The operation timed out.', 'TimeoutError'));
      if (signal?.aborted) return fail();
      signal?.addEventListener('abort', fail, { once: true });
      if (delayMs !== null) setTimeout(resolve, delayMs);
    });
    return host.fetch(input, init);
  }) as typeof fetch;
}

function directory(fetch: typeof globalThis.fetch, checkTimeoutMs: number) {
  return createHermesAgents({ hermes: hermesConfig(), model: MODEL_LIMITS, fetch, sleep: async () => undefined, checkTimeoutMs });
}

describe('agent readiness time bound', () => {
  it('runs the gateway and manager checks side by side', async () => {
    const host = fakeHost();
    host.homes.add(NAME);
    host.served.add(NAME);
    // Each call takes 150 ms; one after another they would need 450 ms, past the 300 ms bound.
    const agents = directory(slow(host, 150), 300);
    const started = Date.now();
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'unchecked' });
    expect(Date.now() - started).toBeLessThan(290);
  });

  it('gives up on a stuck host after one overall deadline and reports the agent as unavailable', async () => {
    const host = fakeHost();
    const agents = directory(slow(host, null), 200);
    const started = Date.now();
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: false, agent: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(600);
  });

  it('is bounded even when a response never ends and ignores its signal', async () => {
    const hang = (async () => new Promise<Response>(() => undefined)) as typeof fetch;
    const agents = directory(hang, 200);
    const started = Date.now();
    expect((await agents.readiness!('usr_alice', 'prj_shop')).agent).toBe('unavailable');
    expect(Date.now() - started).toBeLessThan(600);
  });

  it('holds for a personal agent too, whichever side of the host is stuck', async () => {
    const stuck = async (fetch: typeof globalThis.fetch) => {
      const started = Date.now();
      const answer = await directory(fetch, 200).personalReadiness!('usr_alice');
      expect(Date.now() - started).toBeLessThan(600);
      return answer;
    };
    expect(await stuck(slow(fakeHost(), null))).toEqual({ gateway: false, agent: 'unavailable' });

    // The gateway answers, with and without the agent, but the manager never does.
    for (const exists of [false, true]) {
      const host = fakeHost();
      if (exists) {
        host.homes.add(personalAgentNameFor('usr_alice'));
        host.served.add(personalAgentNameFor('usr_alice'));
      }
      const hang = (async (input: string | URL | Request, init?: RequestInit) =>
        String(input).startsWith(MANAGER) ? new Promise<Response>(() => undefined) : host.fetch(input, init)) as typeof fetch;
      expect(await stuck(hang)).toEqual({ gateway: true, agent: 'unavailable' });
    }
  });
});
