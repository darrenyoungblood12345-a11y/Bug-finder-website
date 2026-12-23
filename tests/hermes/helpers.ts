import type { HermesConfig } from '../../src/config.ts';

export const GATEWAY = 'http://hermes.example.com';
export const MANAGER = 'http://agents.example.com';
export const SHARED_KEY = 'example-gateway-key-not-real-000000000000';
export const MANAGER_SECRET = 'example-manager-secret-not-real-0000000000';
export const KEY_SECRET = 'example-agent-key-secret-not-real-00000000';

export function hermesConfig(overrides: Partial<HermesConfig> = {}): HermesConfig {
  return { isolation: 'profiles', baseUrl: GATEWAY, apiKey: SHARED_KEY, agentKeySecret: null, managerUrl: MANAGER, managerSecret: MANAGER_SECRET, managerTimeoutMs: 5000, ...overrides };
}

export const MODEL_LIMITS = { contextTokens: 1_048_576, maxOutputTokens: 4096, timeoutMs: 5000 };

export interface Call {
  method: string;
  url: string;
  path: string;
  authorization: string | null;
  redirect: RequestInit['redirect'];
  body: any;
}

/** The text Hermes 0.19.0 puts in place of an answer when the model returned nothing. */
export const NO_REPLY = '\u26a0\ufe0f No reply: the model returned empty content after retries and any fallback providers. Try `continue`, switch model/provider, or inspect the tool output above.';

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** What a run ends as: an answer, or a failure the way Hermes reports its model being down. */
export type RunEnd = string | { failed: string };

export interface FakeRun {
  id: string;
  agent: string;
  body: any;
  status: string;
  output?: string;
  error?: string;
  stopRequested: boolean;
}

export interface FakeHost {
  fetch: typeof fetch;
  calls: Call[];
  /** Homes the manager has created. */
  homes: Set<string>;
  /** Homes the gateway serves. By default every home is served as soon as it exists. */
  served: Set<string>;
  /** When set, a new home is only served after this many requests against it. */
  serveAfterAttempts: number | null;
  managerUp: boolean;
  managerStatus: number | null;
  /** What the manager can do about personal agents: create them, not create them (no instructions), or not know them at all (an older version). */
  personal: 'ready' | 'no-instructions' | 'unknown';
  gatewayUp: boolean;
  /** False imitates a gateway with profile multiplexing off: every name reaches the same default home. */
  multiplex: boolean;
  /** Toolsets the gateway reports as enabled for an agent. */
  toolsets: (agent: string) => string[];
  /** How a run ends. A promise keeps the run "running" until it resolves. */
  answer: (agent: string, body: any) => RunEnd | Promise<RunEnd>;
  /** When true (the default), a stopped run is reported as cancelled at once. */
  cancelOnStop: boolean;
  /** The token counts in the status of every run that has ended. Undefined: none are sent. Hermes 0.19.0 sends them with completed runs only. */
  usage: unknown;
  /** When set, status reads answer with this HTTP status instead. */
  statusReadFails: number | null;
  runs: Map<string, FakeRun>;
  stops: string[];
  deletedSessions: string[];
  /** Sessions that are stored without a run the gateway knows: of runs from before it restarted, or somebody's own. */
  storedSessions: Array<{ agent: string; id: string }>;
  /** When set, listing the sessions answers with this HTTP status instead. */
  sessionListFails: number | null;
  /** The key each agent accepts; by default every agent accepts SHARED_KEY. */
  keyFor: (agent: string) => string;
  runStarts(): Call[];
  managerCalls(): Call[];
}

