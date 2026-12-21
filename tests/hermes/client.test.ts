import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import { AgentHttpError, AgentRunAbandonedError, HERMES_MAX_REQUEST_BYTES, HERMES_PROMPT_RESERVE_TOKENS, createHermesAgentClient } from '../../src/hermes/client.ts';
import { CHAT, GATEWAY, NO_REPLY, SHARED_KEY, fakeHost, fakeTime, json } from './helpers.ts';
import type { FakeHost, RunEnd } from './helpers.ts';

const AGENT = 'bf-0123456789abcdef01234567';

function setup(options: { timeoutMs?: number; contextTokens?: number; settleMs?: number } = {}) {
  const host = fakeHost();
  host.homes.add(AGENT);
  host.served.add(AGENT);
  const time = fakeTime();
  const warnings: string[] = [];
  const client = createHermesAgentClient(
    { baseUrl: GATEWAY, agentName: AGENT, apiKey: SHARED_KEY, contextTokens: options.contextTokens ?? 1_048_576, maxOutputTokens: 4096, timeoutMs: options.timeoutMs ?? 3_600_000 },
    { fetch: host.fetch, sleep: time.sleep, now: time.now, settleMs: options.settleMs ?? 10_000, logger: { warn: (m) => warnings.push(m) } },
  );
  return { host, client, time, warnings };
}

/** An answer that stays pending until the test lets it go. */
function held(host: FakeHost) {
  let release: (end: RunEnd) => void = () => undefined;
  host.answer = () => new Promise<RunEnd>((resolve) => (release = resolve));
  return (end: RunEnd) => release(end);
}

const moment = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('Hermes agent client: a question is one run', () => {
  it("starts a run on the agent's own route with the key, the site's rules as instructions, and the turns as they are", async () => {
    const { host, client } = setup();
    host.answer = () => 'Two runs. [run_abc12345]';
    const reply = await client.chat({ system: 'site rules', messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'now' }] });

    expect(reply).toEqual({ content: 'Two runs. [run_abc12345]', model: AGENT, usage: null });
    const [start] = host.runStarts();
    expect(host.runStarts()).toHaveLength(1);
    expect(start!.url).toBe(`${GATEWAY}/p/${AGENT}/v1/runs`);
    expect(start!.body).toEqual({
      model: AGENT,
      instructions: 'site rules',
      input: [
        { role: 'user', content: 'earlier' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'now' },
      ],
    });
    // No session is named, so Hermes gives every run a session of its own and the agent
    // starts from its current memory each time.
    expect(start!.body.session_id).toBeUndefined();
    // Every request is authenticated, stays on this agent's routes, and follows no redirect.
    expect(host.calls.length).toBeGreaterThanOrEqual(3);
    for (const call of host.calls) {
      expect(call.authorization).toBe(`Bearer ${SHARED_KEY}`);
      expect(call.redirect).toBe('error');
      expect(call.url.startsWith(`${GATEWAY}/p/${AGENT}/`)).toBe(true);
    }
  });

  it('waits for the run to end and then removes what Hermes stored of it', async () => {
    const { host, client } = setup();
    const release = held(host);
    const pending = client.chat(CHAT);
    await moment();
    const [run] = [...host.runs.values()];
    expect(run!.status).toBe('running');
    expect(host.deletedSessions).toEqual([]);
    release('a late answer');
    expect((await pending).content).toBe('a late answer');
    await client.cleanupDone(); // the delete runs after the answer is returned
    expect(host.deletedSessions).toEqual([run!.id]);
    expect(host.stops).toEqual([]);
  });

  it("keeps room in the context for Hermes' own instructions and the agent's memory", () => {
    expect(setup().client.describe()).toEqual({ configured: true, model: 'Hermes agent', contextTokens: 1_048_576 - HERMES_PROMPT_RESERVE_TOKENS, maxOutputTokens: 4096, replyReserveTokens: 4096 });
    expect(setup({ contextTokens: 5000 }).client.describe().contextTokens).toBe(4096);
  });

  it("does not send a request larger than the agent host's limit", async () => {
    const { host, client } = setup();
    const big = 'é'.repeat(HERMES_MAX_REQUEST_BYTES / 2); // two bytes each
    await expect(client.chat({ system: 'rules', messages: [{ role: 'user', content: big }] })).rejects.toThrow('too large');
    expect(host.calls).toHaveLength(0);
    await expect(client.chat({ system: 'rules', messages: [{ role: 'user', content: 'x'.repeat(4_000_000) }] })).resolves.toMatchObject({ content: `answer from ${AGENT}` });
  });
});

