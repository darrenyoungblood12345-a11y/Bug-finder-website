import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { ConfigError, loadModelConfig } from '../../src/config.ts';
import type { ModelConfig } from '../../src/config.ts';
import { createHermesAgentClient } from '../../src/hermes/client.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import type { SourceReviewInput } from '../../src/lab/ports.ts';
import { createModelClient } from '../../src/model/client.ts';
import { UNCAPPED_REPLY_RESERVE_TOKENS, replyReserveTokens } from '../../src/model/limits.ts';
import { fakeModel } from '../assistant/helpers.ts';

function config(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { baseUrl: 'http://model.example.com/v1', apiKey: null, name: 'local-test-model', contextTokens: 1_048_576, maxOutputTokens: null, timeoutMs: 5000, ...overrides };
}

function fetchReturning(choice: Record<string, unknown>) {
  const bodies: Array<Record<string, unknown>> = [];
  const fn = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ model: 'local-test-model', choices: [choice] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fn, bodies };
}

const request = { system: 'system rules', messages: [{ role: 'user' as const, content: 'a question' }] };

describe('MODEL_MAX_OUTPUT_TOKENS', () => {
  it('means no limit when unset or "unlimited"', () => {
    expect(loadModelConfig({}).maxOutputTokens).toBeNull();
    expect(loadModelConfig({ MODEL_MAX_OUTPUT_TOKENS: 'unlimited' }).maxOutputTokens).toBeNull();
    expect(loadModelConfig({ MODEL_MAX_OUTPUT_TOKENS: ' Unlimited ' }).maxOutputTokens).toBeNull();
  });

  it('accepts a whole number of tokens, up to well past the old 65,536 ceiling', () => {
    expect(loadModelConfig({ MODEL_MAX_OUTPUT_TOKENS: '256' }).maxOutputTokens).toBe(256);
    expect(loadModelConfig({ MODEL_MAX_OUTPUT_TOKENS: '16384' }).maxOutputTokens).toBe(16_384);
    expect(loadModelConfig({ MODEL_MAX_OUTPUT_TOKENS: '1048576' }).maxOutputTokens).toBe(1_048_576);
  });

  it('refuses anything else', () => {
    for (const bad of ['0', '255', '4000001', '-1', '4096.5', 'none', 'infinite', '1e6']) {
      expect(() => loadModelConfig({ MODEL_MAX_OUTPUT_TOKENS: bad }), bad).toThrow(ConfigError);
    }
  });
});

describe('reply reserve', () => {
  it('is the cap when there is one', () => {
    expect(replyReserveTokens(1_048_576, 4096)).toBe(4096);
    expect(replyReserveTokens(8192, 4096)).toBe(4096);
  });

  it('is never more than half the window, even with a cap larger than the window', () => {
    expect(replyReserveTokens(8192, 300_000)).toBe(4096);
    expect(replyReserveTokens(32_768, 1_048_576)).toBe(16_384);
  });

  it('is a quarter of the window, at most 65,536 tokens, when there is no cap', () => {
    expect(replyReserveTokens(1_048_576, null)).toBe(UNCAPPED_REPLY_RESERVE_TOKENS);
    expect(replyReserveTokens(262_144, null)).toBe(65_536);
    expect(replyReserveTokens(8192, null)).toBe(2048);
    expect(replyReserveTokens(4097, null)).toBe(1024);
  });
});

