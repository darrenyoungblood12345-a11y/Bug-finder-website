import type { HermesConfig } from '../config.ts';
import type { AgentMemoryFile, AgentMemoryStat, StorageStat, Store } from '../core/ports.ts';
import type { Mode, Project, User } from '../core/types.ts';
import { readJson } from '../hermes/client.ts';
import { MANAGER_ROUTES } from '../hermes/manager.ts';
import { agentNameFor, personalAgentNameFor, userContainerNameFor } from '../hermes/names.ts';
import { STATS_MAX_AGENTS, sizeRead, statsReplySchema } from '../hermes/stats-read.ts';
import type { StatsReply } from '../hermes/stats-read.ts';
import { StatUnavailableError } from './index.ts';
import type { StatSource } from './index.ts';

/**
 * The two stats that live on the agent host: the memory of the user's agents and the storage
 * they hold. The website has no access to that host's files, so it asks the agent manager,
 * with names it derives itself from the signed-in user's id and the ids of that user's own
 * projects. Nothing a browser sent is part of the request, and the request only reads.
 */

/** Hermes' own limits on its two memory files (its defaults, which the agents here run with). */
export const MEMORY_LIMITS = { notes: 2200, user: 1375 } as const;
/** How Hermes separates the entries of a memory file. */
const ENTRY_DELIMITER = '\n\u00a7\n';
/** Longest a page waits for the agent manager: longer than the manager gives a read (STATS_READ_MS). One of a stopped container takes about a second. */
export const READ_TIMEOUT_MS = 12_000;
/** Most the manager's answer may be: the memory of every agent of one read, with room to spare. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** The cards of one page load share one read: everybody who asks while it is under way, and for this long after it. */
const SHARED_MS = 3000;

export const NO_AGENTS_FIXTURE_TEXT = 'Fixture mode has no agents, so there is nothing to show here.';
export const NO_AGENTS_TEXT = 'Agents are not set up on this site, so there is nothing to show here.';
export const HOST_DOWN_TEXT = 'The agent host is not answering right now, so this cannot be shown. Your agents and their memory are not affected.';
/** The host answered, and could read only one of the two things it was asked. */
export const MEMORY_NOT_READ_TEXT = 'The agent host could not read the memory of your agents right now, so it is not known what is in it. Reloading the page may help.';
export const STORAGE_NOT_MEASURED_TEXT = 'The agent host could not measure your storage right now, so its size is not known. Reloading the page may help.';

export interface AgentHostDeps {
  hermes: HermesConfig;
  store: Pick<Store, 'listProjects'>;
  mode: Mode;
  fetch?: typeof fetch;
  logger?: { warn(msg: string): void };
  /** Test hooks. */
  now?: () => number;
  timeoutMs?: number;
}

interface HostRead {
  reply: StatsReply;
  /** What the agents hold that `reply` does not cover. Apart from it, so that the memory does not wait for it. Never rejects. */
  rest: Promise<{ usedKb: number; complete: boolean }>;
  /** The projects whose agents were asked about, in the order of the names sent after the personal agent's. */
  projects: Project[];
  projectsNotShown: number;
}

/** The entries of a memory file, and how full it is: split, trimmed and counted as Hermes does. */
export function memoryFile(id: AgentMemoryFile['id'], read: { text: string; truncated: boolean } | null): AgentMemoryFile {
  const entries = (read?.text ?? '')
    .split(ENTRY_DELIMITER)
    .map((entry) => entry.trim())
    .filter(Boolean);
  // Hermes counts characters, not bytes, of the entries joined as they are stored.
  return { id, entries, characters: [...entries.join(ENTRY_DELIMITER)].length, limit: MEMORY_LIMITS[id], truncated: read?.truncated === true };
}

