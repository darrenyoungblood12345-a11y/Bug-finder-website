import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelConfig } from '../../src/config.ts';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import { createModelClient } from '../../src/model/client.ts';
import { modelFetch } from '../../src/model/transport.ts';

const FAKE_KEY = 'fake-test-key-not-real-0000';
const PROMPT_SECRET = 'question-text-that-must-not-leak';

/** The built-in fetch checks its waits about once a second, so "shortened" still means about a second. */
const SHORTENED_WAIT_MS = 50;
/** Longer than the shortened wait takes to fire, so the built-in fetch has given up by then. */
const SLOW_MS = 1400;

const REPLY = JSON.stringify({
  model: 'local-test-model',
  choices: [{ message: { role: 'assistant', content: 'A late answer' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 120, completion_tokens: 8 },
});

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface TestServer {
  url: string;
  seen: Seen[];
  /** Requests the client hung up on before a reply was finished. */
  hangUps: number;
  close(): Promise<void>;
}

async function startServer(respond: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<TestServer> {
  const state = { seen: [] as Seen[], hangUps: 0 };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      state.seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      respond(req, res);
    });
    res.on('close', () => {
      if (!res.writableFinished) state.hangUps += 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get seen() {
      return state.seen;
    },
    get hangUps() {
      return state.hangUps;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function config(baseUrl: string, overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { baseUrl: `${baseUrl}/v1`, apiKey: FAKE_KEY, name: 'local-test-model', contextTokens: 1_048_576, maxOutputTokens: null, timeoutMs: 5000, ...overrides };
}

const request = { system: 'system rules', messages: [{ role: 'user' as const, content: PROMPT_SECRET }] };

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

/**
 * Gives the built-in fetch of this process short waits for the headers and between body chunks,
 * in place of its 300 seconds, so a test can show within about a second that it gives up where
 * the model transport does not. Returns null when this Node keeps its fetch settings elsewhere:
 * the comparison is then skipped, and the transport is still tested.
 */
function shortenBuiltInFetchWaits(): (() => void) | null {
  const slots = globalThis as unknown as Record<symbol, unknown>;
  const version = (key: symbol) => Number(key.description?.split('.').at(-1));
  const key = Object.getOwnPropertySymbols(globalThis)
    .filter((candidate) => /^undici\.globalDispatcher\.\d+$/.test(candidate.description ?? ''))
    .sort((a, b) => version(b) - version(a))[0];
  if (!key) return null;
  const original = slots[key];
  const Agent = (original as { constructor?: new (options: object) => unknown } | undefined)?.constructor;
  if (typeof Agent !== 'function') return null;
  try {
    slots[key] = new Agent({ headersTimeout: SHORTENED_WAIT_MS, bodyTimeout: SHORTENED_WAIT_MS });
  } catch {
    return null;
  }
  return () => {
    slots[key] = original;
  };
}

describe('model transport: a slow reply is waited for', () => {
  let restore: (() => void) | null = null;
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer((req, res) => {
      if (req.url?.startsWith('/late-headers')) {
        setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end(REPLY), SLOW_MS);
        return;
      }
      // The headers and the first half of the reply at once, the rest after a long pause.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(REPLY.slice(0, 20));
      setTimeout(() => res.end(REPLY.slice(20)), SLOW_MS);
    });
    restore = shortenBuiltInFetchWaits();
  });

  afterAll(async () => {
    restore?.();
    await server.close();
  });

  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };

  it('returns a reply whose headers arrive after the built-in fetch has given up', async () => {
    const client = createModelClient(config(`${server.url}/late-headers`));
    const [reply, builtIn] = await Promise.all([
      client.chat(request),
      restore ? fetch(`${server.url}/late-headers/v1/chat/completions`, post).then((r) => r.text()).then(() => 'answered', () => 'gave up') : 'skipped',
    ]);
    expect(reply.content).toBe('A late answer');
    expect(reply.usage).toEqual({ promptTokens: 120, completionTokens: 8 });
    if (restore) expect(builtIn).toBe('gave up');
  });

  it('returns a reply whose body pauses for longer than the built-in fetch allows', async () => {
    const client = createModelClient(config(`${server.url}/paused-body`));
    const [reply, builtIn] = await Promise.all([
      client.chat(request),
      restore ? fetch(`${server.url}/paused-body/v1/chat/completions`, post).then((r) => r.text()).then(() => 'answered', () => 'gave up') : 'skipped',
    ]);
    expect(reply.content).toBe('A late answer');
    expect(reply.truncated).toBe(false);
    if (restore) expect(builtIn).toBe('gave up');
  });
});

describe('model transport: the configured time limit and the caller still end a request', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer((req, res) => {
      if (req.url?.startsWith('/half')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write(REPLY.slice(0, 20));
      }
      // Otherwise: never answer.
    });
  });

  afterAll(() => server.close());

  it('ends a request that never answers when MODEL_TIMEOUT_MS runs out', async () => {
    const before = server.hangUps;
    const started = Date.now();
    const error = await expectOutage(createModelClient(config(`${server.url}/silent`, { timeoutMs: 150 })).chat(request));
    expect(error.message).toBe('The local model did not answer in time');
    expect(Date.now() - started).toBeLessThan(1500);
    await expect.poll(() => server.hangUps).toBe(before + 1);
  });

  it('ends a request whose reply stops half way when MODEL_TIMEOUT_MS runs out', async () => {
    const before = server.hangUps;
    const error = await expectOutage(createModelClient(config(`${server.url}/half`, { timeoutMs: 150 })).chat(request));
    expect(error.message).toBe('The local model did not answer in time');
    await expect.poll(() => server.hangUps).toBe(before + 1);
  });

  it('ends a request when the caller cancels it', async () => {
    const before = server.hangUps;
    const controller = new AbortController();
    const pending = createModelClient(config(`${server.url}/silent`)).chat({ ...request, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const error = await expectOutage(pending);
    expect(error.message).toBe('The request to the local model was cancelled');
    await expect.poll(() => server.hangUps).toBe(before + 1);
  });

  it('does not send anything when the signal is already aborted', async () => {
    const count = server.seen.length;
    await expect(modelFetch(`${server.url}/silent`, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(server.seen.length).toBe(count);
  });

  it('rejects with the reason of the signal that ended the request', async () => {
    await expect(modelFetch(`${server.url}/silent`, { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});

describe('model transport: what is sent and what comes back', () => {
  let server: TestServer;
  let elsewhere: TestServer;

  beforeAll(async () => {
    elsewhere = await startServer((_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(REPLY));
    server = await startServer((req, res) => {
      if (req.url?.startsWith('/moved')) return void res.writeHead(307, { location: `${elsewhere.url}/v1/chat/completions` }).end();
      if (req.url?.startsWith('/empty')) return void res.writeHead(204).end();
      if (req.url?.startsWith('/broken')) return void res.writeHead(503, { 'content-type': 'text/plain', 'x-test': ['a', 'b'] }).end('busy');
      res.writeHead(200, { 'content-type': 'application/json' }).end(REPLY);
    });
  });

  afterAll(async () => {
    await server.close();
    await elsewhere.close();
  });

  it('sends the method, headers and body it was given, to the address it was given', async () => {
    const reply = await createModelClient(config(server.url)).chat(request);
    expect(reply.content).toBe('A late answer');
    const sent = server.seen.at(-1);
    expect(sent?.method).toBe('POST');
    expect(sent?.url).toBe('/v1/chat/completions');
    expect(sent?.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(sent?.headers['content-type']).toBe('application/json');
    const body = JSON.parse(sent?.body ?? '{}') as { model: string; stream: boolean; messages: { content: string }[] };
    expect(body.model).toBe('local-test-model');
    expect(body.stream).toBe(false);
    expect(body.messages.at(-1)?.content).toBe(PROMPT_SECRET);
  });

  it('answers the availability check through the same transport', async () => {
    expect(await createModelClient(config(server.url)).available()).toBe(true);
    expect(server.seen.at(-1)).toMatchObject({ method: 'GET', url: '/v1/models', body: '' });
    expect(await createModelClient(config(`${server.url}/broken`)).available()).toBe(false);
  });

  it('never follows a redirect, so the prompt is not sent to another address', async () => {
    const error = await expectOutage(createModelClient(config(`${server.url}/moved`)).chat(request));
    expect(error.message).toBe('The local model could not be reached');
    expect(elsewhere.seen).toEqual([]);
  });

  it('hands back a redirect as an ordinary reply when the caller did not ask for an error', async () => {
    const response = await modelFetch(`${server.url}/moved`);
    expect(response.status).toBe(307);
    expect(elsewhere.seen).toEqual([]);
  });

  it('passes the status, headers and body of a failed reply through', async () => {
    const response = await modelFetch(`${server.url}/broken`, { method: 'POST', body: '{}' });
    expect(response.ok).toBe(false);
    expect(response.status).toBe(503);
    expect(response.headers.get('x-test')).toBe('a, b');
    expect(await response.text()).toBe('busy');
  });

  it('returns a reply that has no body', async () => {
    const response = await modelFetch(`${server.url}/empty`);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
  });

  it('refuses an address that is not http or https, and a body that is not text', async () => {
    await expect(modelFetch('file:///etc/hosts')).rejects.toThrow(TypeError);
    await expect(modelFetch('not a url')).rejects.toThrow(TypeError);
    await expect(modelFetch(server.url, { method: 'POST', body: new Uint8Array(2) })).rejects.toThrow(TypeError);
  });

  it('reports a server that cannot be reached without naming the key or the prompt', async () => {
    const gone = await startServer(() => undefined);
    await gone.close();
    const error = await expectOutage(createModelClient(config(gone.url)).chat(request));
    expect(error.message).toBe('The local model could not be reached');
  });
});
