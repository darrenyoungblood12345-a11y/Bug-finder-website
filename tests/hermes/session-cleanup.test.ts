import { describe, expect, it } from 'vitest';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import { createHermesAgentClient } from '../../src/hermes/client.ts';
import { CHAT, GATEWAY, SHARED_KEY, fakeHost, fakeTime, json } from './helpers.ts';
import type { FakeHost } from './helpers.ts';

const AGENT = 'bf-0123456789abcdef01234567';

/** A client on the stand-in host, with the session DELETE answered by `deleteStatus` until it says null. */
function setup(deleteStatus: (attempt: number) => number | 'throw' | null) {
  const host = fakeHost();
  host.homes.add(AGENT);
  host.served.add(AGENT);
  const time = fakeTime();
  const warnings: string[] = [];
  const deletes: string[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (init.method === 'DELETE' && url.includes('/api/sessions/')) {
      deletes.push(url);
      const answer = deleteStatus(deletes.length);
      if (answer === 'throw') throw new TypeError('fetch failed');
      if (answer !== null) return json({ error: 'unavailable' }, answer);
    }
    return host.fetch(input, init);
  }) as typeof globalThis.fetch;
  const client = createHermesAgentClient(
    { baseUrl: GATEWAY, agentName: AGENT, apiKey: SHARED_KEY, contextTokens: 1_048_576, maxOutputTokens: null, timeoutMs: 3_600_000 },
    { fetch, sleep: time.sleep, now: time.now, settleMs: 10_000, logger: { warn: (m) => warnings.push(m) } },
  );
  return { host, client, warnings, deletes };
}

const SECRET_QUESTION = 'private-question-text';

describe('Hermes session cleanup', () => {
  it('tries a failed delete again and is quiet once it is confirmed', async () => {
    const { host, client, warnings, deletes } = setup((attempt) => (attempt === 1 ? 503 : null));
    const reply = await client.chat({ system: 'rules', messages: [{ role: 'user', content: SECRET_QUESTION }] });
    await client.cleanupDone(); // the delete runs after the answer is returned
    expect(reply.content).toBe(`answer from ${AGENT}`);
    expect(deletes).toHaveLength(2);
    expect(host.deletedSessions).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('stops after a bounded number of tries and leaves a log line without the prompt or the answer', async () => {
    const { client, warnings, deletes } = setup(() => 503);
    const reply = await client.chat({ system: 'rules', messages: [{ role: 'user', content: SECRET_QUESTION }] });
    await client.cleanupDone(); // the delete runs after the answer is returned
    expect(reply.content).toBe(`answer from ${AGENT}`);
    expect(deletes).toHaveLength(3);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/session run_test\d+ could not be confirmed deleted \(status 503\)/);
    expect(warnings[0]).toContain(AGENT);
    expect(warnings[0]).not.toContain(SECRET_QUESTION);
    expect(warnings[0]).not.toContain('answer from');
  });

  it('treats an unreachable gateway like a failed delete', async () => {
    const { client, warnings, deletes } = setup(() => 'throw');
    await client.chat(CHAT);
    await client.cleanupDone();
    expect(deletes).toHaveLength(3);
    expect(warnings[0]).toMatch(/could not be confirmed deleted \(no answer\)/);
  });

  it('counts "no such session" as deleted', async () => {
    const { client, warnings, deletes } = setup(() => 404);
    await client.chat(CHAT);
    await client.cleanupDone();
    expect(deletes).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('removes the session when polling finds the run gone', async () => {
    const { host, client } = setup(() => null);
    host.answer = () => new Promise(() => undefined);
    const forgetRuns = (h: FakeHost) => {
      // The host restarts: it forgets its runs, but a session store would survive.
      setTimeout(() => h.runs.clear(), 5);
    };
    forgetRuns(host);
    await expect(client.chat(CHAT)).rejects.toThrow(InferenceUnavailableError);
    await client.cleanupDone();
    expect(host.deletedSessions).toEqual(['run_test0001']);
  });
});