/** An in-memory stand-in for the agent host: the Hermes gateway (run routes) plus the agent manager. */
export function fakeHost(): FakeHost {
  const attempts = new Map<string, number>();
  let counter = 0;
  const host: FakeHost = {
    calls: [],
    homes: new Set(),
    served: new Set(),
    serveAfterAttempts: null,
    managerUp: true,
    managerStatus: null,
    personal: 'ready',
    gatewayUp: true,
    multiplex: true,
    toolsets: () => ['memory'],
    answer: (agent) => `answer from ${agent}`,
    cancelOnStop: true,
    usage: undefined,
    statusReadFails: null,
    runs: new Map(),
    stops: [],
    deletedSessions: [],
    storedSessions: [],
    sessionListFails: null,
    keyFor: () => SHARED_KEY,
    runStarts: () => host.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/v1/runs')),
    managerCalls: () => host.calls.filter((c) => c.url.startsWith(MANAGER)),
    fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      const headers = new Headers(init.headers);
      const call: Call = {
        method: init.method ?? 'GET',
        url,
        path: new URL(url).pathname,
        authorization: headers.get('authorization'),
        redirect: init.redirect,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
      };
      host.calls.push(call);

      if (url.startsWith(`${MANAGER}/`)) {
        if (!host.managerUp) throw new TypeError('fetch failed');
        if (call.authorization !== `Bearer ${MANAGER_SECRET}`) return json({ error: { code: 'unauthorized' } }, 401);
        if (host.managerStatus !== null) return json({ error: { code: 'template_missing' } }, host.managerStatus);
        if (call.path === '/v1/health' && call.method === 'GET') return json({ ok: true, template_present: true });
        if (call.path === '/v1/health/personal' && call.method === 'GET' && host.personal !== 'unknown') return json({ ok: host.personal === 'ready' });
        const match = /^\/v1\/agents\/([^/]+)$/.exec(call.path);
        if (!match || call.method !== 'PUT') return json({ error: { code: 'not_found' } }, 404);
        const name = decodeURIComponent(match[1] as string);
        const created = !host.homes.has(name);
        if (name.startsWith('bfp-') && host.personal === 'unknown') return json({ error: { code: 'invalid_name' } }, 400);
        if (name.startsWith('bfp-') && created && host.personal === 'no-instructions') return json({ error: { code: 'personal_instructions_missing' } }, 503);
        host.homes.add(name);
        if (host.serveAfterAttempts === null) host.served.add(name);
        return json({ name, created }, created ? 201 : 200);
      }

      if (url.startsWith(`${GATEWAY}/`)) {
        if (!host.gatewayUp) throw new TypeError('fetch failed');
        if (call.path === '/health') return json({ status: 'ok' });
        const match = /^\/p\/([^/]+)(\/.*)$/.exec(call.path);
        if (!match) return json({ error: 'not found' }, 404);
        const agent = decodeURIComponent(match[1] as string);
        const route = match[2] as string;
        // The real gateway looks the profile up before it checks the key.
        if (host.multiplex) {
          if (host.serveAfterAttempts !== null && host.homes.has(agent) && !host.served.has(agent)) {
            const seen = (attempts.get(agent) ?? 0) + 1;
            attempts.set(agent, seen);
            if (seen > host.serveAfterAttempts) host.served.add(agent);
          }
          if (!host.served.has(agent)) return json({ error: 'Unknown or unconfigured profile' }, 404);
        }
        if (call.authorization !== `Bearer ${host.keyFor(agent)}`) return json({ error: 'unauthorized' }, 401);

        if (call.method === 'GET' && route === '/v1/models') return json({ object: 'list', data: [{ id: agent }] });
        if (call.method === 'GET' && route === '/v1/toolsets') {
          const enabled = host.toolsets(agent);
          return json({ object: 'list', platform: 'api_server', data: ['web', 'terminal', 'file', 'memory', 'cronjob', ...enabled].filter((n, i, all) => all.indexOf(n) === i).map((name) => ({ name, enabled: enabled.includes(name), tools: [] })) });
        }
        if (call.method === 'POST' && route === '/v1/runs') {
          counter += 1;
          const run: FakeRun = { id: `run_test${String(counter).padStart(4, '0')}`, agent, body: call.body, status: 'running', stopRequested: false };
          host.runs.set(run.id, run);
          void Promise.resolve()
            .then(() => host.answer(agent, call.body))
            .then((end) => {
              if (run.status !== 'running' && run.status !== 'stopping') return;
              if (run.stopRequested) run.status = 'cancelled';
              else if (typeof end === 'string') Object.assign(run, { status: 'completed', output: end });
              else Object.assign(run, { status: 'failed', error: end.failed });
            });
          return json({ run_id: run.id, status: 'started' }, 202);
        }
        const runRoute = /^\/v1\/runs\/([^/]+)(\/stop)?$/.exec(route);
        if (runRoute) {
          const run = host.runs.get(runRoute[1] as string);
          if (!run) return json({ error: { code: 'run_not_found' } }, 404);
          if (runRoute[2] && call.method === 'POST') {
            host.stops.push(run.id);
            if (run.status === 'running') {
              run.stopRequested = true;
              run.status = host.cancelOnStop ? 'cancelled' : 'stopping';
            }
            return json({ run_id: run.id, status: 'stopping' });
          }
          if (call.method === 'GET') {
            if (host.statusReadFails !== null) return json({ error: 'unavailable' }, host.statusReadFails);
            return json({ object: 'hermes.run', run_id: run.id, status: run.status, session_id: run.id, ...(run.output !== undefined ? { output: run.output } : {}), ...(run.error !== undefined ? { error: run.error } : {}), ...(host.usage !== undefined && ['completed', 'failed', 'cancelled'].includes(run.status) ? { usage: host.usage } : {}) });
          }
        }
        if (call.method === 'GET' && route === '/api/sessions') {
          if (host.sessionListFails !== null) return json({ error: 'unavailable' }, host.sessionListFails);
          const stored = [...host.runs.values(), ...host.storedSessions].filter((s) => s.agent === agent && !host.deletedSessions.includes(s.id));
          const page = new URL(url).searchParams;
          const [limit, offset] = [Math.min(Number(page.get('limit') ?? 50), 200), Number(page.get('offset') ?? 0)];
          const data = stored.slice(offset, offset + limit).map((s) => ({ object: 'hermes.session', id: s.id }));
          return json({ object: 'list', data, limit, offset, has_more: data.length === limit });
        }
        const session = /^\/api\/sessions\/([^/]+)$/.exec(route);
        if (session && call.method === 'DELETE') {
          host.deletedSessions.push(session[1] as string);
          return json({ object: 'hermes.session.deleted', id: session[1], deleted: true });
        }
        return json({ error: 'not found' }, 404);
      }
      throw new TypeError(`unexpected request to ${url}`);
    }) as typeof fetch,
  };
  return host;
}

/** A clock that only moves when something sleeps (each sleep takes one real millisecond), so timeouts can be tested without waiting. */
export function fakeTime() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    },
  };
}

export const CHAT = { system: 'site rules', messages: [{ role: 'user' as const, content: 'What changed?' }] };
