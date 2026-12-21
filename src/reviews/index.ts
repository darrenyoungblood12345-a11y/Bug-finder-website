import { createHash } from 'node:crypto';
import { CONTRACT_VERSION, checkRefKey } from '../lab/contract.ts';
import type { CheckRef, JobRequestV1, JobStatusV1 } from '../lab/contract.ts';
import { CHECK_CATALOG } from '../checks/catalog.ts';
import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import {
  AccessRevokedError,
  GitHubAccessInconclusiveError,
  GitHubAuthRequiredError,
  LabRejectedError,
  LabUnavailableError,
  NotFoundError,
  RepoNotApprovedError,
  ValidationError,
} from '../core/errors.ts';
import type { AccessRecheck, CatalogEntry, GitHubProvider, LabAdapter, ReviewService, RunPatch, StartReviewInput, Store } from '../core/ports.ts';
import type { CommitRelation, Mode, Project, Run, User } from '../core/types.ts';
import { compareReports } from './compare.ts';
import { observedCommitsSinceResolved, reconcileCompletedRun, reconcileFailedRun } from './reconcile.ts';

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
/** Recent run commits plus every commit an open finding was seen on, at most this many. */
const MAX_RELATION_COMMITS = 60;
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

  /**
   * The commits a new run needs relations for: the most recent distinct run commits, plus
   * every commit on which a currently open finding was observed since it was last resolved
   * (reconciliation needs the new commit to be ahead of all of them).
   */
  function relationCommits(user: User, project: Project): string[] {
    const shas: string[] = [];
    for (const run of store.listRuns(user.id, project.id, { limit: RUNS_SCANNED_FOR_RELATIONS })) {
      if (!shas.includes(run.commitSha)) shas.push(run.commitSha);
      if (shas.length >= MAX_RELATED_COMMITS) break;
    }
    for (const finding of store.listFindingsForProject(project.id)) {
      if (finding.status !== 'open') continue;
      for (const sha of observedCommitsSinceResolved(store, user.id, finding)) {
        if (shas.length >= MAX_RELATION_COMMITS) return shas;
        if (!shas.includes(sha)) shas.push(sha);
      }
    }
    return shas;
  }

  async function commitRelations(user: User, project: Project, repo: Parameters<GitHubProvider['compareCommits']>[1], sha: string) {
    const shas = relationCommits(user, project);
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

  /** Concurrent requests with the same key in this process share one submission. */
  const inFlight = new Map<string, Promise<Run>>();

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
    // The key is derived from the user and project, so a pending request with it is theirs.
    const pending = inFlight.get(idempotencyKey);
    if (pending) return pending;
    const started = submitReview(user, project, commitSha, checks, idempotencyKey);
    inFlight.set(idempotencyKey, started);
    try {
      return await started;
    } finally {
      if (inFlight.get(idempotencyKey) === started) inFlight.delete(idempotencyKey);
    }
  }

  async function submitReview(user: User, project: Project, commitSha: string, checks: CheckRef[], idempotencyKey: string): Promise<Run> {
    // An inconclusive answer throws (github_unavailable) and records nothing; only a complete "no" revokes.
    const repo = await github.checkRepoAccess(user.id, project.repoId);
    if (!repo) {
      store.setProjectAccess(project.id, 'revoked', now());
      throw new AccessRevokedError();
    }
    store.setProjectAccess(project.id, 'ok', now());
    // The repository is resolved by id: keep a renamed repository's name and a new default branch.
    store.updateProjectRepo(project.id, { repoFullName: repo.fullName, defaultBranch: repo.defaultBranch, installationId: repo.installationId });
    project = store.getProject(user.id, project.id) ?? project;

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
      let raced: Run | null = null;
      try {
        raced = store.getRunByIdempotencyKey(idempotencyKey);
      } catch {
        raced = null;
      }
      if (raced && raced.userId === user.id && raced.projectId === project.id) {
        // Another process won the race; keep its snapshot, drop ours if it is a different one.
        if (raced.snapshotId !== snapshotId) await discardSnapshot(snapshotId);
        return raced;
      }
      // No run records this submission, so nothing will ever discard the snapshot later.
      await discardSnapshot(snapshotId);
      throw err;
    }
    // A terminal state is left for syncRun, which stores results and reconciles findings.
    const state = accepted.state === 'running' ? 'running' : 'queued';
    return store.updateRun(run.id, { labJobId: accepted.job_id, state });
  }

  /** Writes a patch only while the stored run is still active and not reconciled. */
  function patchActive(runId: string, patch: RunPatch): Run | null {
    return store.transaction(() => {
      const current = store.getRunUnscoped(runId);
      if (!current || current.state === 'complete' || current.state === 'failed' || current.reconciled) return null;
      return store.updateRun(runId, patch);
    });
  }

  function markUnreachable(run: Run): Run | null {
    return store.transaction(() => {
      const current = store.getRunUnscoped(run.id);
      if (!current || current.state === 'complete' || current.state === 'failed' || current.reconciled) return null;
      if (current.labUnreachableSince) return current;
      return store.updateRun(run.id, { labUnreachableSince: now() });
    });
  }

  /** Why a lab status cannot be about this run, or null when it matches. */
  function statusMismatch(run: Run, status: JobStatusV1): string | null {
    if (status.source.commit_sha !== run.commitSha) return 'it describes a different commit';
    if (status.idempotency_key !== run.idempotencyKey) return 'it describes a different request';
    if (status.mode !== run.mode) return 'it describes a different mode';
    const want = run.checksRequested.map(checkRefKey).join(',');
    if (status.checks_requested.map(checkRefKey).join(',') !== want) return 'it lists a different set of checks';
    if (run.labJobId && status.job_id !== run.labJobId) return 'it describes a different job';
    if (status.source.snapshot_id !== run.snapshotId) return 'it describes a different snapshot';
    if (status.state === 'complete' && (status.results ?? []).map((r) => checkRefKey(r.check)).join(',') !== want) {
      return 'its results do not match the requested checks';
    }
    // Only an assertion can pass or fail: a result must be of the kind the catalog gives its check.
    for (const result of status.results ?? []) {
      const entry = CHECK_CATALOG.find((candidate) => checkRefKey(candidate.ref) === checkRefKey(result.check));
      if (!entry || entry.kind !== result.kind) return 'a result is not of the kind its check has in the catalog';
    }
    return null;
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
        if (err instanceof LabRejectedError) {
          logger.warn(`reviews: the lab gave an unusable answer for run ${run.id}: ${errorLabel(err)} (${err.labCode})`);
        } else if (!(err instanceof LabUnavailableError)) {
          throw err;
        }
        return markUnreachable(run) ?? store.getRunUnscoped(run.id) ?? run;
      }
    }

    let finished: Run | null;
    const mismatch = status === null ? null : statusMismatch(run, status);
    if (status === null) {
      finished = failRun(run, { code: 'lab_lost_job', message: 'The lab no longer knows this job, so the run did not finish.' }, now());
    } else if (mismatch !== null) {
      finished = failRun(run, { code: 'lab_mismatch', message: `The lab's answer does not match this run (${mismatch}), so its results were not used.` }, now());
    } else if (status.state === 'queued' || status.state === 'running') {
      const updated = patchActive(run.id, {
        state: status.state,
        attempt: status.attempt,
        progress: status.progress,
        startedAt: status.started_at ?? null,
        labRunner: status.lab.runner,
        labWorkerId: status.lab.worker_id,
        labUnreachableSince: null,
      });
      return updated ?? store.getRunUnscoped(run.id) ?? run;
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

    async refreshAccess(user: User, projectId: string): Promise<AccessRecheck | null> {
      const project = store.getProject(user.id, projectId);
      if (!project || project.mode !== mode) return null;
      let recheck: AccessRecheck['recheck'];
      let recheckDetail: string | undefined;
      try {
        const repo = await github.checkRepoAccess(user.id, project.repoId);
        store.setProjectAccess(project.id, repo ? 'ok' : 'revoked', now());
        if (repo) {
          store.updateProjectRepo(project.id, { repoFullName: repo.fullName, defaultBranch: repo.defaultBranch, installationId: repo.installationId });
        }
        recheck = repo ? 'confirmed' : 'revoked';
      } catch (err) {
        if (err instanceof GitHubAuthRequiredError) throw err;
        if (err instanceof RepoNotApprovedError) {
          store.setProjectAccess(project.id, 'revoked', now());
          recheck = 'not_approved';
        } else if (err instanceof GitHubAccessInconclusiveError) {
          // GitHub answered, but not about this repository: nothing is recorded, as for an outage.
          recheck = 'inconclusive';
          recheckDetail = err.message;
        } else {
          // Could not check: the last known state and the time it was checked stay as they were.
          logger.warn(`reviews: access check failed: ${errorLabel(err)}`);
          recheck = 'unavailable';
        }
      }
      const current = store.getProject(user.id, projectId);
      if (!current) return null;
      return recheckDetail === undefined ? { ...current, recheck } : { ...current, recheck, recheckDetail };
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
