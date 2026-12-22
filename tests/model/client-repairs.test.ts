import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelConfig } from '../../src/config.ts';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import { createModelClient } from '../../src/model/client.ts';

function config(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    baseUrl: 'http://model.example.com/v1',
    apiKey: null,
    name: 'local-test-model',
    contextTokens: 1_048_576,
    maxOutputTokens: 4096,
    timeoutMs: 5000,
    ...overrides,
  };
}

const request = { system: 'system rules', messages: [{ role: 'user' as const, content: 'the repository source' }] };

function reply(usage: unknown) {
  const body: Record<string, unknown> = { model: 'local-test-model', choices: [{ message: { role: 'assistant', content: 'A good answer' } }] };
  if (usage !== undefined) body.usage = usage;
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('model client: redirects are never followed', () => {
  it('asks fetch to fail on redirects for chat and for the availability probe', async () => {
    const inits: RequestInit[] = [];
    const fn = (async (_input: string | URL | Request, init?: RequestInit) => {
      inits.push(init ?? {});
      return reply({ prompt_tokens: 1, completion_tokens: 1 });
    }) as typeof fetch;
    const client = createModelClient(config(), { fetch: fn });
    await client.chat(request);
    await client.available();
    expect(inits).toHaveLength(2);
    expect(inits.map((i) => i.redirect)).toEqual(['error', 'error']);
  });

  describe('with real local servers', () => {
    const servers: http.Server[] = [];
    afterEach(async () => {
      await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    });

    function listen(handler: http.RequestListener): Promise<string> {
      const server = http.createServer(handler);
      servers.push(server);
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
      });
    }

    it('does not re-send the prompt to the redirect target', async () => {
      const received: Array<{ method?: string; url?: string; body: string }> = [];
      const target = await listen((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          received.push({ method: req.method, url: req.url, body });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'answer from the other host' } }] }));
        });
      });
      const configured = await listen((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(307, { location: `${target}${req.url}` });
          res.end();
        });
      });

      const client = createModelClient(config({ baseUrl: `${configured}/v1` }));
      await expect(client.chat(request)).rejects.toBeInstanceOf(InferenceUnavailableError);
      expect(await client.available()).toBe(false);
      expect(received).toEqual([]);
    });
  });
});

describe('model client: usage is read leniently', () => {
  const odd: Array<[string, unknown]> = [
    ['negative counts', { prompt_tokens: -1, completion_tokens: 5 }],
    ['non-integer counts', { prompt_tokens: 1.5, completion_tokens: 2 }],
    ['a missing field', { prompt_tokens: 10 }],
    ['string counts', { prompt_tokens: '10', completion_tokens: '2' }],
    ['a non-object', 'lots'],
    ['null', null],
  ];
  for (const [label, usage] of odd) {
    it(`keeps the answer and reports usage as null for ${label}`, async () => {
      const client = createModelClient(config(), { fetch: (async () => reply(usage)) as typeof fetch });
      const result = await client.chat(request);
      expect(result.content).toBe('A good answer');
      expect(result.usage).toBeNull();
    });
  }

  it('still reads well-formed usage', async () => {
    const client = createModelClient(config(), { fetch: (async () => reply({ prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 })) as typeof fetch });
    expect((await client.chat(request)).usage).toEqual({ promptTokens: 12, completionTokens: 3, totalTokens: 15 });
  });

  const read = async (usage: unknown) => (await createModelClient(config(), { fetch: (async () => reply(usage)) as typeof fetch }).chat(request)).usage;

  it('reads cached and reasoning tokens when the server sends them', async () => {
    expect(
      await read({ prompt_tokens: 100, completion_tokens: 30, total_tokens: 130, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 12, other: 'x' } }),
    ).toEqual({ promptTokens: 100, completionTokens: 30, totalTokens: 130, cachedPromptTokens: 0, reasoningTokens: 12 });
  });

  it('leaves out a further count that is missing, malformed or contradicts the two main ones', async () => {
    const main = { promptTokens: 100, completionTokens: 30 };
    const sent = { prompt_tokens: 100, completion_tokens: 30 };
    expect(await read(sent)).toStrictEqual(main);
    expect(await read({ ...sent, total_tokens: '130', prompt_tokens_details: null, completion_tokens_details: 'none' })).toStrictEqual(main);
    expect(await read({ ...sent, total_tokens: 129, prompt_tokens_details: { cached_tokens: 101 }, completion_tokens_details: { reasoning_tokens: 31 } })).toStrictEqual(main);
    expect(await read({ ...sent, prompt_tokens_details: { cached_tokens: -1 }, completion_tokens_details: { reasoning_tokens: 1.5 } })).toStrictEqual(main);
  });

  it('reports usage as null when it is absent', async () => {
    const client = createModelClient(config(), { fetch: (async () => reply(undefined)) as typeof fetch });
    expect((await client.chat(request)).usage).toBeNull();
  });
});
