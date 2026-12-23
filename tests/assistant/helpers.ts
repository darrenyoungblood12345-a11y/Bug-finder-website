import { fixedClock } from '../../src/core/clock.ts';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import type { ModelChatRequest, ModelChatResponse, ModelClient, RunComparison, Store } from '../../src/core/ports.ts';
import type { Project, Run, RunState, User } from '../../src/core/types.ts';
import { openStore } from '../../src/db/index.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { estimateTokens } from '../../src/model/client.ts';

export const SHA_1 = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const SHA_2 = '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
export const SHA_3 = '3333333ccccccccccccccccccccccccccccccccc';
const SNAPSHOT = 'd'.repeat(64);

export const ASSERTION = { id: 'session-cookie-httponly', version: '1' };
export const SOURCE = { id: 'cookie-flags-source', version: '1' };

export interface World {
  store: Store;
  alice: User;
  bob: User;
  project: Project;
  otherProject: Project;
  bobProject: Project;
}

export function world(): World {
  const store = openStore({ path: ':memory:', clock: fixedClock() });
  const alice = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
  const bob = store.ensureFixtureUser({ login: 'bob', displayName: 'Bob' });
  const base = { mode: 'fixture' as const, installationId: null, defaultBranch: 'main' };
  const project = store.createProject({ ...base, userId: alice.id, repoId: 1, repoFullName: 'demo/shop' });
  const otherProject = store.createProject({ ...base, userId: alice.id, repoId: 2, repoFullName: 'demo/blog' });
  const bobProject = store.createProject({ ...base, userId: bob.id, repoId: 3, repoFullName: 'demo/bobs-app' });
  return { store, alice, bob, project, otherProject, bobProject };
}

let counter = 0;

export function addRun(
  store: Store,
  project: Project,
  options: { sha?: string; summary?: string; state?: RunState; results?: CheckResultV1[]; failure?: { code: string; message: string } } = {},
): Run {
  counter += 1;
  const run = store.createRun({
    projectId: project.id,
    userId: project.userId,
    mode: project.mode,
    commitSha: options.sha ?? SHA_1,
    commitSummary: options.summary ?? `Commit number ${counter}`,
    commitCommittedAt: '2026-12-18T10:00:00.000Z',
    checksRequested: (options.results ?? []).map((r) => r.check),
    idempotencyKey: `assistant-test-key-${String(counter).padStart(6, '0')}`,
    snapshotId: SNAPSHOT,
    commitRelations: {},
  });
  const state = options.state ?? 'complete';
  if (options.results && state === 'complete') store.saveRunResults(run.id, options.results);
  return store.updateRun(run.id, { state, failure: options.failure ?? null, finishedAt: state === 'complete' || state === 'failed' ? '2026-12-19T12:00:00.000Z' : null });
}

export function failResult(observed = 'HttpOnly is not set'): CheckResultV1 {
  return {
    check: ASSERTION,
    kind: 'assertion',
    outcome: 'fail',
    summary: 'The session cookie is missing HttpOnly.',
    reason: null,
    duration_ms: 10,
    observations: [
      {
        key: 'cookie:session:httponly',
        title: 'Session cookie lacks HttpOnly',
        status: 'violated',
        severity: 'high',
        expected: 'HttpOnly is set',
        observed,
        location: { type: 'scenario', scenario: 'synthetic-sign-in@1', step: 'login' },
        remediation: 'Set httpOnly: true on the session cookie.',
        evidence: [{ type: 'response_header', summary: 'Set-Cookie header without HttpOnly', data: { value: 'session=[redacted]' }, redactions: ['cookie value'] }],
      },
    ],
  };
}

