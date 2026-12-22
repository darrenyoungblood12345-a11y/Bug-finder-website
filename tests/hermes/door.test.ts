import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { DOOR_ROUTES, createDoor } from '../../src/hermes/door.ts';
import type { DoorOptions } from '../../src/hermes/door.ts';

const CONTROL_KEY = 'c'.repeat(64);
const MODEL_KEY = 'the-model-key-only-the-door-holds';
const ALICE = `bfu-${'a'.repeat(24)}`;
const BOB = `bfu-${'b'.repeat(24)}`;

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const open: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    open.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

function listen(server: http.Server): Promise<number> {
  open.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

/** Something that answers like a gateway or a model server, and remembers what it was asked. */
async function upstream(answer: (seen: Seen, res: http.ServerResponse) => void = (seen, res) => res.end(JSON.stringify({ path: seen.url }))) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const one = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(one);
      answer(one, res);
    });
  });
  return { port: await listen(server), seen };
}

async function door(options: Partial<DoorOptions> & { agents?: Record<string, number>; modelPort?: number } = {}) {
  const agents = options.agents ?? {};
  const made = createDoor({
    modelBaseUrl: `http://127.0.0.1:${options.modelPort ?? 9}/v1`,
    modelApiKey: MODEL_KEY,
    controlKey: CONTROL_KEY,
    // No container has a name here: each is a port on this machine. One that is not listed is not running.
    resolveAgent: (container) => ({ host: '127.0.0.1', port: agents[container] ?? 9 }),
    ...options,
  });
  return { made, inbound: `http://127.0.0.1:${await listen(made.inbound)}`, model: `http://127.0.0.1:${await listen(made.model)}` };
}

