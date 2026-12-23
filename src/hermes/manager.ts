/**
 * The agent manager: a small service on the agent host that creates Hermes agent homes.
 *
 * It exists so that the website never gets a shell, a file system or the `hermes` command on
 * the agent host. The only thing a caller can ask for is "make sure the agent named X exists",
 * where X must have the exact shape the site uses. The manager then runs one fixed command,
 *   hermes profile create <name> --clone-from <template> --no-alias
 * so every agent starts as a copy of a template the operator prepared (model endpoint, tools,
 * SOUL.md), with an empty memory. Before a home is marked ready, the manager itself writes
 * the template's settings and identity into it. Nothing in the request chooses a path, a
 * flag, a template or a command. The one thing that depends on the request is which of the
 * template's two sets of standing instructions a new home gets, and that follows from the
 * kind of the validated name alone (see names.ts).
 *
 * It must run as the same account, with the same HERMES_HOME, as the Hermes gateway.
 */
import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { ContainerError } from './containers.ts';
import type { ContainerProvisioner } from './containers.ts';
import { agentKeyFor, agentKindOf, isAgentName, isUserContainerName } from './names.ts';
import { readProfileStats, statsAgentNames, statsReply } from './stats-read.ts';
import type { HostStatsRead } from './stats-read.ts';
import type { AgentKind } from './names.ts';

export const MANAGER_ROUTES = {
  health: '/v1/health',
  /** Whether a personal agent could be created. Apart from `health`, which is about project agents. */
  personalHealth: '/v1/health/personal',
  agent: (name: string) => `/v1/agents/${encodeURIComponent(name)}`,
  /** With one container per user: the agent `name` in the container of one user. */
  userAgent: (container: string, name: string) => `/v1/users/${encodeURIComponent(container)}/agents/${encodeURIComponent(name)}`,
  /**
   * For the stats page, read-only: the storage and the memory of the agents named, each as one
   * `agent` in the query. `stats` is for agents kept as profiles, `userStats` for one user's container.
   */
  stats: (names: readonly string[]) => `/v1/stats?${statsQuery(names)}`,
  userStats: (container: string, names: readonly string[]) => `/v1/users/${encodeURIComponent(container)}/stats?${statsQuery(names)}`,
} as const;

const statsQuery = (names: readonly string[]) => names.map((name) => `agent=${encodeURIComponent(name)}`).join('&');

/** Written into an agent's home once it is fully set up. */
export const AGENT_MARKER_FILE = '.bug-finder-agent';
const MIN_SECRET_LENGTH = 32;
/** The template's file with the standing instructions of a personal agent. */
export const PERSONAL_INSTRUCTIONS_FILE = 'SOUL.personal.md';
/**
 * What every agent home must share with the template: its settings (model, tools) and its
 * identity. `from` is the file in the template, `to` the file in the agent's home. Hermes
 * reads the identity from SOUL.md in either kind of home.
 */
const TEMPLATE_FILES: Record<AgentKind, ReadonlyArray<{ from: string; to: string }>> = {
  project: [{ from: 'config.yaml', to: 'config.yaml' }, { from: 'SOUL.md', to: 'SOUL.md' }],
  personal: [{ from: 'config.yaml', to: 'config.yaml' }, { from: PERSONAL_INSTRUCTIONS_FILE, to: 'SOUL.md' }],
};
/** Hermes' memory files, which `profile create --clone-from` copies along with the rest. */
const MEMORY_FILES = ['MEMORY.md', 'USER.md'];
/** Settings that belong to the shared gateway listener, never to a single agent's home. */
const LISTENER_ENV_KEYS = /^\s*(?:export\s+)?API_SERVER_(?:ENABLED|KEY|PORT|HOST|CORS_ORIGINS|MODEL_NAME)\s*=/;

