/**
 * The agent door: the only way into, and out of, the containers that hold the users' agents
 * (AGENT_ISOLATION=containers, see deploy/hermes/README.md).
 *
 * Every user's container sits on a private network of its own with no route anywhere. The
 * door is attached to each of those networks and does two things, on two listeners:
 *
 *  - inbound: the website's requests, `/u/<user container>/<path>`, are passed to that
 *    container's Hermes gateway and to nothing else. This listener is bound to the door's
 *    address on the network it was started on, so a user's container cannot reach it.
 *  - model: what a container sends to `/v1/...` is passed to the one configured model server.
 *    The door puts the model server's key on the request itself, so no container holds it.
 *
 * Both ways need a key. The website and the agent manager show the door's access key; a
 * container shows a token of its own that the agent manager gave it when it was started.
 *
 * What is on the other side of either listener may be hostile: an answer from a container is
 * passed back but never trusted, and no number of connections or bytes from one container
 * may take the door away from the others.
 *
 * It runs in a container of its own and must not need anything but Node: no imports from the
 * rest of the site, no packages.
 */
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import type net from 'node:net';

/** The shape of a user container's name (src/hermes/names.ts). Repeated here: the door imports nothing. */
const USER_CONTAINER = /^bfu-[0-9a-f]{24}$/;
const INBOUND_ROUTE = /^\/u\/([^/?#]+)(\/[^#]*)$/;
const MODEL_ROUTE = /^\/v1(\/[^#]*)?$/;
/** Headers that belong to one connection and are never passed on. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/** The header the website and the agent manager show the door's access key in. It is not passed on. */
export const DOOR_KEY_HEADER = 'x-bugfinder-door-key';

/**
 * The key that lets the website and the agent manager through to the users' containers. It is
 * made from the door's control key, which only the agent manager shows (for who used which
 * container) and which the containers' model tokens are made with: whoever learns this one
 * learns neither of those. Repeated in src/hermes/names.ts.
 */
export function doorAccessKeyFor(controlKey: string): string {
  return createHmac('sha256', controlKey).update('bug-finder-door-access:v1', 'utf8').digest('hex');
}
/** Most that one answer from a container may be. An agent's answer is text; this is far more than any. */
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
/** Most containers the door remembers the last use of. */
const MAX_REMEMBERED = 4096;
/** Most connections at the same time: from the website, from all containers, and from one container. */
const MAX_INBOUND_CONNECTIONS = 1024;
const MAX_MODEL_CONNECTIONS = 256;
const MAX_MODEL_CONNECTIONS_PER_SOURCE = 16;
const MAX_HEADER_BYTES = 16 * 1024;

/**
 * What a user's container shows at the model listener: its name and a code only the door and
 * the agent manager can make. Repeated in src/hermes/names.ts, since the door imports nothing.
 */
export function modelTokenFor(controlKey: string, container: string): string {
  return `${container}.${createHmac('sha256', controlKey).update(`bug-finder-door-model:v1:${container}`, 'utf8').digest('hex')}`;
}

export const DOOR_ROUTES = {
  health: '/_door/health',
  activity: '/_door/activity',
  user: (container: string, path: string) => `/u/${container}${path}`,
} as const;

export interface DoorOptions {
  /** The model server's base URL, as the website has it in MODEL_BASE_URL (it ends in /v1). */
  modelBaseUrl: string;
  /** Sent to the model server as a bearer token. Null when the model server wants none. */
  modelApiKey: string | null;
  /** Bearer token for the door's own routes under /_door/ (who has used which container, and when). */
  controlKey: string;
  /** Port of the Hermes gateway in every user container. */
  agentPort?: number;
  /**
   * The door's own address on the network it was started on. When set, the model listener
   * refuses what arrives there: model requests only ever come from a user's network.
   */
  frontAddress?: string | null;
  /**
   * Says whether an address a container's name resolved to may be connected to. The door
   * passes one that tells its users' networks from everything else, so that the name of a
   * container that does not run can never lead anywhere but to "not reachable".
   */
  agentAddressAllowed?: (address: string) => boolean;
  /** Most bytes of one answer from a container that are passed back. */
  maxAnswerBytes?: number;
  /** Test hooks. */
  resolveAgent?: (container: string) => { host: string; port: number };
  now?: () => number;
  log?: (line: string) => void;
}

export interface Door {
  /** For the website and the agent manager. Bind it to the front network only. */
  inbound: http.Server;
  /** For the user containers. */
  model: http.Server;
  /** When each user container was last asked something through the door (epoch milliseconds). */
  activity(): Record<string, number>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function refuse(res: ServerResponse, status: number, code: string): void {
  sendJson(res, status, { error: { code } });
}

function passedHeaders(source: http.IncomingHttpHeaders, drop: ReadonlySet<string>): http.OutgoingHttpHeaders {
  const named = new Set<string>();
  const connection = source.connection;
  for (const token of (Array.isArray(connection) ? connection.join(',') : (connection ?? '')).split(',')) {
    if (token.trim()) named.add(token.trim().toLowerCase());
  }
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || HOP_BY_HOP.has(name) || named.has(name) || drop.has(name)) continue;
    headers[name] = value;
  }
  return headers;
}

interface Destination {
  secure: boolean;
  host: string;
  port: string | number;
  path: string;
  /** How the host's name is looked up, when not in the usual way. */
  lookup?: net.LookupFunction;
  /** Most bytes of the answer that are passed back. */
  maxAnswerBytes?: number;
  /**
   * True on the way to a container: its own 503 is passed back as 502. To the website a 503
   * from the door means "nothing was asked, ask again", and only the door may say that.
   */
  no503?: boolean;
}

/**
 * Passes one request on and its answer back, as they come: nothing is held in memory, so a
 * long prompt or a long answer costs the door nothing. Redirects are not followed; an answer
 * that is one is handed back as it is.
 *
 * When the other side could not be connected to at all, the answer is 503 with `unreachable`:
 * nothing was asked of it, so asking again is safe. When it failed after that, the answer is
 * 502: it may have begun to work on the request.
 */
function pass(req: IncomingMessage, res: ServerResponse, to: Destination, headers: http.OutgoingHttpHeaders, unreachable: string): void {
  const send = to.secure ? https.request : http.request;
  let connected = false;
  const upstream = send({ host: to.host, port: to.port, path: to.path, method: req.method, headers, agent: false, lookup: to.lookup, maxHeaderSize: MAX_HEADER_BYTES }, (answer) => {
    const status = answer.statusCode ?? 0;
    // Whatever answered may be hostile. A status that is not one is not passed back as one.
    if (!Number.isInteger(status) || status < 200 || status > 599) {
      answer.destroy();
      return refuse(res, 502, 'bad_answer');
    }
    if (to.no503 && status === 503) {
      answer.destroy();
      return refuse(res, 502, 'answer_failed');
    }
    try {
      res.writeHead(status, passedHeaders(answer.headers, new Set()));
    } catch {
      answer.destroy();
      return refuse(res, 502, 'bad_answer');
    }
    let passed = 0;
    answer.on('data', (chunk: Buffer) => {
      passed += chunk.length;
      if (to.maxAnswerBytes !== undefined && passed > to.maxAnswerBytes) {
        // Cut off in the middle: the reader sees a broken answer, not a complete one.
        answer.destroy();
        res.destroy();
        return;
      }
      if (!res.write(chunk)) {
        answer.pause();
        res.once('drain', () => answer.resume());
      }
    });
    answer.on('end', () => res.end());
    answer.on('error', () => res.destroy());
  });
  upstream.on('socket', (socket) => {
    if (socket.connecting) socket.once('connect', () => (connected = true));
    else connected = true;
  });
  upstream.on('error', () => refuse(res, connected ? 502 : 503, connected ? 'answer_failed' : unreachable));
  // Whoever asked has gone: the other side is not left working for nobody.
  res.on('close', () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.on('error', () => upstream.destroy());
  req.pipe(upstream);
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function createDoor(options: DoorOptions): Door {
  const now = options.now ?? Date.now;
  const agentPort = options.agentPort ?? 8642;
  const resolveAgent = options.resolveAgent ?? ((container: string) => ({ host: container, port: agentPort }));
  const modelBase = new URL(options.modelBaseUrl);
  if (modelBase.protocol !== 'http:' && modelBase.protocol !== 'https:') throw new Error('the model address must be an http or https URL');
  if (modelBase.username || modelBase.password || modelBase.search || modelBase.hash) throw new Error('the model address must not contain credentials, a query or a fragment');
  if (options.controlKey.length < 32) throw new Error('the door control key must be at least 32 characters');
  const modelPath = modelBase.pathname.replace(/\/+$/, '');
  const controlToken = digest(`Bearer ${options.controlKey}`);
  const doorKey = digest(doorAccessKeyFor(options.controlKey));
  const lastAsked = new Map<string, number>();
  const sameAs = (given: unknown, expected: Buffer) => timingSafeEqual(digest(typeof given === 'string' ? given : ''), expected);

  /** Remembers that a container was asked something now. The oldest is forgotten when there are too many. */
  function asked(container: string): void {
    lastAsked.delete(container);
    lastAsked.set(container, now());
    if (lastAsked.size > MAX_REMEMBERED) lastAsked.delete(lastAsked.keys().next().value as string);
  }

  /** Looks a container's name up, and refuses an address that is not on one of the users' networks. */
  const lookup: net.LookupFunction | undefined =
    options.agentAddressAllowed === undefined
      ? undefined
      : (hostname, lookupOptions, callback) => {
          // Node asks for one address or for all of them, depending on its version and settings.
          const answer = callback as (error: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;
          dns.lookup(hostname, { family: 4, all: true }, (error, found) => {
            const allowed = error ? [] : found.filter((one) => options.agentAddressAllowed?.(one.address));
            const first = allowed[0];
            if (first === undefined) return answer(Object.assign(new Error('the name does not lead to a user container'), { code: 'ENOTFOUND' }), lookupOptions.all ? [] : '', 4);
            if (lookupOptions.all) answer(null, allowed);
            else answer(null, first.address, 4);
          });
        };

  const inbound = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    const url = req.url ?? '';
    if (url === DOOR_ROUTES.health) return sendJson(res, 200, { ok: true });
    if (url === DOOR_ROUTES.activity) {
      if (!sameAs(req.headers.authorization, controlToken)) return refuse(res, 401, 'unauthorized');
      return sendJson(res, 200, { now: now(), containers: Object.fromEntries(lastAsked) });
    }
    const match = INBOUND_ROUTE.exec(url);
    const container = match?.[1];
    const path = match?.[2];
    if (container === undefined || path === undefined || !USER_CONTAINER.test(container)) return refuse(res, 404, 'not_found');
    // Only the website and the agent manager get further. Without this, anything that reaches
    // this port could keep a container counted as in use, and reach a gateway's open routes.
    if (!sameAs(req.headers[DOOR_KEY_HEADER], doorKey)) return refuse(res, 401, 'unauthorized');
    asked(container);
    res.on('close', () => asked(container));
    const { host, port } = resolveAgent(container);
    // Where the request goes is built from the checked name and the fixed port only. The path
    // is given to the gateway as it came: it cannot change the destination.
    pass(req, res, { secure: false, host, port, path, lookup, maxAnswerBytes: options.maxAnswerBytes ?? MAX_ANSWER_BYTES, no503: true }, passedHeaders(req.headers, new Set(['host', DOOR_KEY_HEADER])), 'container_unreachable');
  });

  /** The user container a model request comes from, by the token it shows. Null when it shows none that the manager gave out. */
  function modelCaller(header: unknown): string | null {
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    const container = token.slice(0, token.indexOf('.'));
    if (!USER_CONTAINER.test(container)) return null;
    return sameAs(token, digest(modelTokenFor(options.controlKey, container))) ? container : null;
  }

  const model = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    if (options.frontAddress && req.socket.localAddress === options.frontAddress) return refuse(res, 404, 'not_found');
    if (modelCaller(req.headers.authorization) === null) return refuse(res, 401, 'unauthorized');
    const match = MODEL_ROUTE.exec(req.url ?? '');
    if (!match) return refuse(res, 404, 'not_found');
    const rest = match[1] ?? '';
    const cut = rest.indexOf('?');
    const target = new URL(modelBase.origin);
    target.pathname = `${modelPath}${cut === -1 ? rest : rest.slice(0, cut)}`;
    target.search = cut === -1 ? '' : rest.slice(cut);
    // A path that climbs out of the model's base (/v1/../admin) is not passed on.
    if (target.pathname !== modelPath && !target.pathname.startsWith(`${modelPath}/`)) return refuse(res, 404, 'not_found');
    // Whatever key the container sent is dropped: the door's own is the only one that travels.
    const headers = passedHeaders(req.headers, new Set(['host', 'authorization', 'cookie']));
    if (options.modelApiKey) headers.authorization = `Bearer ${options.modelApiKey}`;
    const secure = target.protocol === 'https:';
    pass(req, res, { secure, host: target.hostname, port: target.port || (secure ? 443 : 80), path: `${target.pathname}${target.search}` }, headers, 'model_unreachable');
  });

  for (const server of [inbound, model]) {
    server.on('clientError', (_error, socket) => socket.destroy());
    // An answer from the model can take many minutes to begin. Receiving a request may not.
    server.headersTimeout = 10_000;
    server.requestTimeout = 300_000;
  }
  inbound.maxConnections = MAX_INBOUND_CONNECTIONS;
  model.maxConnections = MAX_MODEL_CONNECTIONS;
  // One container opening connections without end takes only its own share of them.
  const open = new Map<string, number>();
  model.on('connection', (socket) => {
    const source = socket.remoteAddress ?? '';
    const count = (open.get(source) ?? 0) + 1;
    if (count > MAX_MODEL_CONNECTIONS_PER_SOURCE) {
      socket.destroy();
      return;
    }
    open.set(source, count);
    socket.once('close', () => {
      const left = (open.get(source) ?? 1) - 1;
      if (left > 0) open.set(source, left);
      else open.delete(source);
    });
  });

  return { inbound, model, activity: () => Object.fromEntries(lastAsked) };
}
