import { describe, expect, it } from 'vitest';
import { InferenceUnavailableError, UnusableReplyError } from '../../src/core/errors.ts';
import { AgentRunAbandonedError, createHermesAgentClient } from '../../src/hermes/client.ts';
import { CHAT, GATEWAY, NO_REPLY, SHARED_KEY, fakeHost, fakeTime, json } from './helpers.ts';
import type { RunEnd } from './helpers.ts';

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

describe('Hermes agent client: the token counts of a run without an answer', () => {
  const COUNTS = { input_tokens: 1800, output_tokens: 240, total_tokens: 2040 };
  const USED = { promptTokens: 1800, completionTokens: 240, totalTokens: 2040 };

  function setup(options: { timeoutMs?: number } = {}) {
    const host = fakeHost();
    host.homes.add(AGENT);
    host.served.add(AGENT);
    const time = fakeTime();
    const client = createHermesAgentClient(
      { baseUrl: GATEWAY, agentName: AGENT, apiKey: SHARED_KEY, contextTokens: 1_048_576, maxOutputTokens: 4096, timeoutMs: options.timeoutMs ?? 3_600_000 },
      { fetch: host.fetch, sleep: time.sleep, now: time.now, settleMs: 3_600_000 },
    );
    return { host, failure: () => client.chat(CHAT).then(() => null, (e: unknown) => e) };
  }

  const ends: Array<[string, RunEnd]> = [
    ['cut short, with the notice after part of an answer', `The cookie is\n\n${NO_REPLY}`],
    ['only the notice', NO_REPLY],
    ['empty', ' \n'],
    ['a failure', { failed: 'HTTP 500 from the model server' }],
  ];
  for (const [name, end] of ends) {
    it(`come with the outage when the run ends as ${name}, and the text does not`, async () => {
      const { host, failure } = setup();
      host.answer = () => end;
      host.usage = COUNTS;
      const error = await failure();
      expect(error).toBeInstanceOf(UnusableReplyError);
      expect(error).toBeInstanceOf(InferenceUnavailableError);
      expect((error as UnusableReplyError).usage).toEqual(USED);
      expect(JSON.stringify({ ...(error as Error), message: (error as Error).message })).not.toMatch(/The cookie is|No reply|HTTP 500/);
    });
  }

  it('come with the outage when somebody else cancelled the run', async () => {
    const { host, failure } = setup();
    host.answer = () => new Promise<RunEnd>(() => undefined);
    host.usage = COUNTS;
    const pending = failure();
    while (host.runs.size === 0) await new Promise<void>((resolve) => setTimeout(resolve, 1));
    [...host.runs.values()][0]!.status = 'cancelled';
    expect((await pending) as UnusableReplyError).toMatchObject({ code: 'inference_unavailable', usage: USED });
  });

  it('are not made up: without usable counts it is a plain outage', async () => {
    for (const usage of [undefined, null, 'many', { input_tokens: 0, output_tokens: 0, total_tokens: 0 }]) {
      const { host, failure } = setup();
      host.answer = () => NO_REPLY;
      host.usage = usage;
      const error = await failure();
      expect(error, JSON.stringify(usage)).toBeInstanceOf(InferenceUnavailableError);
      expect(error, JSON.stringify(usage)).not.toBeInstanceOf(UnusableReplyError);
    }
  });

  it('are handed on later for a run that was given up on, when Hermes reports them at its end', async () => {
    const { host, failure } = setup();
    // The run completes while its status cannot be read, so it is given up without being seen to end.
    host.statusReadFails = 500;
    host.usage = COUNTS;
    const error = (await failure()) as AgentRunAbandonedError;
    expect(error).toBeInstanceOf(AgentRunAbandonedError);
    host.statusReadFails = null;
    expect(await error.settled).toEqual(USED);
  });

  it('stay unknown for a run that was stopped at the time limit and reported none', async () => {
    const { host, failure } = setup({ timeoutMs: 5000 });
    host.answer = () => new Promise<RunEnd>(() => undefined);
    const error = (await failure()) as AgentRunAbandonedError;
    expect(error).toBeInstanceOf(AgentRunAbandonedError);
    expect(await error.settled).toBeNull();
  });
});
