import { z } from 'zod';
import type { HermesConfig, ModelConfig } from '../config.ts';
import { orAborted } from '../core/abort.ts';
import { AgentBusyError, InferenceUnavailableError } from '../core/errors.ts';
import { holderGone } from '../core/process-lock.ts';
import type { Logger } from '../compose.ts';
import type { AgentClient, AgentDirectory, AgentReadiness, AgentRun, ModelChatRequest, ModelChatResponse, Store } from '../core/ports.ts';
import { AgentHttpError, AgentRunAbandonedError, HERMES_SETTLE_MS, SHORT_ANSWER_BYTES, agentPath, createHermesAgentClient, readJson, sessionSearch } from './client.ts';
import type { AgentRunJournal, HermesAgentClient, HermesClientDeps, SessionSearch } from './client.ts';
import { createAgentLine } from './line.ts';
import type { Place } from './line.ts';
import { DOOR_KEY_HEADER, DOOR_ROUTES } from './door.ts';
import { MANAGER_ROUTES } from './manager.ts';
import { agentKeyFor, agentKindOf, agentNameFor, containerKeyFor, doorAccessKeyFor, isUserContainerName, personalAgentNameFor, userContainerNameFor } from './names.ts';

const ensureReplySchema = z.object({ name: z.string(), created: z.boolean() });
const healthSchema = z.object({ ok: z.boolean() });
const setUpSchema = z.object({ set_up: z.boolean() });

/**
 * Where an agent is on the agent host: its name and, with one container per user
 * (AGENT_ISOLATION=containers), the container of the user it belongs to. Without containers
 * every agent is under the one gateway, and `container` is null.
 */
interface Address {
  name: string;
  container: string | null;
}

/** What a run is recorded under until it is over, so that a later process finds its agent again. */
const recordedAs = (where: Address) => (where.container === null ? where.name : `${where.container}/${where.name}`);

function addressFromRecord(recorded: string): Address | null {
  const cut = recorded.indexOf('/');
  const where = cut === -1 ? { name: recorded, container: null } : { name: recorded.slice(cut + 1), container: recorded.slice(0, cut) };
  if (agentKindOf(where.name) === null || (where.container !== null && !isUserContainerName(where.container))) return null;
  return where;
}
const toolsetsSchema = z.object({ data: z.array(z.object({ name: z.string(), enabled: z.boolean() })).min(1) });

/** How often, and how long apart, a just-created agent is retried while the host starts serving it. */
const NEW_AGENT_ATTEMPTS = 4;
const NEW_AGENT_WAIT_MS = 1500;
/**
 * Questions that may be in line at a time, counting the one being answered: for one agent, of
 * one user over all of their agents, and of everybody. More than this is not a queue any more
 * but a pile-up, and the question is turned away as busy.
 */
export const MAX_IN_LINE_PER_AGENT = 10;
export const MAX_IN_LINE_PER_USER = 15;
export const MAX_IN_LINE_ON_SITE = 40;
/** The only toolset an agent may have. */
const ALLOWED_TOOLSET = 'memory';
/**
 * A name no agent can have (it is not the shape the site derives). A gateway that keeps its
 * agents apart answers 404 for it. A gateway that does not (profile multiplexing off) ignores
 * the name and serves its one default home to everybody, which must never be used.
 */
export const CANARY_AGENT = 'bf-canary-not-an-agent';
const CHECK_TIMEOUT_MS = 5000;
/** How long a question waits for an earlier run of its agent to be confirmed over, before it takes the site's line, and how long the site's own next try at that takes. */
const EARLIER_RUN_WAIT_MS = 10_000;
/** How long apart what is left over is tried again: first soon, for one that only waits for a passing reader of the database. */
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 60_000;
/** No site is still following a run after this long: MODEL_TIMEOUT_MS is an hour at most. */
const NO_SITE_FOLLOWS_MS = 2 * 3_600_000;
/** An agent that could not be prepared for its last question counts as not ready for this long, unless a question succeeds. After that nobody knows. */
const FAILED_LATELY_MS = 5 * 60_000;
/** Whom the site's own turns with an agent count for. No user has this id. */
const SITE_ITSELF = '';

