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
 * It runs in a container of its own and must not need anything but Node: no imports from the
 * rest of the site, no packages.
 */
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';

/** The shape of a user container's name (src/hermes/names.ts). Repeated here: the door imports nothing. */
const USER_CONTAINER = /^bfu-[0-9a-f]{24}$/;
const INBOUND_ROUTE = /^\/u\/([^/?#]+)(\/[^#]*)$/;
const MODEL_ROUTE = /^\/v1(\/[^#]*)?$/;
/** Headers that belong to one connection and are never passed on. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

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

/**
 * Passes one request on and its answer back, as they come: nothing is held in memory, so a
 * long prompt or a long answer costs the door nothing. Redirects are not followed; an answer
 * that is one is handed back as it is.
 */
function pass(req: IncomingMessage, res: ServerResponse, to: { secure: boolean; host: string; port: string | number; path: string }, headers: http.OutgoingHttpHeaders, unreachable: string): void {
  const send = to.secure ? https.request : http.request;
  const upstream = send({ host: to.host, port: to.port, path: to.path, method: req.method, headers, agent: false }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, passedHeaders(answer.headers, new Set()));
    answer.pipe(res);
    answer.on('error', () => res.destroy());
  });
  upstream.on('error', () => refuse(res, 503, unreachable));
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
  const lastAsked = new Map<string, number>();

  const inbound = http.createServer((req, res) => {
    const url = req.url ?? '';
    if (url === DOOR_ROUTES.health) return sendJson(res, 200, { ok: true });
    if (url === DOOR_ROUTES.activity) {
      const given = req.headers.authorization;
      if (!timingSafeEqual(digest(typeof given === 'string' ? given : ''), controlToken)) return refuse(res, 401, 'unauthorized');
      return sendJson(res, 200, { now: now(), containers: Object.fromEntries(lastAsked) });
    }
    const match = INBOUND_ROUTE.exec(url);
    const container = match?.[1];
    const path = match?.[2];
    if (container === undefined || path === undefined || !USER_CONTAINER.test(container)) return refuse(res, 404, 'not_found');
    lastAsked.set(container, now());
    res.on('close', () => lastAsked.set(container, now()));
    const { host, port } = resolveAgent(container);
    // Where the request goes is built from the checked name and the fixed port only. The path
    // is given to the gateway as it came: it cannot change the destination.
    pass(req, res, { secure: false, host, port, path }, passedHeaders(req.headers, new Set(['host'])), 'container_unreachable');
  });

  const model = http.createServer((req, res) => {
    if (options.frontAddress && req.socket.localAddress === options.frontAddress) return refuse(res, 404, 'not_found');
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
    server.headersTimeout = 30_000;
    server.requestTimeout = 300_000;
  }

  return { inbound, model, activity: () => Object.fromEntries(lastAsked) };
}