describe('Hermes agent client: anything but a real answer is an outage', () => {
  it('never shows the "No reply" text that Hermes writes in place of an answer', async () => {
    const { host, client } = setup();
    host.answer = () => NO_REPLY;
    const error = await client.chat(CHAT).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InferenceUnavailableError);
    expect((error as Error).message).not.toContain('No reply');
    expect((error as Error).message).not.toContain('continue');
    // The run did end, so there is nothing left to stop, and its stored copy is removed.
    expect(error).not.toBeInstanceOf(AgentRunAbandonedError);
    await client.cleanupDone();
    expect(host.deletedSessions).toHaveLength(1);
    expect(host.stops).toEqual([]);
  });

  it('treats a failed run as an outage and does not pass its error text on', async () => {
    const { host, client } = setup();
    host.answer = () => ({ failed: 'HTTP 401: Invalid API key provided: sk-example-not-real' });
    const error = await client.chat(CHAT).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InferenceUnavailableError);
    expect((error as Error).message).not.toMatch(/401|sk-example/);
    await client.cleanupDone();
    expect(host.deletedSessions).toHaveLength(1);
  });

  const empties: Array<[string, RunEnd]> = [
    ['empty', ''],
    ['only white space', '  \n'],
    ['the "No reply" text after white space', `\n ${NO_REPLY}`],
    ['the "No reply" text after part of an answer', `The cookie is\n\n${NO_REPLY}`],
  ];
  for (const [name, end] of empties) {
    it(`when the answer is ${name}`, async () => {
      const { host, client } = setup();
      host.answer = () => end;
      await expect(client.chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    });
  }

  it('reports the status of a refusal, so the caller can tell "no such agent" from other failures', async () => {
    for (const status of [401, 404, 413, 429, 500, 503]) {
      const fn = (async () => json({ error: 'nope' }, status)) as typeof fetch;
      const client = createHermesAgentClient({ baseUrl: GATEWAY, agentName: AGENT, apiKey: SHARED_KEY, contextTokens: 100_000, maxOutputTokens: 1000, timeoutMs: 5000 }, { fetch: fn });
      const error = await client.chat(CHAT).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AgentHttpError);
      expect(error).toBeInstanceOf(InferenceUnavailableError);
      expect((error as AgentHttpError).status).toBe(status);
    }
  });

  it('is an outage when the host cannot be reached or answers the start of a run with nonsense', async () => {
    const { host, client } = setup();
    host.gatewayUp = false;
    await expect(client.chat(CHAT)).rejects.toThrow('could not be reached');

    for (const body of ['<html>bad gateway</html>', '{}', '{"run_id": 7}', '{"run_id": "../../x"}']) {
      const fn = (async () => new Response(body, { status: 202 })) as typeof fetch;
      const odd = createHermesAgentClient({ baseUrl: GATEWAY, agentName: AGENT, apiKey: SHARED_KEY, contextTokens: 100_000, maxOutputTokens: 1000, timeoutMs: 5000 }, { fetch: fn });
      await expect(odd.chat(CHAT)).rejects.toThrow('could not be read');
    }
  });

  it('is an outage when the host forgets the run (for example after a restart)', async () => {
    const { host, client } = setup();
    held(host);
    const pending = client.chat(CHAT).catch((e: unknown) => e);
    await moment();
    host.runs.clear();
    const error = await pending;
    expect(error).toBeInstanceOf(InferenceUnavailableError);
    expect(error).not.toBeInstanceOf(AgentRunAbandonedError);
  });
});

