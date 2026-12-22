import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { DOOR_KEY_HEADER, DOOR_ROUTES, createDoor, doorAccessKeyFor, modelTokenFor } from '../../src/hermes/door.ts';
import type { DoorOptions } from '../../src/hermes/door.ts';

const CONTROL_KEY = 'c'.repeat(64);
const MODEL_KEY = 'the-model-key-only-the-door-holds';
const ALICE = `bfu-${'a'.repeat(24)}`;
const BOB = `bfu-${'b'.repeat(24)}`;
/** What the website and the agent manager show the door. */
const KEY = { [DOOR_KEY_HEADER]: doorAccessKeyFor(CONTROL_KEY) };
/** What Alice's container shows the door when it asks the model something. */
const ALICE_TOKEN = { authorization: `Bearer ${modelTokenFor(CONTROL_KEY, ALICE)}` };

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const open: Array<http.Server | net.Server> = [];

afterEach(async () => {
  await Promise.all(
    open.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (server instanceof http.Server) server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

function listen(server: http.Server | net.Server): Promise<number> {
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
      headers: { ...KEY, authorization: 'Bearer the-container-key', 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'x'.repeat(300_000) }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ path: '/p/bf-abc/v1/runs?wait=1' });
    expect(alice.seen).toHaveLength(1);
    const [seen] = alice.seen;
    expect(seen?.method).toBe('POST');
    expect(seen?.headers.authorization).toBe('Bearer the-container-key');
    expect(seen?.headers[DOOR_KEY_HEADER]).toBeUndefined(); // the door key stays at the door
    expect(JSON.parse(seen?.body ?? '{}').input).toHaveLength(300_000);
  });

  it('sends each user to their own container and to no other', async () => {
    const alice = await upstream();
    const bob = await upstream();
    const { inbound } = await door({ agents: { [ALICE]: alice.port, [BOB]: bob.port } });

    await (await fetch(`${inbound}/u/${ALICE}/health`, { headers: KEY })).text();
    await (await fetch(`${inbound}/u/${BOB}/v1/models`, { headers: KEY })).text();

    expect(alice.seen.map((s) => s.url)).toEqual(['/health']);
    expect(bob.seen.map((s) => s.url)).toEqual(['/v1/models']);
  });

  it('hands back the answer of the container as it is, errors and redirects included', async () => {
    const alice = await upstream((seen, res) => {
      if (seen.url === '/moved') res.writeHead(302, { location: 'http://elsewhere.invalid/' }).end();
      else res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"Unknown or unconfigured profile"}');
    });
    const { inbound } = await door({ agents: { [ALICE]: alice.port } });

    const missing = await fetch(`${inbound}/u/${ALICE}/p/bf-canary-not-an-agent/v1/models`, { headers: KEY });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Unknown or unconfigured profile' });

    const moved = await fetch(`${inbound}/u/${ALICE}/moved`, { redirect: 'manual', headers: KEY });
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
      const req = http.request({ host: '127.0.0.1', port: Number(new URL(inbound).port), path: `/u/${ALICE}/../${BOB}/health`, method: 'GET', headers: KEY }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });

    expect(status).toBe(200);
    expect(alice.seen.map((s) => s.url)).toEqual([`/../${BOB}/health`]);
  });

  it('passes nothing to a container without the door key, and does not count the try', async () => {
    const alice = await upstream();
    const { inbound, made } = await door({ agents: { [ALICE]: alice.port } });

    for (const headers of [{}, { [DOOR_KEY_HEADER]: 'wrong' }, { [DOOR_KEY_HEADER]: `${doorAccessKeyFor(CONTROL_KEY)}x` }, { [DOOR_KEY_HEADER]: CONTROL_KEY }, { authorization: `Bearer ${doorAccessKeyFor(CONTROL_KEY)}` }] as Array<Record<string, string>>) {
      const response = await fetch(`${inbound}/u/${ALICE}/health`, { headers });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: { code: 'unauthorized' } });
    }
    expect(alice.seen).toHaveLength(0);
    expect(made.activity()).toEqual({});
  });

  it('answers 502, and stays up, when a container answers with something that is no answer', async () => {
    // A container that was taken over can say anything. This one sends a status no server may send.
    const hostile = net.createServer((socket) => {
      socket.once('data', () => socket.end('HTTP/1.1 099 Nonsense\r\ncontent-length: 0\r\n\r\n'));
    });
    const alice = await upstream();
    const { inbound } = await door({ agents: { [BOB]: await listen(hostile), [ALICE]: alice.port } });

    const bad = await fetch(`${inbound}/u/${BOB}/health`, { headers: KEY });
    expect(bad.status).toBe(502);
    expect(await bad.json()).toEqual({ error: { code: 'bad_answer' } });
    // The door still serves everybody else.
    expect((await fetch(`${inbound}/u/${ALICE}/health`, { headers: KEY })).status).toBe(200);
  });

  it('answers 502, not 503, when a container fails after it was given the request', async () => {
    // 503 tells the website that nothing was asked and asking again is safe. That is not so here.
    const dies = net.createServer((socket) => {
      socket.once('data', () => socket.destroy());
    });
    const { inbound } = await door({ agents: { [ALICE]: await listen(dies) } });
    const response = await fetch(`${inbound}/u/${ALICE}/p/bf-x/v1/runs`, { method: 'POST', headers: KEY, body: '{}' });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { code: 'answer_failed' } });
  });

  it('never passes a container\'s own 503 on as one', async () => {
    // Only the door may say "nothing was asked, ask again". A container that says it after
    // it took a question would get the question a second time.
    const alice = await upstream((_seen, res) => res.writeHead(503, { 'content-type': 'application/json' }).end('{}'));
    const { inbound } = await door({ agents: { [ALICE]: alice.port } });
    const response = await fetch(`${inbound}/u/${ALICE}/p/bf-x/v1/runs`, { method: 'POST', headers: KEY, body: '{}' });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: { code: 'answer_failed' } });
    expect(alice.seen).toHaveLength(1);
  });

  it('cuts off an answer from a container that does not end', async () => {
    const endless = await upstream((_seen, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const more = () => {
        while (res.write('x'.repeat(64 * 1024))) {
          // until the door stops taking it
        }
        res.once('drain', more);
      };
      res.on('error', () => undefined);
      more();
    });
    const { inbound } = await door({ agents: { [ALICE]: endless.port }, maxAnswerBytes: 1024 * 1024 });

    const response = await fetch(`${inbound}/u/${ALICE}/v1/runs/run_1`, { headers: KEY });
    let received = 0;
    await expect(
      (async () => {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) received += chunk.byteLength;
      })(),
    ).rejects.toThrow();
    expect(received).toBeLessThanOrEqual(1024 * 1024 + 64 * 1024);
  });

  it('connects only where a user container can be', async () => {
    const elsewhere = await upstream();
    const asked: string[] = [];
    const refusing = await door({
      resolveAgent: () => ({ host: 'localhost', port: elsewhere.port }),
      agentAddressAllowed: (address) => {
        asked.push(address);
        return false;
      },
    });
    // The name of a container that does not run could resolve to anything. It leads nowhere.
    const response = await fetch(`${refusing.inbound}/u/${ALICE}/health`, { headers: { ...KEY, authorization: 'Bearer the-container-key' } });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: { code: 'container_unreachable' } });
    expect(asked).toEqual(['127.0.0.1']);
    expect(elsewhere.seen).toHaveLength(0);

    const allowing = await door({ resolveAgent: () => ({ host: 'localhost', port: elsewhere.port }), agentAddressAllowed: () => true });
    expect((await fetch(`${allowing.inbound}/u/${ALICE}/health`, { headers: KEY })).status).toBe(200);
  });

  it('says 503 when the container does not run', async () => {
    const { inbound } = await door();
    const response = await fetch(`${inbound}/u/${ALICE}/health`, { headers: KEY });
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

    // The access key the website has is not the key to this.
    for (const authorization of [undefined, 'Bearer wrong', `Bearer ${CONTROL_KEY}x`, CONTROL_KEY, `bearer ${CONTROL_KEY}`, `Bearer ${doorAccessKeyFor(CONTROL_KEY)}`]) {
      const response = await fetch(`${inbound}${DOOR_ROUTES.activity}`, { headers: authorization ? { authorization } : {} });
      expect(response.status).toBe(401);
      await response.text();
    }

    await (await fetch(`${inbound}/u/${ALICE}/health`, { headers: KEY })).text();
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
    await (await fetch(`${inbound}/u/${BOB}/health`, { headers: KEY })).text();
    expect(made.activity()).toEqual({ [BOB]: 77 });
  });
});