export interface HermesAgentsOptions {
  hermes: HermesConfig;
  model: Pick<ModelConfig, 'contextTokens' | 'maxOutputTokens' | 'timeoutMs'>;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Where runs are recorded until they are over, so that a restart can clean up what it left behind. */
  runs?: AgentRunJournal & Pick<Store, 'listAgentRuns' | 'soleUser'>;
  /** This process as its runs are recorded, and whether another that recorded one is known to be gone. */
  process?: { identity: string; gone(other: string): boolean };
  /** Longest a question waits for its turn before it is turned away as busy. By default as long as an answer may take. */
  waitMs?: number;
  /** Test hooks: the wait between attempts on a new agent, and the client's own timing. */
  sleep?: (ms: number) => Promise<void>;
  client?: Pick<HermesClientDeps, 'sleep' | 'now' | 'settleMs'>;
  /** Test hook: the bound on each gateway or manager check, and on the whole readiness check. */
  checkTimeoutMs?: number;
}

/**
 * Finds, and when needed creates, the Hermes agent of one user for one project, and the
 * personal agent of one user. Both go through the same code: only the name differs.
 *
 * The website never creates an agent home itself and holds no access to the agent host's
 * files: it asks the agent manager (src/hermes/manager.ts) to make sure a home with a given
 * name exists, then talks to that agent through the Hermes gateway's `/p/<agent>/` routes.
 *
 * Before every question it checks two things on the gateway and refuses to go on otherwise:
 * that the gateway really keeps agents apart, and that this agent has no tool but its memory.
 *
 * With one container per user, the manager is asked before every question: that is what starts
 * the user's container when it is not running. The gateway is then that container's own,
 * reached through the agent door under `/u/<container>/`, with that container's own key.
 */