/** A pass as the check reports it now: its evidence shows that the sign-in was confirmed. */
export function passResult(): CheckResultV1 {
  return {
    check: ASSERTION,
    kind: 'assertion',
    outcome: 'pass',
    summary: 'Every cookie carries HttpOnly.',
    reason: null,
    duration_ms: 10,
    observations: [
      {
        key: 'cookie:session:httponly',
        title: 'Session cookie lacks HttpOnly',
        status: 'satisfied',
        severity: 'high',
        expected: 'HttpOnly is set',
        observed: 'HttpOnly is set',
        location: { type: 'scenario', scenario: 'synthetic-sign-in@1', step: 'login' },
        remediation: null,
        evidence: [
          {
            type: 'response_header',
            summary: 'Every cookie of the confirmed sign-in carries HttpOnly',
            data: { session_check: { target: '/account', with_cookies: 200, without_cookies: 302, after_wrong_password: 302 } },
            redactions: ['cookie value'],
          },
        ],
      },
    ],
  };
}

/** The same from the first releases of the check, which did not confirm the sign-in: no evidence of a pass. */
export function unconfirmedPassResult(): CheckResultV1 {
  const pass = passResult();
  return { ...pass, observations: pass.observations.map((o) => ({ ...o, evidence: [{ type: 'response_header', summary: 'Every cookie carries HttpOnly', data: { value: 'session=[redacted]; HttpOnly' }, redactions: ['cookie value'] }] })) };
}

export function errorResult(reason = 'The app did not start within 20 seconds.'): CheckResultV1 {
  return { check: ASSERTION, kind: 'assertion', outcome: 'error', summary: 'No verdict.', reason, duration_ms: 10, observations: [] };
}

export function openFinding(store: Store, project: Project, run: Run, title = 'Session cookie lacks HttpOnly', key = `cookie:${title.length}:${run.id}`) {
  const finding = store.insertFinding({
    projectId: project.id,
    checkId: ASSERTION.id,
    key,
    kind: 'failed_assertion',
    title,
    severity: 'high',
    firstRunId: run.id,
    lastSeenRunId: run.id,
    lastSeenCommitSha: run.commitSha,
  });
  store.addFindingEvent({ findingId: finding.id, projectId: project.id, runId: run.id, observationId: null, type: 'opened', detail: 'First seen.' });
  return finding;
}

export interface FakeModel extends ModelClient {
  requests: ModelChatRequest[];
  reply: (request: ModelChatRequest) => string | Promise<string>;
}

export function fakeModel(options: { contextTokens?: number; maxOutputTokens?: number | null; replyReserveTokens?: number; reply?: FakeModel['reply'] } = {}): FakeModel {
  const model: FakeModel = {
    requests: [],
    reply: options.reply ?? (() => 'No answer.'),
    describe: () => ({ configured: true, model: 'fake-local-model', contextTokens: options.contextTokens ?? 1_048_576, maxOutputTokens: options.maxOutputTokens === undefined ? 4096 : options.maxOutputTokens, replyReserveTokens: options.replyReserveTokens ?? options.maxOutputTokens ?? 4096 }),
    available: async () => true,
    async chat(request: ModelChatRequest): Promise<ModelChatResponse> {
      model.requests.push(request);
      return { content: await model.reply(request), model: 'fake-local-model', usage: null };
    },
    estimateTokens,
  };
  return model;
}

export function outage(): never {
  throw new InferenceUnavailableError('The local model could not be reached');
}

export function fakeReviews(store: Store, build: (base: Run, head: Run) => RunComparison | null = () => null) {
  const calls: Array<{ userId: string; baseRunId: string; headRunId: string }> = [];
  return {
    calls,
    compareRuns(userId: string, baseRunId: string, headRunId: string): RunComparison | null {
      calls.push({ userId, baseRunId, headRunId });
      const base = store.getRun(userId, baseRunId);
      const head = store.getRun(userId, headRunId);
      return base && head ? build(base, head) : null;
    },
  };
}

export function promptText(request: ModelChatRequest | undefined): string {
  if (!request) throw new Error('the model was not called');
  return [request.system, ...request.messages.map((m) => m.content)].join('\n---\n');
}

/** The chat that earlier messages are stored in for a test: the user's newest one here, made when there is none. `projectId` null is the personal agent's. */
export function chatIn(store: Store, userId: string, projectId: string | null = null): string {
  return (store.listChats(userId, projectId, { limit: 1 })[0] ?? store.createChat({ userId, projectId, title: 'Earlier conversation' })).id;
}
