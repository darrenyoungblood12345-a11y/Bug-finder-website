/**
 * Composition root: builds every service from configuration. The web layer receives the
 * result and adds no wiring of its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from './config.ts';
import type { Clock } from './core/clock.ts';
import { systemClock } from './core/clock.ts';
import type { AgentDirectory, AssistantService, AuthService, GitHubProvider, LabAdapter, ModelClient, PersonalAgentService, ReviewService, StatsService, Store } from './core/ports.ts';
import { holderGone } from './core/process-lock.ts';
import type { LockProbe } from './core/process-lock.ts';
import type { LabEngine } from './lab/ports.ts';
import { openStore } from './db/index.ts';
import { createAuthService } from './auth/index.ts';
import { createGitHubProvider } from './github/index.ts';
import { createLabEngine } from './lab/engine.ts';
import { createFileJobStore } from './lab/job-store.ts';
import { createHttpLabAdapter, createInProcessLabAdapter } from './lab/adapters.ts';
import { createFixtureExecutor } from './lab/executors/fixture.ts';
import { createTrafficWriters, type TrafficWriter } from './lab/traffic.ts';
import { createModelClient } from './model/client.ts';
import { createReviewService } from './reviews/index.ts';
import { createAssistantService } from './assistant/index.ts';
import { createHermesAgents } from './hermes/agents.ts';
import { createPersonalAgentService } from './personal-agent/index.ts';
import { createAgentHostStats } from './stats/agent-host.ts';
import { createStatsService } from './stats/index.ts';
import { tokenUseSource } from './stats/tokens.ts';

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export const consoleLogger: Logger = {
  info: (msg) => console.log(msg),
  warn: (msg) => console.warn(msg),
  error: (msg) => console.error(msg),
};

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export interface Services {
  config: AppConfig;
  clock: Clock;
  logger: Logger;
  store: Store;
  auth: AuthService;
  github: GitHubProvider;
  lab: LabAdapter;
  model: ModelClient;
  /** The agent host: one agent per user and project, plus one personal agent per user. Null when no agent host is configured. */
  agents: AgentDirectory | null;
  reviews: ReviewService;
  assistant: AssistantService;
  /** The personal agent section: one conversation per user about all of their projects. */
  personalAgent: PersonalAgentService;
  /** The stats page: each user's own numbers, one card per stat. */
  stats: StatsService;
  /** The in-process lab engine. Present in fixture mode only (unless the lab was overridden). */
  labEngine: LabEngine | null;
  /**
   * Takes up what an earlier process of the site left unfinished: its runs on the agent host are
   * stopped and cleaned up, reviews it was submitting are submitted again with the next sync, and
   * the in-process lab runs its interrupted jobs again. Findings an earlier version recorded by
   * another rule are brought in line with their evidence. Not done by
   * composing the services, because done beside another site that still runs it would hit that
   * one's live work. src/startup.ts calls it once that is ruled out, before the first request.
   */
  start(): void;
  /** Starts polling the lab for active runs. Safe to call once. */
  startPolling(): void;
  /**
   * Takes no more questions to an agent or the model, gives up on those in progress (each gets its
   * answer from the records) and stops the run on the agent host. Resolves when that is done, at
   * the latest after AGENT_STOP_LIMIT_MS; what was not cleaned up by then is at the next start.
   * Safe to call twice.
   */
  stopAnswering(): Promise<void>;
  /** Stops polling, answering and the in-process lab, and closes the database. */
  close(): Promise<void>;
}

/** Longest a stopping site waits for the agent host to confirm that a run was stopped and cleaned up. */
export const AGENT_STOP_LIMIT_MS = 15_000;

/**
 * How long a starting site brings stored findings in line with their evidence before it answers
 * its first request, and how long at each poll after that. A project whose turn has not come by
 * the time its owner opens a page is done then (see requireAuth in src/web/context.ts).
 */
const SETTLE_AT_START_MS = 15_000;
const SETTLE_PER_POLL_MS = 200;

/** Replace real parts with fakes. Used by tests. */
export interface ServiceOverrides {
  clock?: Clock;
  logger?: Logger;
  fetch?: typeof fetch;
  github?: GitHubProvider;
  lab?: LabAdapter;
  model?: ModelClient;
  agents?: AgentDirectory | null;
  /** Models for the input-logging check in fixture mode. */
  trafficWriters?: TrafficWriter[];
}

