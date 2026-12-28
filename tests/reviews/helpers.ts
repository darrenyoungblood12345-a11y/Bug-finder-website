import { fixedClock } from '../../src/core/clock.ts';
import { LabUnavailableError } from '../../src/core/errors.ts';
import type { AuthorizedRepos, CommitInfo, GitHubProvider, LabAdapter, RepoRef, Store } from '../../src/core/ports.ts';
import type { CommitRelation, FindingEvent, Project, User } from '../../src/core/types.ts';
import { openStore } from '../../src/db/index.ts';
import type { CheckRef, CheckResultV1, JobAcceptedV1, JobFailureInfo, JobRequestV1, JobStatusV1, LabHealthV1 } from '../../src/lab/contract.ts';
import { ADDED_REQUEST_FIELDS } from '../../src/lab/contract.ts';
import { FIXTURE_REPOS, findFixtureRepo, fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { CHECK_CATALOG, CHECK_COOKIE_FLAGS_SOURCE, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import { createReviewService } from '../../src/reviews/index.ts';
import type { ReviewService } from '../../src/core/ports.ts';

export const SHOP = FIXTURE_REPOS[0]!;
export const NOTES = FIXTURE_REPOS[1]!;
export const C1 = SHOP.commits[0]!.sha;
export const C2 = SHOP.commits[1]!.sha;
export const C3 = SHOP.commits[2]!.sha;
export const ALL_CHECKS: CheckRef[] = [CHECK_SESSION_COOKIE_HTTPONLY, CHECK_COOKIE_FLAGS_SOURCE, CHECK_MODEL_SOURCE_REVIEW].map((c) => ({ ...c }));
export const COOKIE = { ...CHECK_SESSION_COOKIE_HTTPONLY };
export const SOURCE = { ...CHECK_COOKIE_FLAGS_SOURCE };
export const MODEL = { ...CHECK_MODEL_SOURCE_REVIEW };

let tokenCounter = 0;
export function token(): string {
  tokenCounter += 1;
  return `request-token-${String(tokenCounter).padStart(6, '0')}`;
}

export const quietLogger = { info() {}, warn() {}, error() {} };

export interface FakeGitHub extends GitHubProvider {
  revoked: boolean;
  /** `${base}>${head}` -> relation, overrides the straight-line history. */
  relationOverrides: Map<string, CommitRelation>;
  failCompare: boolean;
  calls: { checkRepoAccess: number; getCommit: number; compareCommits: number; prepareSnapshot: number; discardSnapshot: number };
  discarded: string[];
}

function toRepoRef(repo: (typeof FIXTURE_REPOS)[number]): RepoRef {
  return { id: repo.id, fullName: repo.fullName, private: false, defaultBranch: repo.defaultBranch, installationId: null };
}

export function fakeGitHub(): FakeGitHub {
  const gh: FakeGitHub = {
    mode: 'fixture',
    revoked: false,
    relationOverrides: new Map(),
    failCompare: false,
    calls: { checkRepoAccess: 0, getCommit: 0, compareCommits: 0, prepareSnapshot: 0, discardSnapshot: 0 },
    discarded: [],
    installUrl: () => null,
    async listAuthorizedRepos(): Promise<AuthorizedRepos> {
      return { installationCount: 1, repos: FIXTURE_REPOS.map(toRepoRef), notApproved: [] };
    },
    async checkRepoAccess(_userId: string, repoId: number) {
      gh.calls.checkRepoAccess += 1;
      if (gh.revoked) return null;
      const repo = findFixtureRepo(repoId);
      return repo ? toRepoRef(repo) : null;
    },
    async listCommits(_userId: string, repo: RepoRef): Promise<CommitInfo[]> {
      const found = findFixtureRepo(repo.id);
      return (found?.commits ?? []).map((c) => ({ sha: c.sha, summary: c.summary, authorName: c.authorName, committedAt: c.committedAt })).reverse();
    },
    async getCommit(_userId: string, repo: RepoRef, sha: string) {
      gh.calls.getCommit += 1;
      const c = findFixtureRepo(repo.id)?.commits.find((x) => x.sha === sha);
      return c ? { sha: c.sha, summary: c.summary, authorName: c.authorName, committedAt: c.committedAt } : null;
    },
    async compareCommits(_userId: string, repo: RepoRef, baseSha: string, headSha: string): Promise<CommitRelation> {
      gh.calls.compareCommits += 1;
      if (gh.failCompare) throw new Error('compare failed');
      const override = gh.relationOverrides.get(`${baseSha}>${headSha}`);
      if (override) return override;
      const commits = findFixtureRepo(repo.id)?.commits ?? [];
      const b = commits.findIndex((c) => c.sha === baseSha);
      const h = commits.findIndex((c) => c.sha === headSha);
      if (b === -1 || h === -1) return 'unknown';
      return h > b ? 'ahead' : h < b ? 'behind' : 'identical';
    },
    commitsSince: async () => ({ relation: 'unknown', count: null }),
    async prepareSnapshot(_userId: string, repo: RepoRef, sha: string) {
      gh.calls.prepareSnapshot += 1;
      return { snapshotId: fixtureSnapshotId(repo.fullName, sha) };
    },
    async discardSnapshot(snapshotId: string) {
      gh.calls.discardSnapshot += 1;
      gh.discarded.push(snapshotId);
    },
  };
  return gh;
}

// ---------------------------------------------------------------------------------------
// Scripted lab
// ---------------------------------------------------------------------------------------

export type Script = { kind: 'status'; state: 'queued' | 'running' } | { kind: 'complete'; results: CheckResultV1[] } | { kind: 'failed'; failure: JobFailureInfo; neverStarted?: boolean } | { kind: 'null' } | { kind: 'unreachable' } | { kind: 'mismatch'; results: CheckResultV1[] };

export interface ScriptedLab extends LabAdapter {
  requests: JobRequestV1[];
  submits: number;
  statusCalls: number;
  /** The jobs the lab was told to cancel, one entry per call. A waiting job ends at once, as in the real lab; a running one goes by its script. */
  cancels: string[];
  offline: boolean;
  /** What the next status call for each job returns. Defaults to "complete" with the queued results. */
  script: Map<string, Script>;
  /** Results to use for the next submitted job. */
  nextResults: CheckResultV1[] | null;
  nextScript: Script | null;
}

let jobCounter = 0;

export function scriptedLab(): ScriptedLab {
  const requestsByJob = new Map<string, JobRequestV1>();
  const lab: ScriptedLab = {
    requests: [],
    submits: 0,
    statusCalls: 0,
    cancels: [],
    offline: false,
    script: new Map(),
    nextResults: null,
    nextScript: null,
    async health() {
      if (lab.offline) return { online: false, detail: 'The lab cannot be reached.' };
      const health: LabHealthV1 = { contract_version: '1', ok: true, worker_id: 'scripted', runner: 'fixture', checks: CHECK_CATALOG.map((c) => ({ ...c.ref })), queued: 0, running: 0, detail: null, request_fields: [...ADDED_REQUEST_FIELDS] };
      return { online: true, health };
    },
    async submit(request: JobRequestV1): Promise<JobAcceptedV1> {
      lab.submits += 1;
      if (lab.offline) throw new LabUnavailableError();
      jobCounter += 1;
      const jobId = `job_scripted${String(jobCounter).padStart(6, '0')}`;
      lab.requests.push(request);
      requestsByJob.set(jobId, request);
      const script = lab.nextScript ?? { kind: 'complete' as const, results: lab.nextResults ?? [] };
      lab.script.set(jobId, script);
      lab.nextScript = null;
      lab.nextResults = null;
      return { contract_version: '1', job_id: jobId, state: 'queued', duplicate: false };
    },
    async status(jobId: string): Promise<JobStatusV1 | null> {
      lab.statusCalls += 1;
      const script = lab.script.get(jobId);
      const request = requestsByJob.get(jobId) ?? null;
      if (!script || !request) return null;
      if (script.kind === 'unreachable') throw new LabUnavailableError();
      if (script.kind === 'null') return null;
      const base: JobStatusV1 = {
        contract_version: '1',
        job_id: jobId,
        idempotency_key: request.idempotency_key,
        mode: request.mode,
        state: 'queued',
        attempt: 1,
        max_attempts: 2,
        source: { ...request.source },
        checks_requested: request.checks,
        progress: { phase: 'queued', checks_done: 0, checks_total: request.checks.length },
        results: null,
        failure: null,
        accepted_at: '2026-12-19T12:00:00.000Z',
        started_at: null,
        finished_at: null,
        lab: { worker_id: 'scripted', runner: 'fixture' },
      };
      if (script.kind === 'status') {
        return { ...base, state: script.state, started_at: script.state === 'running' ? '2026-12-19T12:00:01.000Z' : null, progress: { phase: script.state, checks_done: 0, checks_total: request.checks.length } };
      }
      const finished = { started_at: '2026-12-19T12:00:01.000Z', finished_at: '2026-12-19T12:00:05.000Z' };
      if (script.kind === 'failed') return { ...base, ...finished, state: 'failed', attempt: 2, failure: script.failure, ...(script.neverStarted ? { started_at: null } : {}) };
      const progress = { phase: 'done', checks_done: request.checks.length, checks_total: request.checks.length };
      if (script.kind === 'mismatch') {
        return { ...base, ...finished, progress, state: 'complete', results: script.results, source: { ...request.source, commit_sha: 'f'.repeat(40) } };
      }
      return { ...base, ...finished, progress, state: 'complete', results: script.results };
    },
    async cancel(jobId: string): Promise<JobStatusV1 | null> {
      if (lab.offline) throw new LabUnavailableError();
      lab.cancels.push(jobId);
      const script = lab.script.get(jobId);
      if (script?.kind === 'status' && script.state === 'queued') lab.script.set(jobId, { kind: 'failed', failure: { code: 'cancelled', message: 'Cancelled.' }, neverStarted: true });
      return lab.status(jobId);
    },
  };
  return lab;
}

// ---------------------------------------------------------------------------------------
// Check results for the scripted lab
// ---------------------------------------------------------------------------------------

export const COOKIE_KEY = 'sign-in:cookie:sid';
export const SOURCE_KEY = 'server.js:12:cookie-httponly';

/** What the session-cookie check stores with every verdict: the sign-in was confirmed. A pass without it proves nothing. */
export const SESSION_CONFIRMED = { session_check: { target: 'redirect', with_cookies: 200, without_cookies: 302, after_wrong_password: 302 } };

function cookieObservation(status: 'violated' | 'satisfied', key = COOKIE_KEY) {
  return {
    key,
    title: 'Session cookie sid is HttpOnly',
    status,
    severity: 'high' as const,
    expected: 'HttpOnly is set',
    observed: status === 'violated' ? 'HttpOnly is missing' : 'HttpOnly is set',
    location: { type: 'scenario' as const, scenario: 'synthetic-sign-in@1', step: 'sign-in' },
    remediation: status === 'violated' ? 'Set httpOnly: true on the session cookie.' : null,
    evidence: [{ type: 'response_header' as const, summary: 'Set-Cookie header from sign-in', data: { attributes: ['Path=/'], ...SESSION_CONFIRMED }, redactions: ['cookie value (32 characters)'] }],
  };
}

export function cookieResult(outcome: 'pass' | 'fail' | 'skipped' | 'unsupported' | 'error', extra: { otherKeyViolated?: boolean } = {}): CheckResultV1 {
  if (outcome === 'skipped' || outcome === 'unsupported' || outcome === 'error') {
    return { check: COOKIE, kind: 'assertion', outcome, summary: `The check ${outcome}.`, reason: `Scripted ${outcome} reason.`, observations: [], duration_ms: 1 };
  }
  if (extra.otherKeyViolated) {
    return { check: COOKIE, kind: 'assertion', outcome: 'fail', summary: 'Another cookie failed.', reason: null, observations: [cookieObservation('violated', 'sign-in:cookie:other')], duration_ms: 5 };
  }
  return {
    check: COOKIE,
    kind: 'assertion',
    outcome,
    summary: outcome === 'pass' ? 'Every cookie is HttpOnly.' : 'A cookie is missing HttpOnly.',
    reason: null,
    observations: [cookieObservation(outcome === 'pass' ? 'satisfied' : 'violated')],
    duration_ms: 5,
  };
}

/** The note the input-logging check stores for each test entry of a field. By default its text was looked for whole. */
export function testEntry(data: CheckResultV1['observations'][number]['evidence'][number]['data'] = {}): CheckResultV1['observations'][number]['evidence'][number] {
  return {
    type: 'note',
    summary: 'Written by m as New user',
    data: { model: 'm', user_type: 'New user', input: 'Note', field: 'body', text: 'my card pin is 4711', in_logs: false, text_searched: true, ...data },
    redactions: [],
  };
}

export function sourceResult(outcome: 'flagged' | 'nothing_flagged' | 'skipped'): CheckResultV1 {
  if (outcome === 'skipped') {
    return { check: SOURCE, kind: 'source_review', outcome, summary: 'Skipped.', reason: 'Scripted skip.', observations: [], duration_ms: 1 };
  }
  return {
    check: SOURCE,
    kind: 'source_review',
    outcome,
    summary: outcome === 'flagged' ? 'One cookie is set without HttpOnly.' : 'Nothing flagged.',
    reason: null,
    observations:
      outcome === 'flagged'
        ? [
            {
              key: SOURCE_KEY,
              title: 'Cookie set without HttpOnly',
              status: 'suspected',
              severity: 'medium',
              expected: 'httpOnly: true',
              observed: 'no httpOnly option',
              location: { type: 'source', path: 'server.js', line_start: 12, line_end: null },
              remediation: 'Add httpOnly: true.',
              evidence: [],
            },
          ]
        : [],
    duration_ms: 2,
  };
}

// ---------------------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------------------

export interface World {
  store: Store;
  clock: ReturnType<typeof fixedClock>;
  alex: User;
  blake: User;
  shop: Project;
  notes: Project;
  blakeShop: Project;
  github: FakeGitHub;
}

export function world(): World {
  const clock = fixedClock();
  const store = openStore({ path: ':memory:', clock });
  const alex = store.ensureFixtureUser({ login: 'fixture-alex', displayName: 'Alex (fixture user)' });
  const blake = store.ensureFixtureUser({ login: 'fixture-blake', displayName: 'Blake (fixture user)' });
  const base = { mode: 'fixture' as const, installationId: null, defaultBranch: 'main' };
  const shop = store.createProject({ ...base, userId: alex.id, repoId: SHOP.id, repoFullName: SHOP.fullName });
  const notes = store.createProject({ ...base, userId: alex.id, repoId: NOTES.id, repoFullName: NOTES.fullName });
  const blakeShop = store.createProject({ ...base, userId: blake.id, repoId: SHOP.id, repoFullName: SHOP.fullName });
  return { store, clock, alex, blake, shop, notes, blakeShop, github: fakeGitHub() };
}

export function service(w: World, lab: LabAdapter): ReviewService {
  return createReviewService({ store: w.store, github: w.github, lab, mode: 'fixture', clock: w.clock, logger: quietLogger });
}

export function eventsOf(store: Store, userId: string, findingId: string): FindingEvent[] {
  return store.getFinding(userId, findingId)?.events ?? [];
}
