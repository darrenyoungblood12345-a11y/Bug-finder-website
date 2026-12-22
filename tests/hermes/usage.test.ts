import { describe, expect, it } from 'vitest';
import { createHermesAgentClient } from '../../src/hermes/client.ts';
import { GATEWAY, SHARED_KEY, fakeTime, json } from './helpers.ts';

const AGENT = 'bfp-0123456789abcdef01234567';

/** An agent host whose one run completes at once, with whatever `usage` the test gives its status. */
function clientReporting(usage: unknown) {
  const time = fakeTime();
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST' && url.endsWith('/v1/runs')) return json({ run_id: 'run_usage0001', status: 'started' }, 202);
    if (init?.method === 'GET' && url.endsWith('/v1/runs/run_usage0001')) return json({ object: 'hermes.run', run_id: 'run_usage0001', status: 'completed', output: 'An answer.', ...(usage === undefined ? {} : { usage }) });
    return json({ deleted: true });
  }) as typeof globalThis.fetch;
  return createHermesAgentClient(
    { baseUrl: GATEWAY, agentName: AGENT, apiKey: SHARED_KEY, contextTokens: 1_048_576, maxOutputTokens: 4096, timeoutMs: 60_000 },
    { fetch, sleep: time.sleep, now: time.now },
  );
}

const ask = (usage: unknown) => clientReporting(usage).chat({ system: 'rules', messages: [{ role: 'user', content: 'question' }] });

describe("Hermes agent client: a run's token counts", () => {
  it('passes on what the agent host counted over the whole run', async () => {
    expect((await ask({ input_tokens: 1800, output_tokens: 240, total_tokens: 2040 })).usage).toEqual({ promptTokens: 1800, completionTokens: 240, totalTokens: 2040 });
  });

  it('leaves the total out when the host sent none (or zero), so that it is added up from the two counts', async () => {
    expect((await ask({ input_tokens: 10, output_tokens: 5 })).usage).toEqual({ promptTokens: 10, completionTokens: 5 });
    expect((await ask({ input_tokens: 10, output_tokens: 5, total_tokens: 0 })).usage).toEqual({ promptTokens: 10, completionTokens: 5 });
  });

  it('reads zeros, which Hermes sends when it could not tell, as no counts', async () => {
    expect((await ask({ input_tokens: 0, output_tokens: 0, total_tokens: 0 })).usage).toBeNull();
  });

  it('gives the answer all the same when the counts are missing or cannot be believed', async () => {
    for (const usage of [undefined, null, 'many', { input_tokens: -1, output_tokens: 5 }, { input_tokens: 1.5, output_tokens: 5 }, { input_tokens: 5 }, { input_tokens: 1e15, output_tokens: 5 }, []]) {
      const reply = await ask(usage);
      expect(reply.content, JSON.stringify(usage)).toBe('An answer.');
      expect(reply.usage, JSON.stringify(usage)).toBeNull();
    }
  });
});