describe('model client without an output limit', () => {
  it('sends no max_tokens and reports the reserve', async () => {
    const { fn, bodies } = fetchReturning({ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' });
    const client = createModelClient(config(), { fetch: fn });
    const reply = await client.chat(request);
    expect(bodies[0]).not.toHaveProperty('max_tokens');
    expect(reply.truncated).toBe(false);
    expect(client.describe()).toEqual({ configured: true, model: 'local-test-model', contextTokens: 1_048_576, maxOutputTokens: null, replyReserveTokens: 65_536 });
  });

  it('still sends a limit that one request asks for, or that is configured', async () => {
    const { fn, bodies } = fetchReturning({ message: { role: 'assistant', content: 'ok' } });
    await createModelClient(config(), { fetch: fn }).chat({ ...request, maxOutputTokens: 300 });
    await createModelClient(config({ maxOutputTokens: 16_384 }), { fetch: fn }).chat(request);
    expect(bodies[0]!.max_tokens).toBe(300);
    expect(bodies[1]!.max_tokens).toBe(16_384);
  });

  it('marks a reply the server stopped at a length limit', async () => {
    const cut = fetchReturning({ message: { role: 'assistant', content: '{"findings": [' }, finish_reason: 'length' });
    expect((await createModelClient(config({ maxOutputTokens: 4096 }), { fetch: cut.fn }).chat(request)).truncated).toBe(true);
    for (const reason of ['stop', null, 7, undefined]) {
      const whole = fetchReturning({ message: { role: 'assistant', content: 'ok' }, ...(reason === undefined ? {} : { finish_reason: reason }) });
      expect((await createModelClient(config(), { fetch: whole.fn }).chat(request)).truncated, String(reason)).toBe(false);
    }
  });
});

describe('source review and a cut-off reply', () => {
  const files = [{ path: 'server.js', content: "const a = 1;\nres.cookie('session', token, { httpOnly: false });\n" }];
  const input = (): SourceReviewInput => ({ check: CHECK_MODEL_SOURCE_REVIEW, files, omitted: [], signal: new AbortController().signal });

  it('says the reply was cut off, and does not ask again', async () => {
    const model = fakeModel({ reply: () => '{"findings": [{"path": "server.js", "line": 2, "categ' });
    const chat = model.chat.bind(model);
    model.chat = async (req) => ({ ...(await chat(req)), truncated: true });
    const result = await createModelSourceReviewer({ model })(input());
    expect(model.requests).toHaveLength(1);
    expect(result.outcome).toBe('error');
    expect(result.reason).toBe("The model's reply was cut off before it finished, so it could not be read as findings.");
  });

  it('uses a cut-off reply that can still be read', async () => {
    const model = fakeModel({ reply: () => JSON.stringify({ findings: [] }) });
    const chat = model.chat.bind(model);
    model.chat = async (req) => ({ ...(await chat(req)), truncated: true });
    const result = await createModelSourceReviewer({ model })(input());
    expect(model.requests).toHaveLength(1);
    expect(result.outcome).not.toBe('error');
  });

  it('sizes the prompt against the reply reserve, not the cap', async () => {
    const big = { path: 'big.js', content: 'const filler = 1;\n'.repeat(2000) };
    const reply = () => JSON.stringify({ findings: [] });
    // big.js is about 12,000 tokens. It fits only while the reserve is small.
    const roomy = fakeModel({ contextTokens: 40_000, maxOutputTokens: null, replyReserveTokens: 2000, reply });
    await createModelSourceReviewer({ model: roomy })({ ...input(), files: [...files, big] });
    expect(roomy.requests[0]!.messages[0]!.content).toContain('big.js');

    const tight = fakeModel({ contextTokens: 40_000, maxOutputTokens: null, replyReserveTokens: 30_000, reply });
    await createModelSourceReviewer({ model: tight })({ ...input(), files: [...files, big] });
    expect(tight.requests[0]!.messages[0]!.content).not.toContain('big.js');
    expect(tight.requests[0]!.messages[0]!.content).toContain('server.js');
  });

  it('sets no output limit of its own on the request', async () => {
    const model = fakeModel({ reply: () => JSON.stringify({ findings: [] }) });
    await createModelSourceReviewer({ model })(input());
    expect(model.requests[0]).not.toHaveProperty('maxOutputTokens');
  });
});

describe('Hermes agent client', () => {
  it('reports no limit and the reserve for its prompts', () => {
    const client = createHermesAgentClient({ baseUrl: 'http://gateway.example.com', agentName: 'bf-000000000000000000000000', apiKey: 'fake-key-not-real', contextTokens: 1_048_576, maxOutputTokens: null, timeoutMs: 5000 });
    const described = client.describe();
    expect(described.maxOutputTokens).toBeNull();
    expect(described.replyReserveTokens).toBe(65_536);
  });

  it('takes the reserve from the window it reports, so a small window still leaves room for a prompt', () => {
    const small = createHermesAgentClient({ baseUrl: 'http://gateway.example.com', agentName: 'bf-000000000000000000000000', apiKey: 'fake-key-not-real', contextTokens: 12_000, maxOutputTokens: null, timeoutMs: 5000 });
    expect(small.describe().contextTokens).toBe(6000);
    expect(small.describe().replyReserveTokens).toBe(1500);
  });
});
