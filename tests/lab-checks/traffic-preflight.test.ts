import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';

async function run(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ['src/lab/traffic-preflight.ts'], {
    cwd: process.cwd(), env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const [code] = await once(child, 'close');
  return { code: code as number | null, output };
}

async function withServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  test: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no server address');
    await test(`http://127.0.0.1:${address.port}/v1`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('traffic preflight CLI', () => {
  it('sends a synthetic request and reports success without the reply', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'private response text' } }] }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no server address');
      const result = await run({ MODEL_BASE_URL: `http://127.0.0.1:${address.port}/v1`, TRAFFIC_MODELS: 'test-model' });
      expect(result.code).toBe(0);
      expect(result.output).toMatch(/model 1.*ok.*\d+\s*ms/i);
      expect(result.output).not.toContain('private response text');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('checks every configured model once and hides credentials, prompts, URLs, and responses', async () => {
    const requests: Array<{ url: string | undefined; auth: string | undefined; body: Record<string, unknown> }> = [];
    let active = 0;
    let maxActive = 0;
    await withServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => { body += chunk; });
      req.on('end', () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) as Record<string, unknown> });
        setTimeout(() => {
          active -= 1;
          res.end(JSON.stringify({ choices: [{ message: { content: 'secret-reply' } }] }));
        }, 20);
      });
    }, async (baseUrl) => {
      const result = await run({ MODEL_BASE_URL: baseUrl, MODEL_API_KEY: 'secret-key', TRAFFIC_MODELS: 'first,second', MODEL_TIMEOUT_MS: '1000' });
      expect(result.code).toBe(0);
      expect(requests.map((r) => r.body.model)).toEqual(['first', 'second']);
      expect(maxActive).toBe(1);
      expect(requests.every((r) => r.url === '/v1/chat/completions' && r.auth === 'Bearer secret-key')).toBe(true);
      expect(result.output).toMatch(/model 1.*ok.*\d+\s*ms/i);
      expect(result.output).toMatch(/model 2.*ok.*\d+\s*ms/i);
      expect(result.output).toContain('HTTP does not provide TLS');
      for (const forbidden of ['secret-key', 'secret-reply', baseUrl, 'Form:', 'Example form', 'local', 'quality']) expect(result.output).not.toContain(forbidden);
    });
  });

  it('warns about credentials in HTTP URLs without printing them', async () => {
    await withServer((_req, res) => {
      res.end(JSON.stringify({ choices: [{ message: { content: 'fine' } }] }));
    }, async (baseUrl) => {
      const address = new URL(baseUrl);
      address.username = 'secret-user';
      address.password = 'secret-password';
      const result = await run({ MODEL_BASE_URL: address.toString(), TRAFFIC_MODELS: 'test' });
      expect(result.code).toBe(0);
      expect(result.output).toContain('HTTP does not provide TLS');
      expect(result.output).not.toContain('secret-user');
      expect(result.output).not.toContain('secret-password');
      expect(result.output).not.toContain(baseUrl);
    });
  });

  it('fails safely on missing and invalid configuration', async () => {
    const configurations: Record<string, string>[] = [
      {}, { TRAFFIC_MODELS: 'test' }, { MODEL_BASE_URL: 'http://127.0.0.1/v1' },
      { MODEL_BASE_URL: 'http://127.0.0.1/v1', TRAFFIC_MODELS: 'secret invalid model' },
      { MODEL_BASE_URL: 'not-a-url', TRAFFIC_MODELS: 'test' },
      { MODEL_BASE_URL: 'http://127.0.0.1/v1', TRAFFIC_MODELS: 'test', MODEL_TIMEOUT_MS: 'oops' },
    ];
    for (const env of configurations) {
      const result = await run(env);
      expect(result.code).not.toBe(0);
      expect(result.output).not.toContain('secret invalid model');
      expect(result.output).not.toContain('http://');
    }
  });

  it.each([
    ['empty after cleaning', JSON.stringify({ choices: [{ message: { content: '  bfm-abcdef  ' } }] }), /empty/i],
    ['malformed JSON', 'secret-malformed', /invalid-response/i],
    ['malformed shape', JSON.stringify({ choices: [] }), /invalid-response/i],
  ])('fails for %s without printing the response', async (_label, body, status) => {
    await withServer((_req, res) => res.end(body), async (baseUrl) => {
      const result = await run({ MODEL_BASE_URL: baseUrl, TRAFFIC_MODELS: 'test' });
      expect(result.code).not.toBe(0);
      expect(result.output).toMatch(status);
      expect(result.output).not.toContain(body);
    });
  });

  it('reports each model even when one fails with an HTTP error', async () => {
    await withServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      req.on('end', () => {
        if ((JSON.parse(body) as { model: string }).model === 'bad') {
          res.statusCode = 503;
          res.end('secret server error');
        } else res.end(JSON.stringify({ choices: [{ message: { content: 'fine' } }] }));
      });
    }, async (baseUrl) => {
      const result = await run({ MODEL_BASE_URL: baseUrl, TRAFFIC_MODELS: 'bad,good' });
      expect(result.code).not.toBe(0);
      expect(result.output).toMatch(/model 1.*http-503/i);
      expect(result.output).toMatch(/model 2.*ok/i);
      expect(result.output).not.toContain('secret server error');
    });
  });

  it('reports progress before a later model finishes', async () => {
    await withServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      req.on('end', () => {
        if ((JSON.parse(body) as { model: string }).model === 'first') {
          res.end(JSON.stringify({ choices: [{ message: { content: 'fine' } }] }));
        }
      });
    }, async (baseUrl) => {
      const child = spawn(process.execPath, ['src/lab/traffic-preflight.ts'], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, MODEL_BASE_URL: baseUrl, TRAFFIC_MODELS: 'first,second', MODEL_TIMEOUT_MS: '1000' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      let firstReportedBeforeExit = false;
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (/Model 1: ok/.test(output) && child.exitCode === null) firstReportedBeforeExit = true;
      });
      const [code] = await once(child, 'close');
      expect(code).not.toBe(0);
      expect(firstReportedBeforeExit).toBe(true);
      expect(output).toMatch(/Model 2: timeout/);
    });
  });

  it('fails when the endpoint is unavailable', async () => {
    let url = '';
    await withServer((_req, res) => res.end(), async (baseUrl) => { url = baseUrl; });
    const result = await run({ MODEL_BASE_URL: url, TRAFFIC_MODELS: 'test', MODEL_TIMEOUT_MS: '1000' });
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/model 1.*unreachable/i);
    expect(result.output).not.toContain(url);
  });

  it('aborts a stalled HTTP request at the configured timeout', async () => {
    let closed = false;
    await withServer((req) => { req.on('close', () => { closed = true; }); }, async (baseUrl) => {
      const start = performance.now();
      const result = await run({ MODEL_BASE_URL: baseUrl, TRAFFIC_MODELS: 'test', MODEL_TIMEOUT_MS: '1000' });
      expect(performance.now() - start).toBeLessThan(4000);
      expect(result.code).not.toBe(0);
      expect(result.output).toMatch(/model 1.*timeout.*\d+\s*ms/i);
      expect(closed).toBe(true);
    });
  });
});