/** `owner` is this process as its lock names it, and what that lock is judged by (src/startup.ts). */
export function composeServices(config: AppConfig, overrides: ServiceOverrides = {}, owner?: { identity: string; probe?: LockProbe }): Services {
  const clock = overrides.clock ?? systemClock;
  const logger = overrides.logger ?? consoleLogger;

  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const store = openStore({ path: config.databasePath, clock, owner: owner?.identity });

  const auth = createAuthService({ config, store, clock, fetch: overrides.fetch });
  const github = overrides.github ?? createGitHubProvider({ config, store, clock, fetch: overrides.fetch });
  const model = overrides.model ?? createModelClient(config.model, { fetch: overrides.fetch });

  let labEngine: LabEngine | null = null;
  let lab: LabAdapter;
  if (overrides.lab) {
    lab = overrides.lab;
  } else if (config.mode === 'fixture') {
    // Fixture mode: the same engine and contract as the worker, run in process with the fixture executor.
    const trafficWriters = overrides.trafficWriters ?? createTrafficWriters(config.model, config.traffic.models, { fetch: overrides.fetch });
    labEngine = createLabEngine({
      executor: createFixtureExecutor({ trafficWriters }),
      jobs: createFileJobStore(path.join(config.dataDir, 'fixture-lab-jobs'), { logger }),
      workerId: 'fixture-lab',
      maxAttempts: 2,
      // Local models write the input one request at a time, which takes far longer than the demo apps.
      jobTimeoutMs: trafficWriters.length > 0 ? 900_000 : 120_000,
      clock,
      logger,
    });
    lab = createInProcessLabAdapter(labEngine);
  } else {
    if (!config.lab.url || !config.lab.sharedSecret) throw new Error('Live mode needs LAB_URL and LAB_SHARED_SECRET');
    lab = createHttpLabAdapter({ baseUrl: config.lab.url, sharedSecret: config.lab.sharedSecret, timeoutMs: config.lab.requestTimeoutMs, fetch: overrides.fetch });
  }

  const reviews = createReviewService({ store, github, lab, mode: config.mode, maxActivePerUser: config.reviews.maxActivePerUser, clock, logger });
  // Live mode with an agent host: every user gets one Hermes agent per project. Otherwise the
  // assistant talks to the model directly (or, in fixture mode, answers from the records).
  const agents =
    overrides.agents !== undefined
      ? overrides.agents
      : config.mode === 'live' && config.hermes.baseUrl
        ? createHermesAgents({ hermes: config.hermes, model: config.model, fetch: overrides.fetch, logger, runs: store, process: owner && { identity: owner.identity, gone: (other) => holderGone(other, owner.probe) } })
        : null;
  /** Aborted when the site stops, so that a question to the bare model does not hold that up. */
  const stopped = new AbortController();
  const stoppableModel: ModelClient = {
    describe: () => model.describe(),
    available: () => model.available(),
    estimateTokens: (text) => model.estimateTokens(text),
    chat: (request) => model.chat({ ...request, signal: request.signal ? AbortSignal.any([request.signal, stopped.signal]) : stopped.signal }),
  };
  const projectAssistant = createAssistantService({ store, model: stoppableModel, agents, reviews, mode: config.mode, clock });
  /** Questions to the project assistant that are being answered, whether or not their request is still open. */
  const asks = new Set<Promise<unknown>>();
  const assistant: AssistantService = {
    ...projectAssistant,
    ask(user, projectId, question, chat) {
      const answers = projectAssistant.ask(user, projectId, question, chat);
      asks.add(answers);
      const over = () => asks.delete(answers);
      answers.then(over, over);
      return answers;
    },
  };
  const personalAgent = createPersonalAgentService({ store, agents, reviews, mode: config.mode, clock, logger, waitMs: config.model.timeoutMs });
  // One source per card of the stats page, in the order they are shown.
  const agentHostStats = createAgentHostStats({ hermes: config.hermes, store, mode: config.mode, fetch: overrides.fetch, logger });
  const stats = createStatsService({ sources: [agentHostStats.memory, agentHostStats.storage, tokenUseSource({ store, mode: config.mode, clock })], logger });

  let answersStopped: Promise<void> | null = null;
  function stopAnswering(): Promise<void> {
    if (!answersStopped) {
      stopped.abort();
      // The personal agent goes first, so that its questions say the site was restarted.
      const done = Promise.all([personalAgent.stop(), agents?.stop?.(), Promise.allSettled([...asks])]);
      let limit: NodeJS.Timeout | undefined;
      const late = new Promise<void>((resolve) => {
        limit = setTimeout(() => {
          logger.warn('The agent host did not confirm in time that its run was stopped; the next start cleans up');
          resolve();
        }, AGENT_STOP_LIMIT_MS);
      });
      answersStopped = Promise.race([done.then(() => undefined), late]).finally(() => clearTimeout(limit));
    }
    return answersStopped;
  }

  let timer: NodeJS.Timeout | null = null;
  let ticking = false;
  let catchingUp = false;

  return {
    config,
    clock,
    logger,
    store,
    auth,
    github,
    lab,
    model,
    agents,
    reviews,
    assistant,
    personalAgent,
    stats,
    labEngine,
    start() {
      agents?.recover?.();
      reviews.recover?.();
      labEngine?.start();
      reviews.settleFindings?.({ budgetMs: SETTLE_AT_START_MS });
    },
    startPolling() {
      if (timer) return;
      timer = setInterval(() => {
        reviews.settleFindings?.({ budgetMs: SETTLE_PER_POLL_MS });
        // GitHub can take long to answer; the runs are followed meanwhile.
        if (!catchingUp && reviews.catchUp) {
          catchingUp = true;
          void reviews.catchUp().finally(() => {
            catchingUp = false;
          });
        }
        if (ticking) return;
        ticking = true;
        reviews.syncActiveRuns().finally(() => {
          ticking = false;
        });
      }, config.lab.pollIntervalMs);
      timer.unref();
    },
    stopAnswering,
    async close() {
      await stopAnswering();
      if (timer) clearInterval(timer);
      timer = null;
      if (labEngine) await labEngine.stop();
      store.close();
    },
  };
}
