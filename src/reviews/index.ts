import { createHash } from 'node:crypto';
import { CONTRACT_VERSION } from '../lab/contract.ts';
import type { CheckRef, JobRequestV1, JobStatusV1 } from '../lab/contract.ts';
import { CHECK_CATALOG } from '../checks/catalog.ts';
import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import {
  AccessRevokedError,
  GitHubAuthRequiredError,
  LabUnavailableError,
  NotFoundError,
  RepoNotApprovedError,
  ValidationError,
} from '../core/errors.ts';
import type { CatalogEntry, GitHubProvider, LabAdapter, ReviewService, StartReviewInput, Store } from '../core/ports.ts';
import type { CommitRelation, Mode, Project, Run, User } from '../core/types.ts';
import { compareReports } from './compare.ts';
import { reconcileCompletedRun, reconcileFailedRun } from './reconcile.ts';

export interface ReviewLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface ReviewServiceDeps {
  store: Store;
  github: GitHubProvider;
  lab: LabAdapter;
  mode: Mode;
  clock?: Clock;
  logger?: ReviewLogger;
}

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const REQUEST_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,100}$/;
const MAX_RELATED_COMMITS = 20;
const RUNS_SCANNED_FOR_RELATIONS = 200;

const silentLogger: ReviewLogger = { info() {}, warn() {}, error() {} };

function errorLabel(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? `${err.name} (${code})` : err.name;
  }
  return 'unknown error';
}

function validateChecks(raw: unknown): CheckRef[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ValidationError('Choose at least one check');
  const seen = new Set<string>();
  const indexes: number[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new ValidationError('Unknown check');
    const { id, version } = item as { id?: unknown; version?: unknown };
    if (typeof id !== 'string' || typeof version !== 'string') throw new ValidationError('Unknown check');
    const index = CHECK_CATALOG.findIndex((e) => e.ref.id === id && e.ref.version === version);
    if (index === -1) throw new ValidationError('Unknown check or check version');
    const key = `${id}@${version}`;
    if (seen.has(key)) throw new ValidationError('A check was listed twice');
    seen.add(key);
    indexes.push(index);
  }
  return indexes.sort((a, b) => a - b).map((i) => {
    const ref = (CHECK_CATALOG[i] as CatalogEntry).ref;
    return { id: ref.id, version: ref.version };
  });
}

export function idempotencyKeyFor(userId: string, projectId: string, requestToken: string): string {
  const digest = createHash('sha256').update(`${userId}\n${projectId}\n${requestToken}`).digest('hex');
  return `rv_${digest}`.slice(0, 60);
}

