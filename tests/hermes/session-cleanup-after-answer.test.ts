import { describe, expect, it } from 'vitest';
import { createHermesAgents } from '../../src/hermes/agents.ts';
import { createHermesAgentClient } from '../../src/hermes/client.ts';
import { CHAT, GATEWAY, MODEL_LIMITS, SHARED_KEY, fakeHost, fakeTime, hermesConfig, json } from './helpers.ts';

const AGENT = 'bf-0123456789abcdef01234567';

/** The stand-in host, with each session DELETE held until `release` is called, then answered with `status`. */
function heldDeletes(status: number) {
  const host = fakeHost();
  host.homes.add(AGENT);
  host.served.add(AGENT);
  const waiting: Array<() => void> = [];
  const deletes: string[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (init.method === 'DELETE' && url.includes('/api/sessions/')) {
      deletes.push(url);
      await new Promise<void>((resolve) => waiting.push(resolve));
      return json({}, status);
    }
    return host.fetch(input, init);
  }) as typeof globalThis.fetch;
  const release = () => {
    for (const resolve of waiting.splice(0)) resolve();
  };
  return { host, fetch, deletes, release, waiting };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

describe('Hermes session cleanup after the answer', () => {
  it('returns the answer before the session delete has finished', async () => {
    const h = heldDeletes(200);
    const time = fakeTime();
    const client = createHermesAgentClient(
      { baseUrl: GATEWAY, agentName: AGENT, apiKey: SHARED_KEY, contextTokens: 1_048_576, maxOutputTokens: null, timeoutMs: 3_600_000 },
      { fetch: h.fetch, sleep: time.sleep, now: time.now },
    );
    const reply = await client.chat(CHAT);
    expect(reply.content).toBe(`answer from ${AGENT}`);
    expect(h.deletes).toHaveLength(1);
    expect(h.host.deletedSessions).toHaveLength(0); // still held
    h.release();
    await client.cleanupDone();
  });

  it('still warns the operator when the delete fails after the answer, and never rejects', async () => {
    const h = heldDeletes(503);
    const time = fakeTime();
    const warnings: string[] = [];
    let throwOnWarn = false;
    const client = createHermesAgentClient(
      { baseUrl: GATEWAY, agentName: AGENT, apiKey: SHARED_KEY, contextTokens: 1_048_576, maxOutputTokens: null, timeoutMs: 3_600_000 },
      {
        fetch: h.fetch,
        sleep: time.sleep,
        now: time.now,
        logger: {
          warn: (m) => {
            warnings.push(m);
            if (throwOnWarn) throw new Error('the log is gone');
          },
        },
      },
    );
    await client.chat(CHAT);
    expect(warnings).toEqual([]);
    for (let i = 0; i < 3; i++) {
      while (h.waiting.length === 0) await tick();
      h.release();
    }
    await client.cleanupDone();
    expect(h.deletes).toHaveLength(3);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/could not be confirmed deleted \(status 503\)/);

    // A logger that throws must not turn the background cleanup into an unhandled rejection.
    throwOnWarn = true;
    await client.chat(CHAT);
    for (let i = 0; i < 3; i++) {
      while (h.waiting.length === 0) await tick();
      h.release();
    }
    await expect(client.cleanupDone()).resolves.toBeUndefined();
  });

  it("holds the agent's next question until the delete has finished", async () => {
    const h = heldDeletes(200);
    const time = fakeTime();
    const agents = createHermesAgents({
      hermes: hermesConfig(),
      model: MODEL_LIMITS,
      fetch: h.fetch,
      sleep: async () => undefined,
      client: { sleep: time.sleep, now: time.now },
    });
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    const first = await client.chat(CHAT); // answered while its delete is still held
    expect(first.content).toContain('answer from');
    const starts = h.host.runStarts().length;
    const second = client.chat(CHAT);
    await tick();
    await tick();
    expect(h.host.runStarts()).toHaveLength(starts); // not started while the delete runs
    h.release();
    while (h.waiting.length === 0) await tick();
    expect(h.host.runStarts()).toHaveLength(starts + 1);
    h.release();
    expect((await second).content).toContain('answer from');
  });
});