describe('agent door: the way in', () => {
  it('passes a request to the named container, path, query, key and body as they came', async () => {
    const alice = await upstream();
    const { inbound } = await door({ agents: { [ALICE]: alice.port } });

    const response = await fetch(`${inbound}${DOOR_ROUTES.user(ALICE, '/p/bf-abc/v1/runs?wait=1')}`, {
      method: 'POST',
      headers: { authorization: 'Bearer the-container-key', 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'x'.repeat(300_000) }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ path: '/p/bf-abc/v1/runs?wait=1' });
    expect(alice.seen).toHaveLength(1);
    const [seen] = alice.seen;
    expect(seen?.method).toBe('POST');
    expect(seen?.headers.authorization).toBe('Bearer the-container-key');
    expect(JSON.parse(seen?.body ?? '{}').input).toHaveLength(300_000);
  });

  it('sends each user to their own container and to no other', async () => {
    const alice = await upstream();
    const bob = await upstream();
    const { inbound } = await door({ agents: { [ALICE]: alice.port, [BOB]: bob.port } });

    await (await fetch(`${inbound}/u/${ALICE}/health`)).text();
    await (await fetch(`${inbound}/u/${BOB}/v1/models`)).text();

    expect(alice.seen.map((s) => s.url)).toEqual(['/health']);
    expect(bob.seen.map((s) => s.url)).toEqual(['/v1/models']);
  });

  it('hands back the answer of the container as it is, errors and redirects included', async () => {
    const alice = await upstream((seen, res) => {
      if (seen.url === '/moved') res.writeHead(302, { location: 'http://elsewhere.invalid/' }).end();
      else res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"Unknown or unconfigured profile"}');
    });
    const { inbound } = await door({ agents: { [ALICE]: alice.port } });

    const missing = await fetch(`${inbound}/u/${ALICE}/p/bf-canary-not-an-agent/v1/models`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Unknown or unconfigured profile' });

    const moved = await fetch(`${inbound}/u/${ALICE}/moved`, { redirect: 'manual' });
    expect(moved.status).toBe(302);
  });

  it('answers 404 for anything that is not a user container, and asks nobody', async () => {
    const alice = await upstream();
    let asked = 0;
    const { inbound } = await door({
      resolveAgent: () => {
        asked += 1;
        return { host: '127.0.0.1', port: alice.port };
      },
    });

    const refused = [
      '/',
      '/health',
      '/u/',
      `/u/${ALICE}`, // no path after the name
      '/u/bugfinder-door/health',
      '/u/localhost/health',
      '/u/127.0.0.1/health',
      '/u/bf-0123456789abcdef01234567/health', // an agent's name is not a container's
      `/u/${ALICE.toUpperCase()}/health`,
      `/u/${ALICE}x/health`,
      `/u/${ALICE}:8642/health`,
      `/u/${ALICE}@elsewhere/health`,
      `/u/${encodeURIComponent(`${ALICE}/`)}health`,
      `/v1/chat/completions`,
    ];
    for (const path of refused) {
      const response = await fetch(`${inbound}${path}`);
      expect([path, response.status]).toEqual([path, 404]);
      expect(await response.json()).toEqual({ error: { code: 'not_found' } });
    }
    expect(asked).toBe(0);
    expect(alice.seen).toHaveLength(0);
  });

  it('gives the path to the gateway as it came, so it cannot choose another destination', async () => {
    const alice = await upstream();
    const { inbound } = await door({ agents: { [ALICE]: alice.port } });

    // Sent raw: fetch would tidy the dots away before the door saw them.
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: Number(new URL(inbound).port), path: `/u/${ALICE}/../${BOB}/health`, method: 'GET' }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });

    expect(status).toBe(200);
    expect(alice.seen.map((s) => s.url)).toEqual([`/../${BOB}/health`]);
  });

  it('says 503 when the container does not run', async () => {
    const { inbound } = await door();
    const response = await fetch(`${inbound}/u/${ALICE}/health`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: { code: 'container_unreachable' } });
  });

  it('answers its health check without a key', async () => {
    const { inbound } = await door();
    const response = await fetch(`${inbound}${DOOR_ROUTES.health}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('tells only the holder of the control key who was asked, and when', async () => {
    const alice = await upstream();
    let clock = 5000;
    const { inbound, made } = await door({ agents: { [ALICE]: alice.port }, now: () => clock });

    for (const authorization of [undefined, 'Bearer wrong', `Bearer ${CONTROL_KEY}x`, CONTROL_KEY, `bearer ${CONTROL_KEY}`]) {
      const response = await fetch(`${inbound}${DOOR_ROUTES.activity}`, { headers: authorization ? { authorization } : {} });
      expect(response.status).toBe(401);
      await response.text();
    }

    await (await fetch(`${inbound}/u/${ALICE}/health`)).text();
    clock = 9000;
    const response = await fetch(`${inbound}${DOOR_ROUTES.activity}`, { headers: { authorization: `Bearer ${CONTROL_KEY}` } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { now: number; containers: Record<string, number> };
    expect(body.now).toBe(9000);
    expect(Object.keys(body.containers)).toEqual([ALICE]);
    expect(body.containers[ALICE]).toBeGreaterThanOrEqual(5000);
    expect(made.activity()).toEqual(body.containers);
  });

  it('counts a request to a container that does not run as well', async () => {
    // Otherwise a container that is being started could be stopped again as "never asked".
    const { inbound, made } = await door({ now: () => 77 });
    await (await fetch(`${inbound}/u/${BOB}/health`)).text();
    expect(made.activity()).toEqual({ [BOB]: 77 });
  });
});

describe('agent door: the way out', () => {
  it('passes a model request on with its own key in place of whatever the container sent', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelPort: model.port });

    const response = await fetch(`${out}/v1/chat/completions?stream=false`, {
      method: 'POST',
      headers: { authorization: 'Bearer something-the-container-made-up', cookie: 'a=b', 'content-type': 'application/json', 'x-kept': 'yes' },
      body: '{"model":"m"}',
    });

    expect(response.status).toBe(200);
    expect(model.seen).toHaveLength(1);
    const [seen] = model.seen;
    expect(seen?.url).toBe('/v1/chat/completions?stream=false');
    expect(seen?.headers.authorization).toBe(`Bearer ${MODEL_KEY}`);
    expect(seen?.headers.cookie).toBeUndefined();
    expect(seen?.headers['x-kept']).toBe('yes');
    expect(seen?.headers.host).toBe(`127.0.0.1:${model.port}`);
    expect(seen?.body).toBe('{"model":"m"}');
  });

  it('sends no key when the model server wants none', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelPort: model.port, modelApiKey: null });
    await (await fetch(`${out}/v1/models`, { headers: { authorization: 'Bearer from-the-container' } })).text();
    expect(model.seen[0]?.headers.authorization).toBeUndefined();
  });

  it('keeps the model server\'s own base path', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelBaseUrl: `http://127.0.0.1:${model.port}/serve/openai/v1/` });
    await (await fetch(`${out}/v1/models`)).text();
    await (await fetch(`${out}/v1`)).text();
    expect(model.seen.map((s) => s.url)).toEqual(['/serve/openai/v1/models', '/serve/openai/v1']);
  });

  it('passes nothing but /v1, and nothing that climbs out of it', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelPort: model.port });
    const port = Number(new URL(out).port);

    const raw = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
        req.on('error', reject);
        req.end();
      });

    for (const path of ['/', '/health', '/v2/models', '/v1x', '/admin', `/u/${ALICE}/health`, DOOR_ROUTES.health, DOOR_ROUTES.activity, '/v1/../admin', '/v1/%2e%2e/admin', '/v1/a/../../admin', 'http://elsewhere.invalid/v1/models']) {
      expect([path, await raw(path)]).toEqual([path, 404]);
    }
    expect(model.seen).toHaveLength(0);
  });

  it('refuses a model request that arrives on its front address', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelPort: model.port, frontAddress: '127.0.0.1' });
    const response = await fetch(`${out}/v1/models`);
    expect(response.status).toBe(404);
    await response.text();
    expect(model.seen).toHaveLength(0);
  });

  it('says 503 when the model server cannot be reached', async () => {
    const { model: out } = await door();
    const response = await fetch(`${out}/v1/models`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: { code: 'model_unreachable' } });
  });

  it('passes a long answer through as it arrives', async () => {
    const model = await upstream((_seen, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      setTimeout(() => res.end('data: two\n\n'), 30);
    });
    const { model: out } = await door({ modelPort: model.port });
    const response = await fetch(`${out}/v1/chat/completions`, { method: 'POST', body: '{}' });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(await response.text()).toBe('data: one\n\ndata: two\n\n');
  });
});

describe('agent door: what it refuses to start with', () => {
  const base: DoorOptions = { modelBaseUrl: 'http://models.internal:8000/v1', modelApiKey: null, controlKey: CONTROL_KEY };

  it('a short control key', () => {
    expect(() => createDoor({ ...base, controlKey: 'short' })).toThrow(/at least 32/);
  });

  it('a model address that is not plain', () => {
    for (const modelBaseUrl of ['ftp://models.internal/v1', 'http://user:pass@models.internal/v1', 'http://models.internal/v1?key=1', 'http://models.internal/v1#x']) {
      expect(() => createDoor({ ...base, modelBaseUrl })).toThrow();
    }
  });
});