describe('agent door: the way out', () => {
  it('passes a model request on with the model key in place of the container\'s token', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelPort: model.port });

    const response = await fetch(`${out}/v1/chat/completions?stream=false`, {
      method: 'POST',
      headers: { ...ALICE_TOKEN, cookie: 'a=b', 'content-type': 'application/json', 'x-kept': 'yes' },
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

  it('passes nothing for a caller without a token the agent manager gave out', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelPort: model.port });
    const real = modelTokenFor(CONTROL_KEY, ALICE);
    const attempts = [
      undefined,
      'Bearer held-by-the-agent-door',
      `Bearer ${MODEL_KEY}`,
      `Bearer ${CONTROL_KEY}`,
      `Bearer ${ALICE}`,
      `Bearer ${ALICE}.${'0'.repeat(64)}`,
      `Bearer ${real.replace(ALICE, BOB)}`, // Alice's code under Bob's name
      `Bearer ${modelTokenFor('another-control-key-another-control-key', ALICE)}`,
      real, // no "Bearer"
      `Bearer ${real}x`,
    ];
    for (const authorization of attempts) {
      const response = await fetch(`${out}/v1/models`, { headers: authorization ? { authorization } : {} });
      expect([authorization, response.status]).toEqual([authorization, 401]);
      await response.text();
    }
    expect(model.seen).toHaveLength(0);
    // Every container has a token of its own.
    expect(modelTokenFor(CONTROL_KEY, ALICE)).not.toBe(modelTokenFor(CONTROL_KEY, BOB));
    expect((await fetch(`${out}/v1/models`, { headers: { authorization: `Bearer ${modelTokenFor(CONTROL_KEY, BOB)}` } })).status).toBe(200);
  });

  it('gives one caller only so many connections, and keeps serving the others', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelPort: model.port });
    const port = Number(new URL(out).port);
    // One container opens connections and sends nothing. Another address of the loopback
    // network stands for it here, since every caller in a test comes from this machine.
    const sockets = await Promise.all(
      Array.from(
        { length: 40 },
        () =>
          new Promise<net.Socket>((resolve) => {
            const socket = net.connect({ host: '127.0.0.1', port, localAddress: '127.0.0.2' }, () => resolve(socket));
            socket.on('error', () => resolve(socket));
          }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sockets.filter((socket) => !socket.destroyed && socket.readyState === 'open').length).toBeLessThanOrEqual(16);

    const response = await fetch(`${out}/v1/models`, { headers: ALICE_TOKEN });
    expect(response.status).toBe(200);
    await response.text();
    for (const socket of sockets) socket.destroy();
  });

  it('sends no key when the model server wants none', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelPort: model.port, modelApiKey: null });
    await (await fetch(`${out}/v1/models`, { headers: ALICE_TOKEN })).text();
    expect(model.seen[0]?.headers.authorization).toBeUndefined();
  });

  it('keeps the model server\'s own base path', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelBaseUrl: `http://127.0.0.1:${model.port}/serve/openai/v1/` });
    await (await fetch(`${out}/v1/models`, { headers: ALICE_TOKEN })).text();
    await (await fetch(`${out}/v1`, { headers: ALICE_TOKEN })).text();
    expect(model.seen.map((s) => s.url)).toEqual(['/serve/openai/v1/models', '/serve/openai/v1']);
  });

  it('passes nothing but /v1, and nothing that climbs out of it', async () => {
    const model = await upstream();
    const { model: out } = await door({ modelPort: model.port });
    const port = Number(new URL(out).port);

    const raw = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers: ALICE_TOKEN }, (res) => {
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
    const response = await fetch(`${out}/v1/models`, { headers: ALICE_TOKEN });
    expect(response.status).toBe(404);
    await response.text();
    expect(model.seen).toHaveLength(0);
  });

  it('says 503 when the model server cannot be reached', async () => {
    const { model: out } = await door();
    const response = await fetch(`${out}/v1/models`, { headers: ALICE_TOKEN });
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
    const response = await fetch(`${out}/v1/chat/completions`, { method: 'POST', body: '{}', headers: ALICE_TOKEN });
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
