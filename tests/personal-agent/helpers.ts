import { InferenceUnavailableError } from '../../src/core/errors.ts';
import type { AgentDirectory, AgentReadiness, ModelChatRequest } from '../../src/core/ports.ts';
import type { Mode, Project } from '../../src/core/types.ts';
import { createPersonalAgentService } from '../../src/personal-agent/index.ts';
import { fakeModel, fakeReviews, world } from '../assistant/helpers.ts';
import type { FakeModel, World } from '../assistant/helpers.ts';

/** The assistant tests' world, with every project in live mode, so an agent can be asked about them. */
export function liveWorld(): World {
  const w = world();
  const live = (p: Project) =>
    w.store.createProject({ userId: p.userId, mode: 'live', repoId: p.repoId, repoFullName: p.repoFullName, installationId: null, defaultBranch: 'main' });
  return { ...w, project: live(w.project), otherProject: live(w.otherProject), bobProject: live(w.bobProject) };
}

export interface FakeAgents extends AgentDirectory {
  asked: string[];
}

/** A stand-in agent host where `client` is everyone's personal agent. */
export function fakeAgents(client: FakeModel, options: { configured?: boolean; up?: boolean; down?: boolean; readiness?: AgentReadiness } = {}): FakeAgents {
  const asked: string[] = [];
  return {
    asked,
    describe: () => ({ configured: options.configured !== false, kind: 'hermes' }),
    available: async () => options.up !== false,
    async clientFor() {
      throw new Error('The personal agent section must never use a per-project agent');
    },
    async personalClientFor(userId) {
      asked.push(userId);
      if (options.down) throw new InferenceUnavailableError('The agent manager could not be reached');
      return client;
    },
    ...(options.readiness ? { personalReadiness: async () => options.readiness! } : {}),
  };
}

export function service(w: World, options: { mode?: Mode; agents?: AgentDirectory | null } = {}) {
  return createPersonalAgentService({ store: w.store, agents: options.agents ?? null, reviews: fakeReviews(w.store), mode: options.mode ?? 'live' });
}

/** A service whose agent gives this reply, and the agent itself. */
export function answering(w: World, reply: FakeModel['reply'], model: Parameters<typeof fakeModel>[0] = {}) {
  const agent = fakeModel({ ...model, reply });
  return { agent, personal: service(w, { agents: fakeAgents(agent) }) };
}

/** An agent whose prompt budget (context - reply reserve - margin) is `budget` tokens. */
export function budgetOf(budget: number) {
  return { contextTokens: 256 + 2000 + budget, maxOutputTokens: 256 };
}

export function sizeOf(agent: FakeModel, request: ModelChatRequest): number {
  return agent.estimateTokens(request.system) + request.messages.reduce((n, m) => n + agent.estimateTokens(m.content), 0);
}

export interface SentProject {
  repository: string;
  runs: Array<{ id: string }>;
  findings: Array<{ id: string; status: string; events: unknown[] }>;
  whatChanged: string[];
  notes: Array<{ body: string }>;
  notListed?: Record<string, number>;
}

/** The records block of a request, parsed. */
export function sentRecords(request: ModelChatRequest | undefined): SentProject[] {
  const content = request!.messages.at(-1)!.content;
  return (JSON.parse(/<records>\n([\s\S]*)\n<\/records>/.exec(content)![1]!) as { projects: SentProject[] }).projects;
}
