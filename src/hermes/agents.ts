import { z } from 'zod';
import type { HermesConfig, ModelConfig } from '../config.ts';
import { orAborted } from '../core/abort.ts';
import { InferenceUnavailableError } from '../core/errors.ts';
import type { Logger } from '../compose.ts';
import type { AgentClient, AgentDirectory, AgentReadiness, AgentRun, ModelChatRequest, ModelChatResponse } from '../core/ports.ts';
import { AgentHttpError, AgentRunAbandonedError, agentPath, createHermesAgentClient } from './client.ts';
import type { AgentRunJournal, HermesAgentClient, HermesClientDeps } from './client.ts';
import { createAgentLine } from './line.ts';
import type { Place } from './line.ts';
import { MANAGER_ROUTES } from './manager.ts';
import { agentKeyFor, agentKindOf, agentNameFor, personalAgentNameFor } from './names.ts';

const ensureReplySchema = z.object({ name: z.string(), created: z.boolean() });
const healthSchema = z.object({ ok: z.boolean() });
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

export interface HermesAgentsOptions {
  hermes: HermesConfig;
  model: Pick<ModelConfig, 'contextTokens' | 'maxOutputTokens' | 'timeoutMs'>;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Where runs are recorded until they are over, so that a restart can clean up what it left behind. */
  runs?: AgentRunJournal & { listAgentRuns(): AgentRun[] };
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
 */
export function createHermesAgents(options: HermesAgentsOptions): AgentDirectory {
  const { hermes } = options;
  const doFetch = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const checkTimeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  const configured = Boolean(hermes.baseUrl && hermes.managerUrl && hermes.managerSecret && (hermes.apiKey || hermes.agentKeySecret));
  /** Agents this process has seen the manager confirm. */
  const ensured = new Set<string>();
  const inFlight = new Map<string, Promise<boolean>>();
  const line = createAgentLine({ agent: MAX_IN_LINE_PER_AGENT, user: MAX_IN_LINE_PER_USER, site: MAX_IN_LINE_ON_SITE });
  const waitMs = options.waitMs ?? options.model.timeoutMs;
  /** Aborted once, when the site stops: the run in progress is then given up on and stopped. */
  const stopping = new AbortController();
  const siteStopping = () => new InferenceUnavailableError('The site is stopping');

  const keyFor = (name: string) => (hermes.agentKeySecret ? agentKeyFor(hermes.agentKeySecret, name) : (hermes.apiKey as string));

  /** Asks the manager to make sure the agent's home exists. Resolves to true when it was created just now. */
  async function ensure(name: string): Promise<boolean> {
    const running = inFlight.get(name);
    if (running) return running;
    const attempt = (async () => {
      let response: Response;
      try {
        response = await doFetch(`${hermes.managerUrl}${MANAGER_ROUTES.agent(name)}`, {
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
        const parsed = ensureReplySchema.parse(await response.json());
        if (parsed.name !== name) throw new Error('name');
        created = parsed.created;
      } catch {
        throw new InferenceUnavailableError("The agent manager's reply could not be read");
      }
      ensured.add(name);
      return created;
    })();
    inFlight.set(name, attempt);
    try {
      return await attempt;
    } finally {
      inFlight.delete(name);
    }
  }

  function gatewayGet(name: string, path: string, signal: AbortSignal = AbortSignal.timeout(checkTimeoutMs)): Promise<Response> {
    return doFetch(`${hermes.baseUrl}${agentPath(name, path)}`, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${keyFor(name)}` },
      signal,
      redirect: 'error',
    });
  }

  /** True only when the gateway answers "no such agent" for a name no agent can have. */
  async function keepsAgentsApart(signal?: AbortSignal): Promise<'yes' | 'no' | 'unreachable'> {
    try {
      const response = await gatewayGet(CANARY_AGENT, '/v1/models', signal);
      await discard(response);
      return response.status === 404 ? 'yes' : 'no';
    } catch {
      return 'unreachable';
    }
  }

  async function requireSeparation(): Promise<void> {
    const answer = await keepsAgentsApart();
    if (answer === 'unreachable') throw new InferenceUnavailableError('The agent host could not be reached');
    if (answer === 'no') {
      options.logger?.error('hermes: the gateway serves a name that is not an agent. It is not keeping agents apart (is gateway.multiplex_profiles on?). No agent will be used.');
      throw new InferenceUnavailableError('The agent host is not set up to keep agents apart');
    }
  }

  /** Refuses an agent that has any tool besides its memory, or whose tools cannot be read. */
  async function requireMemoryOnly(name: string): Promise<void> {
    let response: Response;
    try {
      response = await gatewayGet(name, '/v1/toolsets');
    } catch {
      throw new InferenceUnavailableError('The agent could not be reached');
    }
    if (!response.ok) {
      await discard(response);
      throw new AgentHttpError(response.status);
    }
    let enabled: string[];
    try {
      enabled = toolsetsSchema.parse(await response.json()).data.filter((t) => t.enabled).map((t) => t.name);
    } catch {
      throw new InferenceUnavailableError("The agent's tools could not be checked");
    }
    const extra = enabled.filter((t) => t !== ALLOWED_TOOLSET);
    if (extra.length > 0) {
      options.logger?.error(`hermes: agent ${name} has tools besides its memory (${extra.slice(0, 10).join(', ')}). It will not be used until its home is set up from the template again.`);
      throw new InferenceUnavailableError('The agent has tools it must not have');
    }
  }

  function gatewayClient(name: string): HermesAgentClient {
    return createHermesAgentClient(
      {
        baseUrl: hermes.baseUrl as string,
        agentName: name,
        apiKey: keyFor(name),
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
      return healthSchema.safeParse(await response.json()).data?.ok === true;
    } catch {
      return false;
    }
  }

  /**
   * Whether one agent can answer now. A question first asks the manager to confirm the agent
   * unless this process already has, so an agent the gateway serves is ready only when that
   * confirmation is done or the manager is reachable. Nothing is created here.
   *
   * This runs on every assistant page load, so it is bounded as a whole: the gateway's
   * separation check, the agent's toolsets and the manager's health are asked at the same
   * time, under one deadline. When the deadline passes first, the agent is unavailable.
   */
  async function readiness(name: string): Promise<AgentReadiness> {
    if (!configured) return { gateway: false, agent: 'unavailable' };
    const signal = AbortSignal.timeout(checkTimeoutMs);
    let gatewaySeen = false;

    // None of these three rejects: each failure is an answer.
    const apart = keepsAgentsApart(signal);
    const toolsets = (async (): Promise<'missing' | 'memory-only' | 'refused'> => {
      try {
        const response = await gatewayGet(name, '/v1/toolsets', signal);
        if (!response.ok) {
          await discard(response);
          return response.status === 404 ? 'missing' : 'refused';
        }
        const parsed = toolsetsSchema.safeParse(await response.json());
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
      if (tools === 'missing') return { gateway: true, agent: (await manager) ? 'pending' : 'unavailable' };
      if (tools === 'refused') return { gateway: true, agent: 'unavailable' };
      return { gateway: true, agent: ensured.has(name) || (await manager) ? 'ready' : 'unavailable' };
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

  /** The chat client of one agent, with every check, the line and the retries around it. */
  async function clientFor(name: string, userId: string): Promise<AgentClient> {
    if (!configured) throw new InferenceUnavailableError('No agent host is configured');
    const inner = gatewayClient(name);

    async function ask(request: ModelChatRequest): Promise<ModelChatResponse> {
      await requireSeparation();
      let fresh = ensured.has(name) ? false : await ensure(name);
      for (let attempt = 1; ; attempt++) {
        try {
          await requireMemoryOnly(name);
          return await inner.chat(request);
        } catch (error) {
          // 404: the host does not serve this agent. Either this process's memory of it is
          // stale (the home was removed), or the host has not picked up a new home yet.
          if (!(error instanceof AgentHttpError) || error.status !== 404 || request.signal?.aborted) throw error;
          if (!fresh) {
            ensured.delete(name);
            await ensure(name);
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
        const place = await line.enter(name, userId, longest);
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
        const place = mine ?? (await line.enter(name, userId, waitMs));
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
        place.free(runOver, runOver.then(() => inner.cleanupDone()));
        return orAborted(result, stopping.signal, siteStopping);
      },
    };
  }

  // Runs an earlier process of the site left behind (it was killed, or did not have the time to
  // clean up). Their agents are not asked anything before that is made up for.
  if (configured && options.runs) {
    for (const run of options.runs.listAgentRuns()) {
      options.logger?.warn(`hermes: agent ${run.agentName}: a run was left over when the site last stopped; cleaning it up`);
      line.hold(run.agentName, gatewayClient(run.agentName).cleanUpAfterRestart(run));
    }
  }

  return {
    describe: () => ({ configured, kind: 'hermes' }),

    async available() {
      if (!configured) return false;
      return (await keepsAgentsApart()) === 'yes';
    },

    readiness: (userId, projectId) => readiness(agentNameFor(userId, projectId)),
    clientFor: (userId, projectId) => clientFor(agentNameFor(userId, projectId), userId),

    personalReadiness: (userId) => readiness(personalAgentNameFor(userId)),
    personalClientFor: (userId) => clientFor(personalAgentNameFor(userId), userId),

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