export type HermesRun = (args: string[], options: { timeoutMs: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

export class AgentProvisionError extends Error {
  readonly code: 'invalid_name' | 'template_missing' | 'personal_instructions_missing' | 'create_failed';
  constructor(code: AgentProvisionError['code'], message: string) {
    super(message);
    this.name = 'AgentProvisionError';
    this.code = code;
  }
}

export interface ProvisionerOptions {
  /** The Hermes home that holds `profiles/`. The same one the gateway runs with. */
  hermesHome: string;
  /** Name of the profile every agent is cloned from. */
  templateProfile: string;
  run: HermesRun;
  /**
   * Set only for Hermes versions that give every agent its own API key: the key derived from
   * this secret is written into each agent's `.env`. Leave null for versions where the
   * gateway's one key covers every agent (there, a key in an agent's home is a config error).
   */
  agentKeySecret?: string | null;
  createTimeoutMs?: number;
  logger?: { info(msg: string): void; warn(msg: string): void };
}

export interface AgentProvisioner {
  /** Whether the template has every file an agent of this kind is set up from. A project's agent when no kind is given. */
  templatePresent(kind?: AgentKind): boolean;
  /**
   * Makes sure the agent's home exists and is set up. Safe to repeat. One creation runs at a
   * time. For a home that exists already, brings its key settings in line with the current
   * configuration, leaving its memory alone.
   */
  ensure(name: string): Promise<{ created: boolean }>;
  /**
   * Brings the key settings of every home that is set up in line with the current configuration (run at start).
   * `failed` counts homes that could not be: each is logged, and its files are as they were.
   */
  reconcileAll(): Promise<{ checked: number; updated: number; failed: number }>;
  /** For the stats page: the size of the homes of the agents named, and their memory. Only reads; a name without a home reads as not set up. `caller` aborts when nobody waits for it any more. */
  readStats(names: string[], caller?: AbortSignal): Promise<HostStatsRead>;
}

/** The only variables the `hermes` command gets: none of the manager's own secrets. */
const PASSED_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'VIRTUAL_ENV'];

export function defaultHermesRun(bin: string, hermesHome: string, source: NodeJS.ProcessEnv = process.env): HermesRun {
  const env: NodeJS.ProcessEnv = { HERMES_HOME: hermesHome };
  for (const key of PASSED_ENV) if (source[key] !== undefined) env[key] = source[key];
  return (args, options) =>
    new Promise((resolve) => {
      execFile(
        bin,
        args,
        { env, timeout: options.timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1) : 0;
          resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
}

/**
 * Removes whatever is at a path: a file, a link (never what it points to), or a directory with
 * everything in it, also one that was copied together with a read-only mode. It goes by what
 * the entry itself is, so a link that leads nowhere or to itself is no obstacle.
 */
function removeEntry(target: string): void {
  const entry = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isDirectory()) return fs.unlinkSync(target);
  fs.chmodSync(target, 0o700);
  for (const name of fs.readdirSync(target)) removeEntry(path.join(target, name));
  fs.rmdirSync(target);
}

export function createAgentProvisioner(options: ProvisionerOptions): AgentProvisioner {
  const profilesDir = path.join(options.hermesHome, 'profiles');
  const templateDir = path.join(profilesDir, options.templateProfile);
  const createTimeoutMs = options.createTimeoutMs ?? 120_000;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(options.templateProfile)) throw new Error('the template profile name is not a valid Hermes profile name');
  if (options.templateProfile === 'default' || isAgentName(options.templateProfile)) throw new Error('the template profile must not be "default" or an agent');
  let queue: Promise<unknown> = Promise.resolve();

  /**
   * Brings the agent's .env to what it must hold: no listener settings, plus its own key when
   * keys are per agent, derived from the current secret. Every other line is kept. The file is
   * replaced in one step, and only when it differs. Returns true when it was rewritten.
   */
  function writeAgentEnv(agentDir: string, name: string): boolean {
    const file = path.join(agentDir, '.env');
    let current: string | null = null;
    try {
      current = fs.readFileSync(file, 'utf8');
    } catch (error) {
      // Only a file that is not there may be written anew. One that is there and cannot be read
      // holds settings that would be lost.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const kept = (current ?? '').split('\n').filter((line) => !LISTENER_ENV_KEYS.test(line));
    while (kept.length > 0 && kept[kept.length - 1]?.trim() === '') kept.pop();
    if (options.agentKeySecret) kept.push(`API_SERVER_KEY=${agentKeyFor(options.agentKeySecret, name)}`);
    const wanted = `${kept.join('\n')}\n`;
    if (current === wanted) return false;
    const staged = `${file}.new`;
    try {
      fs.writeFileSync(staged, wanted, { mode: 0o600 });
      fs.chmodSync(staged, 0o600);
      fs.renameSync(staged, file);
    } catch (error) {
      // The staged file holds the agent's key: it must not be left in the home.
      fs.rmSync(staged, { force: true });
      throw error;
    }
    return true;
  }

  /**
   * Whether the home carries the marker of a finished setup. Throws when that cannot be told: a
   * home taken for unfinished gets its memory cleared.
   */
  function isSetUp(agentDir: string): boolean {
    return fs.statSync(path.join(agentDir, AGENT_MARKER_FILE), { throwIfNoEntry: false }) !== undefined;
  }

  /**
   * For a home that is already set up: only its .env is brought in line (after the per-agent
   * key secret was rotated, or the key mode changed). Its memory and everything else stay.
   */
  function reconcile(name: string, agentDir: string): boolean {
    const changed = writeAgentEnv(agentDir, name);
    if (changed) options.logger?.info(`agent ${name}: key settings brought up to date`);
    return changed;
  }

  /**
   * Puts the template's settings and identity into the home, byte for byte. The settings are
   * what limit an agent to its memory tool, so they are never taken on trust from whatever a
   * creation left behind (Hermes rewrites the file when it clones, and a creation that was
   * cut short can leave it missing or half written): this process writes them itself.
   */
  function installTemplateFiles(agentDir: string, kind: AgentKind): void {
    for (const { from, to } of TEMPLATE_FILES[kind]) {
      const target = path.join(agentDir, to);
      const staged = `${target}.new`;
      fs.copyFileSync(path.join(templateDir, from), staged);
      fs.chmodSync(staged, 0o600);
      fs.renameSync(staged, target);
    }
    // A home has one set of instructions, its SOUL.md. Whatever the clone brought along under
    // the name of the template's other file (it need not be a file) has no use there.
    removeEntry(path.join(agentDir, PERSONAL_INSTRUCTIONS_FILE));
  }

  /** A new agent starts with no memory of its own, whatever the template's memory holds. */
  function clearMemory(agentDir: string): void {
    for (const file of MEMORY_FILES) fs.rmSync(path.join(agentDir, 'memories', file), { force: true });
  }

  function inTemplate(file: string): boolean {
    try {
      return fs.statSync(path.join(templateDir, file), { throwIfNoEntry: false })?.isFile() === true;
    } catch {
      // Something is there that cannot be read as a file, such as a link that leads to itself.
      return false;
    }
  }

  function templatePresent(kind: AgentKind = 'project'): boolean {
    return TEMPLATE_FILES[kind].every(({ from }) => inTemplate(from));
  }

  /** Refuses to set up a home the template cannot fully supply. The other kind's instructions never stand in. */
  function requireTemplate(kind: AgentKind): void {
    if (templatePresent(kind)) return;
    if (kind === 'personal' && templatePresent('project')) {
      const message = `The template profile "${options.templateProfile}" lacks ${PERSONAL_INSTRUCTIONS_FILE}, so no personal agent can be created. Copy it there from deploy/hermes.`;
      options.logger?.warn(message);
      throw new AgentProvisionError('personal_instructions_missing', message);
    }
    throw new AgentProvisionError('template_missing', `The template profile "${options.templateProfile}" does not exist on the agent host, or lacks ${TEMPLATE_FILES[kind].map(({ from }) => from).join(' or ')}.`);
  }

  async function ensureNow(name: string, kind: AgentKind): Promise<{ created: boolean }> {
    const agentDir = path.join(profilesDir, name);
    if (isSetUp(agentDir)) {
      reconcile(name, agentDir);
      return { created: false };
    }
    requireTemplate(kind);

    let created = false;
    if (!fs.existsSync(agentDir)) {
      const result = await options.run(['profile', 'create', name, '--clone-from', options.templateProfile, '--no-alias'], { timeoutMs: createTimeoutMs });
      if (result.code !== 0 || !fs.statSync(agentDir, { throwIfNoEntry: false })?.isDirectory()) {
        options.logger?.warn(`agent ${name}: profile create ended with code ${result.code}: ${result.stderr.trim().slice(-500)}`);
        throw new AgentProvisionError('create_failed', 'The agent home could not be created.');
      }
      created = true;
    }
    // Reached for a new home, and for one left behind by a creation that was cut short. Such a
    // home has never been used (the site only talks to an agent after this call succeeds), so
    // it is brought to a known state here, and only then marked ready.
    installTemplateFiles(agentDir, kind);
    clearMemory(agentDir);
    writeAgentEnv(agentDir, name);
    fs.writeFileSync(path.join(agentDir, AGENT_MARKER_FILE), `${JSON.stringify({ version: 1, template: options.templateProfile })}\n`, { mode: 0o600 });
    options.logger?.info(`agent ${name}: ${created ? 'created' : 'setup completed'}`);
    return { created };
  }

  /** Runs one piece of work after the ones before it, so homes are only ever changed one at a time. */
  function inTurn<T>(work: () => T | Promise<T>): Promise<T> {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  }

  function reconcileAllNow(): { checked: number; updated: number; failed: number } {
    let checked = 0;
    let updated = 0;
    let failed = 0;
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(profilesDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') options.logger?.warn(`the agent homes could not be listed, so none was checked: ${err instanceof Error ? err.message : String(err)}`);
      return { checked, updated, failed };
    }
    for (const name of entries) {
      const agentDir = path.join(profilesDir, name);
      if (!isAgentName(name)) continue;
      try {
        if (!isSetUp(agentDir)) continue;
        checked += 1;
        if (reconcile(name, agentDir)) updated += 1;
      } catch (err) {
        failed += 1;
        options.logger?.warn(`agent ${name}: key settings could not be brought up to date: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { checked, updated, failed };
  }

  return {
    templatePresent,
    ensure(name) {
      const kind = agentKindOf(name);
      if (kind === null) return Promise.reject(new AgentProvisionError('invalid_name', 'Not an agent name.'));
      return inTurn(() => ensureNow(name, kind));
    },
    reconcileAll: () => inTurn(reconcileAllNow),
    readStats: (names, caller) => readProfileStats(profilesDir, names, caller),
  };
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function sendError(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return reply.code(status).type('application/json').send({ error: { code, message } });
}

/** Why a container could not serve, as an HTTP status. What is the caller's doing is a 4xx; the rest means "not now". */
function containerStatus(code: ContainerError['code']): number {
  return code === 'invalid_name' ? 400 : 503;
}

/** Aborts when the connection of the request closes: nobody reads the answer after that. */
function whenGone(reply: FastifyReply): AbortSignal {
  const gone = new AbortController();
  reply.raw.once('close', () => gone.abort());
  return gone.signal;
}

/**
 * The manager serves agents in one of two ways, never both: as profiles under its own account
 * (`provisioner`), or in one container per user (`containers`). A request for the other way
 * is refused, so a website and a manager that disagree about the way never half work.
 */
export function createManagerServer(options: {
  provisioner?: AgentProvisioner;
  containers?: ContainerProvisioner;
  sharedSecret: string;
  logger?: boolean;
  onError?: (message: string) => void;
  /** With containers: false until the manager knows what Docker runs. It then says "not ready", and nothing else. */
  ready?: () => boolean;
}): FastifyInstance {
  if (typeof options.sharedSecret !== 'string' || options.sharedSecret.length < MIN_SECRET_LENGTH) {
    throw new Error(`the agent manager secret must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  if ((options.provisioner === undefined) === (options.containers === undefined)) throw new Error('the agent manager serves profiles or containers: give exactly one');
  const { provisioner, containers } = options;
  const expected = digest(`Bearer ${options.sharedSecret}`);
  const authorized = (header: unknown) => timingSafeEqual(digest(typeof header === 'string' ? header : ''), expected);

  const app = Fastify({
    bodyLimit: 1024,
    logger: options.logger ? { redact: ['req.headers.authorization'] } : false,
    return503OnClosing: true,
    frameworkErrors(_error, request, reply) {
      const r = reply as FastifyReply;
      if (!authorized(request.headers.authorization)) return sendError(r, 401, 'unauthorized', 'A valid bearer token is required.');
      return sendError(r, 400, 'invalid_request', 'The request could not be read.');
    },
  });

  app.addHook('onRequest', async (request, reply) => {
    if (!authorized(request.headers.authorization)) return sendError(reply, 401, 'unauthorized', 'A valid bearer token is required.');
  });
  app.setNotFoundHandler((_request, reply) => sendError(reply, 404, 'not_found', 'No such route.'));
  app.setErrorHandler((error: { statusCode?: number }, _request, reply) => {
    const status = typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    return sendError(reply, status, status === 500 ? 'internal' : 'invalid_request', status === 500 ? 'Internal error.' : 'The request could not be read.');
  });

  const wrongWay = (reply: FastifyReply) => sendError(reply, 409, 'wrong_isolation', 'The agent manager keeps agents apart in another way than this request expects (AGENT_ISOLATION).');

  if (containers) {
    const starting = () => options.ready?.() === false;
    const healthRoutes: string[] = [MANAGER_ROUTES.health, MANAGER_ROUTES.personalHealth];
    app.addHook('onRequest', async (request, reply) => {
      if (starting() && !healthRoutes.includes(request.routeOptions.url ?? '')) return sendError(reply, 503, 'starting', 'The agent manager is still starting.');
    });
    const health = async () => {
      if (starting()) return { ok: false, isolation: 'containers' };
      const { ok, problem, doorImage } = await containers.health();
      if (!ok && problem) options.onError?.(`not ready: ${problem}`);
      return { ok, isolation: 'containers', door_image: doorImage };
    };
    app.get(MANAGER_ROUTES.health, health);
    app.get(MANAGER_ROUTES.personalHealth, health);
    app.put('/v1/agents/:name', async (_request, reply) => wrongWay(reply));

    app.get<{ Params: { container: string; name: string } }>('/v1/users/:container/agents/:name', async (request, reply) => {
      const { container, name } = request.params;
      if (!isUserContainerName(container) || !isAgentName(name)) return sendError(reply, 400, 'invalid_name', 'Not the name of a user container and an agent.');
      return { name, container, set_up: containers.isSetUp(container, name) };
    });

    app.put<{ Params: { container: string; name: string } }>('/v1/users/:container/agents/:name', async (request, reply) => {
      const { container, name } = request.params;
      if (!isUserContainerName(container) || !isAgentName(name)) return sendError(reply, 400, 'invalid_name', 'Not the name of a user container and an agent.');
      try {
        const result = await containers.ensure(container, name);
        return reply.code(result.created ? 201 : 200).send({ name, container, created: result.created });
      } catch (err) {
        if (err instanceof ContainerError) return sendError(reply, containerStatus(err.code), err.code, err.message);
        options.onError?.(`agent ${name} in ${container}: could not be set up: ${err instanceof Error ? err.message : String(err)}`);
        return sendError(reply, 500, 'internal', 'Internal error.');
      }
    });

    // Read-only, for the stats page. The user's container is never started for it.
    app.get<{ Params: { container: string }; Querystring: { agent?: unknown } }>('/v1/users/:container/stats', async (request, reply) => {
      const { container } = request.params;
      const names = statsAgentNames(request.query.agent);
      if (!isUserContainerName(container) || names === null) return sendError(reply, 400, 'invalid_name', 'Not the name of a user container and of its agents.');
      try {
        const { read, measuredAt, capMb } = await containers.readStats(container, names, whenGone(reply));
        return statsReply('containers', read, capMb, new Date(measuredAt).toISOString());
      } catch (err) {
        if (err instanceof ContainerError) return sendError(reply, containerStatus(err.code), err.code, err.message);
        options.onError?.(`stats of ${container}: could not be read: ${err instanceof Error ? err.message : String(err)}`);
        return sendError(reply, 500, 'internal', 'Internal error.');
      }
    });
    app.get('/v1/stats', async (_request, reply) => wrongWay(reply));
    return app;
  }

  const profiles = provisioner as AgentProvisioner;
  app.put('/v1/users/:container/agents/:name', async (_request, reply) => wrongWay(reply));
  app.get('/v1/users/:container/agents/:name', async (_request, reply) => wrongWay(reply));
  app.get('/v1/users/:container/stats', async (_request, reply) => wrongWay(reply));

  // Read-only, for the stats page: the homes of the agents named. There is no cap on storage this way.
  app.get<{ Querystring: { agent?: unknown } }>('/v1/stats', async (request, reply) => {
    const names = statsAgentNames(request.query.agent);
    if (names === null) return sendError(reply, 400, 'invalid_name', 'Not the names of agents.');
    const caller = whenGone(reply);
    try {
      const read = await profiles.readStats(names, caller);
      if (!read.complete && !caller.aborted) options.onError?.('stats: not all of the agent homes asked about could be measured');
      if (read.agents === null) options.onError?.('stats: the memory of the agents asked about could not be read');
      return statsReply('profiles', read, null, new Date().toISOString());
    } catch (err) {
      // The caller learns nothing about the host's files; the operator's own log does.
      options.onError?.(`stats: the agent homes could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return sendError(reply, 503, 'read_failed', 'The agent homes could not be read.');
    }
  });

  app.get(MANAGER_ROUTES.health, async () => ({ ok: profiles.templatePresent(), template_present: profiles.templatePresent() }));

  app.get(MANAGER_ROUTES.personalHealth, async () => ({ ok: profiles.templatePresent('personal') }));

  app.put<{ Params: { name: string } }>('/v1/agents/:name', async (request, reply) => {
    const { name } = request.params;
    if (!isAgentName(name)) return sendError(reply, 400, 'invalid_name', 'Not an agent name.');
    try {
      const result = await profiles.ensure(name);
      return reply.code(result.created ? 201 : 200).send({ name, created: result.created });
    } catch (err) {
      if (err instanceof AgentProvisionError) return sendError(reply, err.code === 'invalid_name' ? 400 : 503, err.code, err.message);
      // The caller learns nothing about the host's files; the operator's own log does.
      options.onError?.(`agent ${name}: could not be set up: ${err instanceof Error ? err.message : String(err)}`);
      return sendError(reply, 500, 'internal', 'Internal error.');
    }
  });

  return app;
}