export function createReviewService(deps: ReviewServiceDeps): ReviewService {
  const { store, github, lab, mode } = deps;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? silentLogger;
  const now = (): string => clock.now().toISOString();

  /** A snapshot can be shared by runs of the same commit: keep it while one of them is still active. */
  async function discardSnapshot(snapshotId: string): Promise<void> {
    try {
      if (store.listActiveRuns().some((r) => r.snapshotId === snapshotId)) return;
      await github.discardSnapshot(snapshotId);
    } catch (err) {
      logger.warn(`reviews: could not discard a snapshot: ${errorLabel(err)}`);
    }
  }

  async function commitRelations(user: User, project: Project, repo: Parameters<GitHubProvider['compareCommits']>[1], sha: string) {
    const shas: string[] = [];
    for (const run of store.listRuns(user.id, project.id, { limit: RUNS_SCANNED_FOR_RELATIONS })) {
      if (!shas.includes(run.commitSha)) shas.push(run.commitSha);
      if (shas.length >= MAX_RELATED_COMMITS) break;
    }
    const entries = await Promise.all(
      shas.map(async (other): Promise<[string, CommitRelation]> => {
        if (other === sha) return [other, 'identical'];
        try {
          return [other, await github.compareCommits(user.id, repo, other, sha)];
        } catch (err) {
          logger.warn(`reviews: commit comparison failed: ${errorLabel(err)}`);
          return [other, 'unknown'];
        }
      }),
    );
    return Object.fromEntries(entries) as Record<string, CommitRelation>;
  }

  async function startReview(user: User, projectId: string, input: StartReviewInput): Promise<Run> {
    const project = store.getProject(user.id, projectId);
    if (!project || project.mode !== mode) throw new NotFoundError('Project not found');

    const { commitSha, requestToken } = (input ?? {}) as Partial<StartReviewInput>;
    if (typeof commitSha !== 'string' || !SHA_PATTERN.test(commitSha)) throw new ValidationError('The commit must be a full 40-character commit id');
    if (typeof requestToken !== 'string' || !REQUEST_TOKEN_PATTERN.test(requestToken)) throw new ValidationError('The request token is missing or invalid');
    const checks = validateChecks(input?.checks);

    const idempotencyKey = idempotencyKeyFor(user.id, project.id, requestToken);
    const existing = store.getRunByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (existing.userId === user.id && existing.projectId === project.id) return existing;
      throw new ValidationError('The request token was already used');
    }

    const repo = await github.checkRepoAccess(user.id, project.repoId);
    if (!repo) {
      store.setProjectAccess(project.id, 'revoked', now());
      throw new AccessRevokedError();
    }
    store.setProjectAccess(project.id, 'ok', now());

    const commit = await github.getCommit(user.id, repo, commitSha);
    if (!commit) throw new ValidationError('Unknown commit');

    const relations = await commitRelations(user, project, repo, commitSha);
    const { snapshotId } = await github.prepareSnapshot(user.id, repo, commitSha);

    const request: JobRequestV1 = {
      contract_version: CONTRACT_VERSION,
      idempotency_key: idempotencyKey,
      mode,
      subject: { user_ref: user.id, project_ref: project.id },
      source: { repository: project.repoFullName, commit_sha: commitSha, snapshot_id: snapshotId },
      checks,
      submitted_at: now(),
    };

    let accepted;
    try {
      accepted = await lab.submit(request);
    } catch (err) {
      await discardSnapshot(snapshotId);
      throw err;
    }

    let run: Run;
    try {
      run = store.createRun({
        projectId: project.id,
        userId: user.id,
        mode,
        commitSha,
        commitSummary: commit.summary,
        commitCommittedAt: commit.committedAt ?? null,
        checksRequested: checks,
        idempotencyKey,
        snapshotId,
        commitRelations: relations,
      });
    } catch (err) {
      const raced = store.getRunByIdempotencyKey(idempotencyKey);
      if (raced && raced.userId === user.id && raced.projectId === project.id) return raced;
      throw err;
    }
    // A terminal state is left for syncRun, which stores results and reconciles findings.
    const state = accepted.state === 'running' ? 'running' : 'queued';
    return store.updateRun(run.id, { labJobId: accepted.job_id, state });
  }

  function failRun(run: Run, failure: { code: string; message: string }, finishedAt: string): Run | null {
    return store.transaction(() => {
      const current = store.getRunUnscoped(run.id);
      if (!current || current.state === 'complete' || current.state === 'failed' || current.reconciled) return null;
      reconcileFailedRun(store, current, failure);
      return store.updateRun(run.id, { state: 'failed', failure, finishedAt, labUnreachableSince: null, reconciled: true });
    });
  }

  function completeRun(run: Run, status: JobStatusV1): Run | null {
    return store.transaction(() => {
      const current = store.getRunUnscoped(run.id);
      if (!current || current.state === 'complete' || current.state === 'failed' || current.reconciled) return null;
      store.saveRunResults(run.id, status.results ?? []);
      reconcileCompletedRun(store, current);
      return store.updateRun(run.id, {
        state: 'complete',
        reconciled: true,
        attempt: status.attempt,
        progress: status.progress,
        startedAt: status.started_at ?? current.startedAt,
        finishedAt: status.finished_at ?? now(),
        labRunner: status.lab.runner,
        labWorkerId: status.lab.worker_id,
        labUnreachableSince: null,
      });
    });
  }

  async function syncLoaded(run: Run): Promise<Run> {
    if (run.state === 'complete' || run.state === 'failed') return run;

    let status: JobStatusV1 | null;
    if (run.labJobId === null) {
      status = null;
    } else {
      try {
        status = await lab.status(run.labJobId);
      } catch (err) {
        if (!(err instanceof LabUnavailableError)) throw err;
        if (run.labUnreachableSince) return run;
        return store.updateRun(run.id, { labUnreachableSince: now() });
      }
    }

    let finished: Run | null;
    if (status === null) {
      finished = failRun(run, { code: 'lab_lost_job', message: 'The lab no longer knows this job, so the run did not finish.' }, now());
    } else if (status.source.commit_sha !== run.commitSha) {
      finished = failRun(run, { code: 'lab_mismatch', message: 'The lab reported on a different commit than this run, so its results were not used.' }, now());
    } else if (status.state === 'queued' || status.state === 'running') {
      return store.updateRun(run.id, {
        state: status.state,
        attempt: status.attempt,
        progress: status.progress,
        startedAt: status.started_at ?? null,
        labRunner: status.lab.runner,
        labWorkerId: status.lab.worker_id,
        labUnreachableSince: null,
      });
    } else if (status.state === 'failed') {
      const failure = status.failure ?? { code: 'internal', message: 'The lab reported a failure without details.' };
      finished = failRun(run, { code: failure.code, message: failure.message }, status.finished_at ?? now());
    } else {
      finished = completeRun(run, status);
    }

    if (!finished) return store.getRunUnscoped(run.id) ?? run;
    await discardSnapshot(finished.snapshotId);
    return finished;
  }

  return {
    listChecks(): CatalogEntry[] {
      return CHECK_CATALOG.map((entry) => ({ ...entry, ref: { ...entry.ref } }));
    },

    async labStatus() {
      const result = await lab.health();
      if (!result.online) return { online: false, detail: result.detail || 'The lab cannot be reached.' };
      if (!result.health.ok) return { online: false, detail: result.health.detail ?? 'The lab answered but reports that it is not ready.' };
      return { online: true, detail: null };
    },

    async refreshAccess(user: User, projectId: string): Promise<Project | null> {
      const project = store.getProject(user.id, projectId);
      if (!project || project.mode !== mode) return null;
      try {
        const repo = await github.checkRepoAccess(user.id, project.repoId);
        store.setProjectAccess(project.id, repo ? 'ok' : 'revoked', now());
      } catch (err) {
        if (err instanceof GitHubAuthRequiredError) throw err;
        if (err instanceof RepoNotApprovedError) {
          store.setProjectAccess(project.id, 'revoked', now());
        } else {
          logger.warn(`reviews: access check failed: ${errorLabel(err)}`);
        }
      }
      return store.getProject(user.id, projectId);
    },

    startReview,

    async syncRun(userId: string, runId: string): Promise<Run | null> {
      const run = store.getRun(userId, runId);
      if (!run || run.mode !== mode) return null;
      return syncLoaded(run);
    },

    async syncActiveRuns(): Promise<void> {
      let runs: Run[];
      try {
        runs = store.listActiveRuns().filter((r) => r.mode === mode);
      } catch (err) {
        logger.error(`reviews: could not list active runs: ${errorLabel(err)}`);
        return;
      }
      for (const run of runs) {
        try {
          await syncLoaded(run);
        } catch (err) {
          logger.error(`reviews: sync of run ${run.id} failed: ${errorLabel(err)}`);
        }
      }
    },

    compareRuns(userId: string, baseRunId: string, headRunId: string) {
      const base = store.getRunReport(userId, baseRunId);
      const head = store.getRunReport(userId, headRunId);
      if (!base || !head || base.run.projectId !== head.run.projectId) return null;
      return compareReports(store, base, head);
    },
  };
}