export function createAgentHostStats(deps: AgentHostDeps): { memory: StatSource; storage: StatSource } {
  const { hermes, store, mode } = deps;
  const doFetch = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const containers = hermes.isolation === 'containers';
  const configured = mode === 'live' && Boolean(hermes.baseUrl && hermes.managerUrl && hermes.managerSecret);
  /** The last read of each user. `endedAt` is null while it is under way. */
  const shared = new Map<string, { endedAt: number | null; read: Promise<HostRead> }>();

  /** One request to the manager, for at most STATS_MAX_AGENTS agents. */
  async function request(user: User, names: string[], signal: AbortSignal): Promise<StatsReply> {
    const route = containers ? MANAGER_ROUTES.userStats(userContainerNameFor(user.id), names) : MANAGER_ROUTES.stats(names);
    let response: Response;
    try {
      response = await doFetch(`${hermes.managerUrl}${route}`, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${hermes.managerSecret}` },
        signal,
        redirect: 'error',
      });
    } catch {
      throw new StatUnavailableError(HOST_DOWN_TEXT);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      // The status is for the operator (an older manager has no such route: 404; one that keeps agents the other way: 409).
      deps.logger?.warn(`stats: the agent manager answered a stats read with status ${response.status}`);
      throw new StatUnavailableError(HOST_DOWN_TEXT);
    }
    try {
      return statsReplySchema.parse(await readJson(response, MAX_ANSWER_BYTES));
    } catch {
      deps.logger?.warn('stats: the answer of the agent manager to a stats read could not be read');
      throw new StatUnavailableError(HOST_DOWN_TEXT);
    }
  }

  /** The size of the homes of any number of agents, asked for in as many requests as it takes: any manager with this route takes those. */
  async function sizeOf(user: User, names: string[], signal: AbortSignal): Promise<{ usedKb: number; complete: boolean }> {
    let usedKb = 0;
    let complete = true;
    for (let at = 0; at < names.length; at += STATS_MAX_AGENTS) {
      try {
        const size = sizeRead((await request(user, names.slice(at, at + STATS_MAX_AGENTS), signal)).storage);
        usedKb += size.usedKb ?? 0;
        complete &&= size.complete;
      } catch {
        // The next one would most likely fail as well. What was counted so far is the least there is.
        return { usedKb, complete: false };
      }
    }
    return { usedKb, complete };
  }

  async function ask(user: User): Promise<HostRead> {
    const all = store.listProjects(user.id, mode);
    const names = [personalAgentNameFor(user.id), ...all.map((project) => agentNameFor(user.id, project.id))];
    // The memory shown is that of the first request's agents. The personal agent is always one of them.
    const projects = all.slice(0, STATS_MAX_AGENTS - 1);
    // One time limit for all of it.
    const signal = AbortSignal.timeout(deps.timeoutMs ?? READ_TIMEOUT_MS);
    const reply = await request(user, names.slice(0, STATS_MAX_AGENTS), signal);
    // With containers that answer has the size of the user's whole storage. With profiles it is
    // that of the homes named, and the user's other agents hold storage as well.
    const rest = sizeOf(user, containers ? [] : names.slice(STATS_MAX_AGENTS), signal);
    return { reply, rest, projects, projectsNotShown: all.length - projects.length };
  }

  /** One read per user and page load, whichever card asks first. A failed read is not kept. */
  function read(user: User): Promise<HostRead> {
    if (!configured) return Promise.reject(new StatUnavailableError(mode === 'fixture' ? NO_AGENTS_FIXTURE_TEXT : NO_AGENTS_TEXT));
    for (const [id, kept] of shared) if (kept.endedAt !== null && now() - kept.endedAt >= SHARED_MS) shared.delete(id);
    const kept = shared.get(user.id);
    if (kept) return kept.read;
    const fresh: { endedAt: number | null; read: Promise<HostRead> } = { endedAt: null, read: ask(user) };
    shared.set(user.id, fresh);
    fresh.read.then(({ rest }) => rest).then(
      () => (fresh.endedAt = now()),
      () => shared.delete(user.id),
    );
    return fresh.read;
  }

  async function memory(user: User): Promise<AgentMemoryStat> {
    const { reply, projects, projectsNotShown } = await read(user);
    if (reply.agents === null) throw new StatUnavailableError(MEMORY_NOT_READ_TEXT);
    const byName = new Map(reply.agents.map((agent) => [agent.name, agent]));
    // Only the agents that were asked about are shown, each under the name derived here: what
    // else the answer may hold is not this user's to see.
    const of = (name: string, project: Project | null): AgentMemoryStat['agents'][number] => {
      const agent = byName.get(name);
      return {
        project: project ? { id: project.id, repoFullName: project.repoFullName } : null,
        setUp: agent?.set_up === true,
        files: [memoryFile('notes', agent?.set_up ? agent.memory['MEMORY.md'] : null), memoryFile('user', agent?.set_up ? agent.memory['USER.md'] : null)],
      };
    };
    return { agents: [of(personalAgentNameFor(user.id), null), ...projects.map((project) => of(agentNameFor(user.id, project.id), project))], projectsNotShown };
  }

  async function storage(user: User): Promise<StorageStat> {
    const { reply, rest } = await read(user);
    const { cap_mb: capMb, measured_at: measuredAt } = reply.storage;
    const first = sizeRead(reply.storage);
    const others = await rest;
    if (first.usedKb === null && others.usedKb === 0) throw new StatUnavailableError(STORAGE_NOT_MEASURED_TEXT);
    return { usedBytes: ((first.usedKb ?? 0) + others.usedKb) * 1024, complete: first.complete && others.complete, capBytes: capMb === null ? null : capMb * 1024 * 1024, measuredAt };
  }

  return {
    memory: { id: 'memory', title: 'Agent memory', load: async (user) => ({ kind: 'memory', memory: await memory(user) }) },
    storage: { id: 'storage', title: 'Storage', load: async (user) => ({ kind: 'storage', storage: await storage(user) }) },
  };
}
