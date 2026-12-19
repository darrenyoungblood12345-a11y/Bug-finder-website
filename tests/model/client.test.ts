import { describe, expect, it } from 'vitest';
import type { ModelConfig } from '../../src/config.ts';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import { createModelClient } from '../../src/model/client.ts';

const FAKE_KEY = 'fake-test-key-not-real-0000';
const PROMPT_SECRET = 'question-text-that-must-not-leak';

function config(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    baseUrl: 'http://model.example.com/v1',
    apiKey: FAKE_KEY,
    name: 'local-test-model',
    contextTokens: 1_048_576,
    maxOutputTokens: 4096,
    timeoutMs: 5000,
    ...overrides,
  };
}

interface Captured {
  url: string;
  init: RequestInit;
}

function okBody(content = 'An answer [run_abcdefgh]') {
  return {
    model: 'local-test-model',
    choices: [{ message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 120, completion_tokens: 8 },
  };
}

function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Captured[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return respond(url, init ?? {});
  }) as typeof fetch;
  return { fn, calls };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function expectOutage(promise: Promise<unknown>): Promise<InferenceUnavailableError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(InferenceUnavailableError);
    const message = (error as Error).message;
    expect(message).not.toContain(FAKE_KEY);
    expect(message).not.toContain(PROMPT_SECRET);
    return error as InferenceUnavailableError;
  }
  throw new Error('expected an InferenceUnavailableError');
}

const request = { system: 'system rules', messages: [{ role: 'user' as const, content: PROMPT_SECRET }] };

describe('model client', () => {
  it('posts an OpenAI-compatible chat request', async () => {
    const { fn, calls } = fakeFetch(() => json(okBody()));
    const client = createModelClient(config(), { fetch: fn });
    const reply = await client.chat({ ...request, maxOutputTokens: 300 });

    expect(reply).toEqual({ content: 'An answer [run_abcdefgh]', model: 'local-test-model', usage: { promptTokens: 120, completionTokens: 8 }, truncated: false });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe('http://model.example.com/v1/chat/completions');
    expect(call.init.method).toBe('POST');
    const headers = call.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(headers['content-type']).toBe('application/json');
    const body = JSON.parse(String(call.init.body));
    expect(body).toEqual({
      model: 'local-test-model',
      messages: [
        { role: 'system', content: 'system rules' },
        { role: 'user', content: PROMPT_SECRET },
      ],
      max_tokens: 300,
      temperature: 0.2,
      stream: false,
    });
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('asks for a JSON object in json mode and passes temperature', async () => {
    const { fn, calls } = fakeFetch(() => json(okBody('{}')));
    const client = createModelClient(config(), { fetch: fn });
    await client.chat({ ...request, json: true, temperature: 0 });
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.temperature).toBe(0);
    expect(body.max_tokens).toBe(4096);
  });

  it('sends no Authorization header without a key', async () => {
    const { fn, calls } = fakeFetch(() => json(okBody()));
    const client = createModelClient(config({ apiKey: null }), { fetch: fn });
    await client.chat(request);
    await client.available();
    for (const call of calls) {
      const headers = call.init.headers as Record<string, string>;
      expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('authorization');
    }
  });

  it('tolerates a reply without usage', async () => {
    const { fn } = fakeFetch(() => json({ choices: [{ message: { content: 'hi' } }] }));
    const reply = await createModelClient(config(), { fetch: fn }).chat(request);
    expect(reply).toEqual({ content: 'hi', model: 'local-test-model', usage: null, truncated: false });
  });

  it('turns a non-2xx status into InferenceUnavailableError', async () => {
    const { fn } = fakeFetch(() => json({ error: `bad key ${FAKE_KEY} for ${PROMPT_SECRET}` }, 500));
    const error = await expectOutage(createModelClient(config(), { fetch: fn }).chat(request));
    expect(error.message).toContain('500');
  });

  it('turns a malformed body into InferenceUnavailableError', async () => {
    const { fn } = fakeFetch(() => new Response(`not json ${PROMPT_SECRET}`, { status: 200 }));
    await expectOutage(createModelClient(config(), { fetch: fn }).chat(request));
    const { fn: wrongShape } = fakeFetch(() => json({ choices: [] }));
    await expectOutage(createModelClient(config(), { fetch: wrongShape }).chat(request));
    const { fn: noContent } = fakeFetch(() => json({ choices: [{ message: { content: 42 } }] }));
    await expectOutage(createModelClient(config(), { fetch: noContent }).chat(request));
  });

  it('turns a network error into InferenceUnavailableError', async () => {
    const { fn } = fakeFetch(() => {
      throw new TypeError(`fetch failed ${FAKE_KEY} ${PROMPT_SECRET}`);
    });
    await expectOutage(createModelClient(config(), { fetch: fn }).chat(request));
  });

  it('times out after timeoutMs', async () => {
    const { fn } = fakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const error = await expectOutage(createModelClient(config({ timeoutMs: 30 }), { fetch: fn }).chat(request));
    expect(error.message).toMatch(/in time/);
  });

  it("honours the caller's abort signal", async () => {
    const { fn } = fakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const controller = new AbortController();
    const pending = createModelClient(config(), { fetch: fn }).chat({ ...request, signal: controller.signal });
    controller.abort();
    await expectOutage(pending);
  });

  it('refuses to chat when not configured, without calling fetch', async () => {
    for (const partial of [{ baseUrl: null }, { name: null }]) {
      const { fn, calls } = fakeFetch(() => json(okBody()));
      const client = createModelClient(config(partial), { fetch: fn });
      expect(client.describe().configured).toBe(false);
      const error = await expectOutage(client.chat(request));
      expect(error.message).toBe('No local model is configured');
      expect(await client.available()).toBe(false);
      expect(calls).toHaveLength(0);
    }
  });

  it('describes its configuration', () => {
    const client = createModelClient(config(), { fetch: fakeFetch(() => json({})).fn });
    expect(client.describe()).toEqual({ configured: true, model: 'local-test-model', contextTokens: 1_048_576, maxOutputTokens: 4096, replyReserveTokens: 4096 });
  });

  it('available() is true on 2xx from /models and false otherwise, never throwing', async () => {
    const ok = fakeFetch(() => json({ data: [] }));
    expect(await createModelClient(config(), { fetch: ok.fn }).available()).toBe(true);
    expect(ok.calls[0]!.url).toBe('http://model.example.com/v1/models');
    expect(ok.calls[0]!.init.method).toBe('GET');

    const down = fakeFetch(() => json({}, 503));
    expect(await createModelClient(config(), { fetch: down.fn }).available()).toBe(false);

    const broken = fakeFetch(() => {
      throw new TypeError('fetch failed');
    });
    expect(await createModelClient(config(), { fetch: broken.fn }).available()).toBe(false);
  });

  it('estimates tokens as characters / 3.5, rounded up', () => {
    const client = createModelClient(config(), { fetch: fakeFetch(() => json({})).fn });
    expect(client.estimateTokens('')).toBe(0);
    expect(client.estimateTokens('abcdefg')).toBe(2);
    expect(client.estimateTokens('abcdefgh')).toBe(3);
  });
});