export function createHermesAgents(options: HermesAgentsOptions): AgentDirectory {
  const { hermes } = options;
  const doFetch = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const checkTimeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  const containers = hermes.isolation === 'containers';
  const configured = Boolean(hermes.baseUrl && hermes.managerUrl && hermes.managerSecret && (containers ? hermes.agentKeySecret : hermes.apiKey || hermes.agentKeySecret));
  const addressOf = (name: string, userId: string): Address => ({ name, container: containers ? userContainerNameFor(userId) : null });
  /** The gateway an agent is served by: the one gateway, or its user's own behind the agent door. */
  const gatewayOf = (where: Address) => (where.container === null ? (hermes.baseUrl as string) : `${hermes.baseUrl}${DOOR_ROUTES.user(where.container, '')}`);
  /** Agents this process has seen the manager confirm. Not relied on with containers, where one may have stopped since. */
  const ensured = new Set<string>();
  const inFlight = new Map<string, Promise<boolean>>();
  /** How the last question to each agent fared, up to where the agent had passed every check: whether it did, and when. */
  const prepared = new Map<string, { ok: boolean; at: number }>();
  const line = createAgentLine({ agent: MAX_IN_LINE_PER_AGENT, user: MAX_IN_LINE_PER_USER, site: MAX_IN_LINE_ON_SITE });
  const waitMs = options.waitMs ?? options.model.timeoutMs;
  /** Aborted once, when the site stops: the run in progress is then given up on and stopped. */
  const stopping = new AbortController();
  const siteStopping = () => new InferenceUnavailableError('The site is stopping');

  /** What the agent door asks of the website before it passes anything to a user's container. */
  const doorKey = containers && hermes.agentKeySecret ? doorAccessKeyFor(hermes.agentKeySecret) : null;
  const doorHeaders = (where: Address): Record<string, string> => (where.container !== null && doorKey !== null ? { [DOOR_KEY_HEADER]: doorKey } : {});

  function keyFor(where: Address): string {
    if (where.container !== null) return containerKeyFor(hermes.agentKeySecret as string, where.container);
    return hermes.agentKeySecret ? agentKeyFor(hermes.agentKeySecret, where.name) : (hermes.apiKey as string);
  }

  /**
   * Asks the manager to make sure the agent's home exists, and with containers that its user's
   * container runs. Resolves to true when the home was created just now.
   */
  async function ensure(where: Address): Promise<boolean> {
    const { name } = where;
    const running = inFlight.get(recordedAs(where));
    if (running) return running;
    const attempt = (async () => {
      let response: Response;
      try {
        response = await doFetch(`${hermes.managerUrl}${where.container === null ? MANAGER_ROUTES.agent(name) : MANAGER_ROUTES.userAgent(where.container, name)}`, {
          method: 'PUT',
          headers: { accept: 'application/json', authorization: `Bearer ${hermes.managerSecret}` },
          signal: AbortSignal.any([AbortSignal.timeout(hermes.managerTimeoutMs), stopping.signal]),
          redirect: 'error',
        });
      } catch {
        throw new InferenceUnavailableError('The agent manager could not be reached');
      }
      if (!response.ok) {
        await discard(response);
        throw new InferenceUnavailableError(`The agent manager answered with status ${response.status}`);
      }
      let created: boolean;
      try {
        const parsed = ensureReplySchema.parse(await readJson(response, SHORT_ANSWER_BYTES));
        if (parsed.name !== name) throw new Error('name');
        created = parsed.created;
      } catch {
        throw new InferenceUnavailableError("The agent manager's reply could not be read");
      }
      ensured.add(name);
      return created;
    })();
    inFlight.set(recordedAs(where), attempt);
    try {
      return await attempt;
    } finally {
      inFlight.delete(recordedAs(where));
    }
  }

  function gatewayGet(where: Address, path: string, signal: AbortSignal = AbortSignal.timeout(checkTimeoutMs)): Promise<Response> {
    return doFetch(`${gatewayOf(where)}${agentPath(where.name, path)}`, {
      method: 'GET',
      headers: { ...doorHeaders(where), accept: 'application/json', authorization: `Bearer ${keyFor(where)}` },
      signal,
      redirect: 'error',
    });
  }

  /**
   * True only when the gateway answers "no such agent" for a name no agent can have. With
   * containers this is asked of the gateway in one user's container, about that user's agents.
   */
  async function keepsAgentsApart(container: string | null, signal?: AbortSignal): Promise<'yes' | 'no' | 'unreachable'> {
    try {
      const response = await gatewayGet({ name: CANARY_AGENT, container }, '/v1/models', signal);
      await discard(response);
      // The agent door says 503 for a container that does not run: no gateway has answered.
      if (container !== null && response.status === 503) return 'unreachable';
      return response.status === 404 ? 'yes' : 'no';
    } catch {
      return 'unreachable';
    }
  }

  async function requireSeparation(container: string | null): Promise<void> {
    const answer = await keepsAgentsApart(container);
    if (answer === 'unreachable') throw new InferenceUnavailableError('The agent host could not be reached');
    if (answer === 'no') {
      options.logger?.error('hermes: the gateway serves a name that is not an agent. It is not keeping agents apart (is gateway.multiplex_profiles on?). No agent will be used.');
      throw new InferenceUnavailableError('The agent host is not set up to keep agents apart');
    }
  }

  /** Refuses an agent that has any tool besides its memory, or whose tools cannot be read. */
  async function requireMemoryOnly(where: Address): Promise<void> {
    const { name } = where;
    let response: Response;
    try {
      response = await gatewayGet(where, '/v1/toolsets');
    } catch {
      throw new InferenceUnavailableError('The agent could not be reached');
    }
    if (!response.ok) {
      await discard(response);
      throw new AgentHttpError(response.status);
    }
    let enabled: string[];
    try {
      enabled = toolsetsSchema.parse(await readJson(response, SHORT_ANSWER_BYTES)).data.filter((t) => t.enabled).map((t) => t.name);
    } catch {
      throw new InferenceUnavailableError("The agent's tools could not be checked");
    }
    const extra = enabled.filter((t) => t !== ALLOWED_TOOLSET);
    if (extra.length > 0) {
      options.logger?.error(`hermes: agent ${name} has tools besides its memory (${extra.slice(0, 10).join(', ')}). It will not be used until its home is set up from the template again.`);
      throw new InferenceUnavailableError('The agent has tools it must not have');
    }
  }

  function gatewayClient(where: Address): HermesAgentClient {
    return createHermesAgentClient(
      {
        baseUrl: gatewayOf(where),
        agentName: where.name,
        recordAs: recordedAs(where),
        apiKey: keyFor(where),
        headers: doorHeaders(where),
        contextTokens: options.model.contextTokens,
        maxOutputTokens: options.model.maxOutputTokens,
        timeoutMs: options.model.timeoutMs,
      },
      { fetch: doFetch, logger: options.logger, runs: options.runs, ...options.client },
    );
  }

  /**
   * True when the agent manager answers the health route for this kind of agent and has what it
   * needs to create one. A manager from before personal agents has no route for them, and so
   * counts as unable to create one. Creates nothing.
   */
  async function managerHealthy(name: string, signal: AbortSignal): Promise<boolean> {
    const route = agentKindOf(name) === 'personal' ? MANAGER_ROUTES.personalHealth : MANAGER_ROUTES.health;
    try {
      const response = await doFetch(`${hermes.managerUrl}${route}`, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${hermes.managerSecret}` },
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        await discard(response);
        return false;
      }
      return healthSchema.safeParse(await readJson(response, SHORT_ANSWER_BYTES)).data?.ok === true;
    } catch {
      return false;
    }
  }

  /**
   * What the page may say of an agent that nothing speaks against. What can be asked without
   * starting or writing anything does not show whether the agent can be prepared for a question,
   * which can fail for this one agent alone. So it is called ready when that worked the last time.
   */
  function byLastQuestion(where: Address): AgentReadiness['agent'] {
    const last = prepared.get(recordedAs(where));
    if (last?.ok) return 'ready';
    return last && Date.now() - last.at < FAILED_LATELY_MS ? 'unavailable' : 'unchecked';
  }
  const failedLately = (where: Address) => byLastQuestion(where) === 'unavailable';

  /**
   * Whether one agent can answer now. A question first asks the manager to confirm the agent
   * unless this process already has, so for one it has not confirmed the manager must be
   * reachable. Nothing is created here.
   *
   * This runs on every assistant page load, so it is bounded as a whole: the gateway's
   * separation check, the agent's toolsets and the manager's health are asked at the same
   * time, under one deadline. When the deadline passes first, the agent is unavailable.
   */
  async function readiness(where: Address): Promise<AgentReadiness> {
    if (!configured) return { gateway: false, agent: 'unavailable' };
    if (where.container !== null) return containerReadiness(where);
    const { name } = where;
    const signal = AbortSignal.timeout(checkTimeoutMs);
    let gatewaySeen = false;

    // None of these three rejects: each failure is an answer.
    const apart = keepsAgentsApart(null, signal);
    const toolsets = (async (): Promise<'missing' | 'memory-only' | 'refused'> => {
      try {
        const response = await gatewayGet(where, '/v1/toolsets', signal);
        if (!response.ok) {
          await discard(response);
          return response.status === 404 ? 'missing' : 'refused';
        }
        const parsed = toolsetsSchema.safeParse(await readJson(response, SHORT_ANSWER_BYTES));
        return parsed.success && parsed.data.data.every((t) => !t.enabled || t.name === ALLOWED_TOOLSET) ? 'memory-only' : 'refused';
      } catch {
        return 'refused';
      }
    })();
    const manager = managerHealthy(name, signal);

    const decide = async (): Promise<AgentReadiness> => {
      if ((await apart) !== 'yes') return { gateway: false, agent: 'unavailable' };
      gatewaySeen = true;
      const tools = await toolsets;
      if (tools === 'missing') return { gateway: true, agent: (await manager) && !failedLately(where) ? 'pending' : 'unavailable' };
      if (tools === 'refused') return { gateway: true, agent: 'unavailable' };
      return { gateway: true, agent: ensured.has(name) || (await manager) ? byLastQuestion(where) : 'unavailable' };
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<AgentReadiness>((resolve) => {
      timer = setTimeout(() => resolve({ gateway: gatewaySeen, agent: 'unavailable' }), checkTimeoutMs);
    });
    try {
      return await Promise.race([decide(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * With containers, a page load must not start one. So the manager is asked two things that
   * start nothing: whether it could serve a question now, and whether this agent was set up
   * before. The checks of the gateway itself are made when a question is asked, so before the
   * first one of this process an agent that was set up is unchecked.
   */
  async function containerReadiness(where: Address): Promise<AgentReadiness> {
    const signal = AbortSignal.timeout(checkTimeoutMs);
    let managerSeen = false;
    const healthy = managerHealthy(where.name, signal);
    const setUp = (async (): Promise<boolean | null> => {
      try {
        const response = await doFetch(`${hermes.managerUrl}${MANAGER_ROUTES.userAgent(where.container as string, where.name)}`, {
          method: 'GET',
          headers: { accept: 'application/json', authorization: `Bearer ${hermes.managerSecret}` },
          signal,
          redirect: 'error',
        });
        if (!response.ok) {
          await discard(response);
          return null;
        }
        return setUpSchema.safeParse(await readJson(response, SHORT_ANSWER_BYTES)).data?.set_up ?? null;
      } catch {
        return null;
      }
    })();
    const decide = async (): Promise<AgentReadiness> => {
      if (!(await healthy)) return { gateway: false, agent: 'unavailable' };
      managerSeen = true;
      const known = await setUp;
      if (known === null) return { gateway: true, agent: 'unavailable' };
      return { gateway: true, agent: known || failedLately(where) ? byLastQuestion(where) : 'pending' };
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<AgentReadiness>((resolve) => {
      timer = setTimeout(() => resolve({ gateway: managerSeen, agent: 'unavailable' }), checkTimeoutMs);
    });
    try {
      return await Promise.race([decide(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The chat client of one agent, with every check, the line and the retries around it. */
  async function clientFor(where: Address, userId: string): Promise<AgentClient> {
    if (!configured) throw new InferenceUnavailableError('No agent host is configured');
    const { name } = where;
    const inner = gatewayClient(where);

    /** Asks, and notes for the readiness of this agent whether it could be prepared. What becomes of the answer says nothing about that. */
    async function ask(request: ModelChatRequest): Promise<ModelChatResponse> {
      let passed = false;
      const note = (ok: boolean) => {
        passed = ok;
        prepared.set(recordedAs(where), { ok, at: Date.now() });
      };
      try {
        return await prepareAndAsk(request, () => note(true));
      } catch (error) {
        const refused = error instanceof AgentHttpError && error.status !== 429;
        if ((!passed || refused) && !(error instanceof AgentBusyError) && !request.signal?.aborted) note(false);
        throw error;
      }
    }

    async function prepareAndAsk(request: ModelChatRequest, passed: () => void): Promise<ModelChatResponse> {
      let fresh: boolean;
      if (where.container === null) {
        await requireSeparation(null);
        fresh = ensured.has(name) ? false : await ensure(where);
      } else {
        // Asked every time: this is what starts the user's container when it does not run.
        fresh = await ensure(where);
        await requireSeparation(where.container);
      }
      requireEarlierRunsOver(where);
      let restarted = false;
      for (let attempt = 1; ; attempt++) {
        try {
          await requireMemoryOnly(where);
          passed();
          return await inner.chat(request);
        } catch (error) {
          if (!(error instanceof AgentHttpError) || request.signal?.aborted) throw error;
          // 503 from the agent door: the container stopped after the manager confirmed it (it
          // was idle, or made room for another). Nothing was started in it: ask once more.
          if (error.status === 503 && where.container !== null && !restarted) {
            restarted = true;
            await ensure(where);
            continue;
          }
          // 404: the host does not serve this agent. Either this process's memory of it is
          // stale (the home was removed), or the host has not picked up a new home yet.
          if (error.status !== 404) throw error;
          if (!fresh) {
            ensured.delete(name);
            await ensure(where);
            fresh = true;
            continue;
          }
          if (attempt >= NEW_AGENT_ATTEMPTS) {
            options.logger?.warn(`hermes: agent ${name} is still not served after ${attempt} attempts`);
            throw new InferenceUnavailableError('The agent was created but its host is not serving it yet');
          }
          await sleep(NEW_AGENT_WAIT_MS);
        }
      }
    }

    /** The turn `waitForTurn` got, until `chat` uses it. */
    let kept: Place | null = null;

    return {
      describe: inner.describe,
      available: inner.available,
      estimateTokens: inner.estimateTokens,

      async waitForTurn(longest = waitMs) {
        const place = await line.enter(name, userId, longest, () => makeUpForEarlierRuns(where));
        kept = place;
        // The caller goes on before this runs. If it then did not ask after all (the prompt was
        // too large, or building it failed), the turn is given back, so it can never be lost.
        setImmediate(() => {
          if (kept !== place) return;
          kept = null;
          place.free(Promise.resolve(), Promise.resolve());
        });
      },

      async chat(request) {
        const mine = kept;
        kept = null;
        const place = mine ?? (await line.enter(name, userId, waitMs, () => makeUpForEarlierRuns(where)));
        const signal = request.signal ? AbortSignal.any([request.signal, stopping.signal]) : stopping.signal;
        const result = ask({ ...request, signal });
        // The turn is over for the site when the run is. For a run that was given up on, that is
        // not when the caller got its error but when Hermes has stopped working on it. The
        // agent's own next question also waits for the session delete, which writes to its home;
        // the person who asked is not kept waiting by that.
        const runOver = result.then(
          () => undefined,
          (error: unknown) => (error instanceof AgentRunAbandonedError ? error.settled : undefined),
        );
        place.free(runOver, runOver.then(() => inner.cleanupDone()).then(() => afterTurn(where)));
        return orAborted(result, stopping.signal, siteStopping);
      },
    };
  }

  // ---- runs that are recorded and that nobody follows any more --------------------------------
  //
  // Left by a process of the site that was killed or did not have the time to clean up, by a run
  // whose id never arrived, or by one whose end was not confirmed. Their agents are asked nothing
  // before that is made up for, or until no answer can be under way any more. None of it is done
  // while the site's line waits: the model has nothing to do with it, and an agent host that is
  // slow, or has much stored of one agent, would keep everybody else from an answer.

  const settleMs = options.client?.settleMs ?? HERMES_SETTLE_MS;
  const shortly = Math.min(EARLIER_RUN_WAIT_MS, settleMs);
  /** Enough for a run to end, or to show up when its id is not known, and for a last look after that. */
  const wholeSettleMs = settleMs + shortly;
  const now = options.client?.now ?? Date.now;
  /** Longest an answer can go on: what the site allows it, and then the time it is given to stop. */
  const longestMs = options.model.timeoutMs + settleMs;
  const firstSeen = new Map<string, number>();
  /** Per agent whose lost runs are looked for: how far that has come (see CleanUp). Only used in a turn of the agent, or while it is held. */
  const searches = new Map<string, SessionSearch>();
  const followed = new Set<string>();

  /** This agent's recorded runs. At the start of its turn none is of the question that has the turn. */
  const recordsOf = (where: Address): AgentRun[] => options.runs?.listAgentRuns().filter((run) => run.agentName === recordedAs(where)) ?? [];

  /**
   * Whether no other process can be following this run. A site that is still running ends its own
   * runs, and stopping one of those would end an answer that somebody waits for.
   */
  function abandoned(run: AgentRun): boolean {
    if (run.owner !== null && (run.owner === options.process?.identity || (options.process?.gone ?? holderGone)(run.owner))) return true;
    if (run.owner === null && Date.now() - Date.parse(run.startedAt) > NO_SITE_FOLLOWS_MS) return true;
    return options.runs?.soleUser() ?? false;
  }

  /** Whether the run can be under way, going by the time alone. A start that lies ahead (the clock was set back) counts from when it was first seen. */
  function mayBeGoing(run: AgentRun): boolean {
    const seen = firstSeen.get(run.id) ?? now();
    firstSeen.set(run.id, seen);
    return Math.min(Date.parse(run.startedAt), seen) + longestMs > now();
  }

  /**
   * How much of `within` to spend on a run, while questions to its agent wait too: little for one
   * that cannot be under way any more, which is looked at once, and for one without an id that would
   * have shown up by now. What cannot be read of the host then does not get readable by waiting.
   */
  function worthSpending(run: AgentRun, within: number): { within: number; once: boolean } {
    if (!mayBeGoing(run)) return { within: Math.min(within, shortly), once: true };
    if (run.runId !== null) return { within, once: false };
    const wouldShowIn = Math.min(Date.parse(run.startedAt), now()) + settleMs - now();
    return { within: Math.min(within, Math.max(0, wouldShowIn) + shortly), once: false };
  }

  /**
   * Stops and removes what is left over of this agent's runs, and resolves to those that could not
   * be confirmed over. Everything asked of the agent for that is over after `within`, however many
   * runs there are. Only while nothing else writes to the agent's home. Rejects only when the
   * records cannot be read.
   */
  async function settleLeft(where: Address, within: number): Promise<AgentRun[]> {
    // Those that can still be going first: they are what keeps the agent from its next question.
    const left = recordsOf(where).filter(abandoned).sort((a, b) => Number(mayBeGoing(b)) - Number(mayBeGoing(a)));
    if (left.length === 0) return recordsOf(where);
    // With containers, the one it ran in may have stopped since: nothing can be removed from it
    // before it runs again.
    if (where.container !== null && !(await ensure(where).then(() => true, () => false))) return recordsOf(where);
    // A gateway that gives every name the same home would show, and lose, somebody else's sessions.
    if ((await keepsAgentsApart(where.container)) !== 'yes') return recordsOf(where);
    const key = recordedAs(where);
    const search = searches.get(key) ?? sessionSearch();
    searches.set(key, search);
    const until = now() + within;
    for (const run of left) {
      const others = () => {
        const beside = recordsOf(where).filter((other) => other.id !== run.id);
        if (beside.some((other) => other.runId === null && !abandoned(other))) return null;
        return new Set(beside.flatMap((other) => other.runId ?? []));
      };
      if (stopping.signal.aborted || now() >= until) break;
      await gatewayClient(where).cleanUp(run, { ...worthSpending(run, until - now()), others, search, signal: stopping.signal });
    }
    if (stopping.signal.aborted) return [];
    const still = recordsOf(where);
    if (still.length === 0) searches.delete(key);
    return still;
  }

  /**
   * Before a question takes the place of the site: makes up for the earlier runs of its agent that
   * can still be going, and turns it away when one of them could not be confirmed over. Null when
   * there is none, as nearly always.
   */
  function makeUpForEarlierRuns(where: Address): Promise<void> | null {
    if (!recordsOf(where).some(mayBeGoing)) return null;
    return settleLeft(where, shortly).then(() => requireEarlierRunsOver(where));
  }

  /** Turns the question away while an earlier run of its agent may still write to the agent's home. Goes by the records alone. */
  function requireEarlierRunsOver(where: Address): void {
    const left = stopping.signal.aborted ? [] : recordsOf(where);
    if (left.some(mayBeGoing)) {
      options.logger?.warn(`hermes: agent ${where.name}: a question was turned away, because an earlier run could not be confirmed over. The agent is asked again once it is, or ${Math.ceil(longestMs / 60_000)} minutes after that run began`);
      throw new AgentBusyError('An earlier answer of this agent may still be under way');
    }
    if (left.length > 0) options.logger?.warn(`hermes: agent ${where.name}: an earlier run was never confirmed over; it is too long ago to be still going, and the agent is asked again`);
  }

  /** After a question: a run whose id never arrived is looked for at once, and what stays recorded is looked after later. */
  async function afterTurn(where: Address): Promise<void> {
    if (stopping.signal.aborted) return;
    try {
      if (recordsOf(where).some((run) => run.runId === null)) await settleLeft(where, wholeSettleMs);
      if (recordsOf(where).length === 0) return;
    } catch {
      // The records cannot be read right now, so there may be one: that is looked after later too.
    }
    if (!stopping.signal.aborted) follow(where);
  }

  /** Whether the records say that no run of this agent is left. False while they cannot be read. */
  function noneLeft(where: Address): boolean {
    try {
      return recordsOf(where).length === 0;
    } catch {
      return false;
    }
  }

  /** Tries again in the background, in turns of the agent's own, for as long as one of its answers may be under way. */
  function follow(where: Address): void {
    const key = recordedAs(where);
    if (followed.has(key)) return;
    followed.add(key);
    const later = options.client?.sleep ?? ((ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms).unref()));
    const until = now() + longestMs;
    void (async () => {
      for (let wait = RETRY_FIRST_MS; now() < until; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
        await orAborted(later(wait), stopping.signal, siteStopping);
        if (noneLeft(where)) return;
        const place = await line.enter(where.name, SITE_ITSELF, waitMs).catch(() => null);
        if (place === null) continue; // the line is full
        // A question to this agent that comes meanwhile waits for this, so it is short: there are more tries.
        const attempt = settleLeft(where, shortly).catch(() => undefined);
        // The model has nothing to do with it: others may be answered meanwhile.
        place.free(Promise.resolve(), attempt);
        await attempt;
        if (noneLeft(where)) return;
      }
      options.logger?.warn(`hermes: agent ${where.name}: a run could still not be confirmed over; it is looked for again with the agent's next question, or at the next start`);
    })()
      .catch(() => undefined) // the site is stopping: the next start goes on with it
      .finally(() => followed.delete(key));
  }

  function recover(): void {
    if (!configured || !options.runs) return;
    const leftOver = new Map<string, Address>();
    for (const run of options.runs.listAgentRuns()) {
      const where = addressFromRecord(run.agentName);
      if (where !== null && (where.container !== null) === containers) {
        leftOver.set(run.agentName, where);
      } else if (abandoned(run)) {
        // Started before AGENT_ISOLATION was changed: where it ran is not served any more.
        options.logger?.warn(`hermes: a run recorded as ${run.agentName.slice(0, 80)} was left over from another way of keeping agents apart; its record is dropped`);
        options.runs.endAgentRun(run.id);
      }
    }
    for (const where of leftOver.values()) {
      options.logger?.warn(
        recordsOf(where).some(abandoned)
          ? `hermes: agent ${where.name}: a run was left over when the site last stopped; cleaning it up`
          : `hermes: agent ${where.name}: a run is recorded that another process of the site may be working on; it is left alone until that one is known to be gone`,
      );
      line.hold(
        where.name,
        settleLeft(where, wholeSettleMs)
          .catch(() => undefined)
          .then(() => {
            if (!stopping.signal.aborted && !noneLeft(where)) follow(where);
          }),
      );
    }
  }

  return {
    describe: () => ({ configured, kind: 'hermes' }),
    recover,

    async available() {
      if (!configured) return false;
      // With containers there is no gateway to ask until somebody's container runs: the manager
      // says whether one could be started.
      if (containers) return managerHealthy(CANARY_AGENT, AbortSignal.timeout(checkTimeoutMs));
      return (await keepsAgentsApart(null)) === 'yes';
    },

    readiness: (userId, projectId) => readiness(addressOf(agentNameFor(userId, projectId), userId)),
    clientFor: (userId, projectId) => clientFor(addressOf(agentNameFor(userId, projectId), userId), userId),

    personalReadiness: (userId) => readiness(addressOf(personalAgentNameFor(userId), userId)),
    personalClientFor: (userId) => clientFor(addressOf(personalAgentNameFor(userId), userId), userId),

    async stop() {
      line.close(siteStopping);
      stopping.abort();
      await line.idle();
    },
  };
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // nothing to release
  }
}
