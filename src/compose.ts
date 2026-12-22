/**
 * Composition root: builds every service from configuration. The web layer receives the
 * result and adds no wiring of its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from './config.ts';
import type { Clock } from './core/clock.ts';
import { systemClock } from './core/clock.ts';
import type { AgentDirectory, AssistantService, AuthService, GitHubProvider, LabAdapter, ModelClient, PersonalAgentService, ReviewService, Store } from './core/ports.ts';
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
  /** The in-process lab engine. Present in fixture mode only (unless the lab was overridden). */
  labEngine: LabEngine | null;
  /** Starts polling the lab for active runs. Safe to call once. */
  startPolling(): void;
  /** Stops polling, stops the in-process lab and closes the database. */
  close(): Promise<void>;
}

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

export function composeServices(config: AppConfig, overrides: ServiceOverrides = {}): Services {
  const clock = overrides.clock ?? systemClock;
  const logger = overrides.logger ?? consoleLogger;

  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const store = openStore({ path: config.databasePath, clock });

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
    labEngine.start();
    lab = createInProcessLabAdapter(labEngine);
  } else {
    if (!config.lab.url || !config.lab.sharedSecret) throw new Error('Live mode needs LAB_URL and LAB_SHARED_SECRET');
    lab = createHttpLabAdapter({ baseUrl: config.lab.url, sharedSecret: config.lab.sharedSecret, timeoutMs: config.lab.requestTimeoutMs, fetch: overrides.fetch });
  }

  const reviews = createReviewService({ store, github, lab, mode: config.mode, clock, logger });
  // Live mode with an agent host: every user gets one Hermes agent per project. Otherwise the
  // assistant talks to the model directly (or, in fixture mode, answers from the records).
  const agents =
    overrides.agents !== undefined
      ? overrides.agents
      : config.mode === 'live' && config.hermes.baseUrl
        ? createHermesAgents({ hermes: config.hermes, model: config.model, fetch: overrides.fetch, logger })
        : null;
  const assistant = createAssistantService({ store, model, agents, reviews, mode: config.mode, clock });
  const personalAgent = createPersonalAgentService({ store, agents, reviews, mode: config.mode, clock, logger });

  let timer: NodeJS.Timeout | null = null;
  let ticking = false;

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
    labEngine,
    startPolling() {
      if (timer) return;
      timer = setInterval(() => {
        if (ticking) return;
        ticking = true;
        reviews.syncActiveRuns().finally(() => {
          ticking = false;
        });
      }, config.lab.pollIntervalMs);
      timer.unref();
    },
    async close() {
      if (timer) clearInterval(timer);
      timer = null;
      if (labEngine) await labEngine.stop();
      store.close();
    },
  };
}