describe('Hermes agent client: giving up on a run stops it', () => {
  it('stops a run that takes too long, and says when Hermes has really ended it', async () => {
    const { host, client } = setup({ timeoutMs: 5000, settleMs: 3_600_000 });
    host.cancelOnStop = false; // Hermes needs a moment to wind the run down
    const release = held(host);
    const error = (await client.chat(CHAT).catch((e: unknown) => e)) as AgentRunAbandonedError;
    expect(error).toBeInstanceOf(AgentRunAbandonedError);
    expect(error).toBeInstanceOf(InferenceUnavailableError);
    expect(error.message).toBe('The agent did not answer in time');
    const [run] = [...host.runs.values()];
    await moment();
    expect(host.stops).toEqual([run!.id]);

    let settled = false;
    void error.settled.then(() => (settled = true));
    await moment(30);
    expect(settled).toBe(false); // still winding down: the agent must not be used yet
    expect(host.deletedSessions).toEqual([]);

    release('too late to matter');
    await error.settled;
    expect(run!.status).toBe('cancelled');
    expect(host.deletedSessions).toEqual([run!.id]);
  });

  it('stops the run when the caller gives up', async () => {
    const { host, client } = setup({ timeoutMs: 3_600_000 });
    held(host);
    const controller = new AbortController();
    const pending = client.chat({ ...CHAT, signal: controller.signal }).catch((e: unknown) => e);
    await moment();
    controller.abort();
    const error = (await pending) as AgentRunAbandonedError;
    expect(error).toBeInstanceOf(AgentRunAbandonedError);
    expect(error.message).toContain('cancelled');
    await error.settled;
    expect(host.stops).toHaveLength(1);
    expect([...host.runs.values()][0]!.status).toBe('cancelled');
  });

  it('does not start a run at all for a caller that has already given up', async () => {
    const { host, client } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(client.chat({ ...CHAT, signal: controller.signal })).rejects.toThrow('cancelled');
    expect(host.calls).toHaveLength(0);
  });

  it('gives up, and tries to stop the run, when its status can no longer be read', async () => {
    const { host, client } = setup({ timeoutMs: 3_600_000, settleMs: 3_600_000 });
    held(host);
    host.statusReadFails = 500;
    const error = (await client.chat(CHAT).catch((e: unknown) => e)) as AgentRunAbandonedError;
    expect(error).toBeInstanceOf(AgentRunAbandonedError);
    expect(error.message).toContain('no longer be reached');
    host.statusReadFails = null; // the stop went through; the status is readable again
    await error.settled;
    expect(host.stops).toHaveLength(1);
  });

  it('stops watching after a while when Hermes never confirms the end, and says so in the log', async () => {
    const { host, client, warnings } = setup({ timeoutMs: 1000, settleMs: 3000 });
    host.cancelOnStop = false;
    held(host); // never released
    const error = (await client.chat(CHAT).catch((e: unknown) => e)) as AgentRunAbandonedError;
    await error.settled;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('did not confirm');
  });

  it('stops a run that asks for an approval instead of answering one', async () => {
    const { host, client } = setup({ timeoutMs: 3_600_000 });
    held(host);
    const pending = client.chat(CHAT).catch((e: unknown) => e);
    await moment();
    [...host.runs.values()][0]!.status = 'waiting_for_approval';
    const error = (await pending) as AgentRunAbandonedError;
    expect(error).toBeInstanceOf(AgentRunAbandonedError);
    expect(error.message).toContain('approval');
    expect(host.calls.some((c) => c.path.endsWith('/approval'))).toBe(false);
    expect(host.stops).toHaveLength(1);
  });
});

describe('Hermes agent client: availability', () => {
  it("asks the agent's own models route and never throws", async () => {
    const { host, client } = setup();
    expect(await client.available()).toBe(true);
    expect(host.calls[0]!.url).toBe(`${GATEWAY}/p/${AGENT}/v1/models`);
    host.served.delete(AGENT);
    expect(await client.available()).toBe(false);
    host.gatewayUp = false;
    expect(await client.available()).toBe(false);
  });
});

describe('Hermes agent client: against a real local server', () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });
  function listen(handler: http.RequestListener): Promise<string> {
    const server = http.createServer(handler);
    servers.push(server);
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  }

  it('does not follow a redirect, so the prompt and the key go to the configured host only', async () => {
    const received: string[] = [];
    const elsewhere = await listen((req, res) => {
      received.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`);
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ run_id: 'run_elsewhere', status: 'started' }));
    });
    const gateway = await listen((req, res) => {
      res.writeHead(307, { location: `${elsewhere}${req.url}` });
      res.end();
    });
    const real = createHermesAgentClient({ baseUrl: gateway, agentName: AGENT, apiKey: SHARED_KEY, contextTokens: 100_000, maxOutputTokens: 1000, timeoutMs: 5000 });
    await expect(real.chat(CHAT)).rejects.toBeInstanceOf(InferenceUnavailableError);
    expect(await real.available()).toBe(false);
    expect(received).toEqual([]);
  });
});
