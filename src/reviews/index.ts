import { createHash } from 'node:crypto';
import { DEFAULT_MAX_ACTIVE_REVIEWS } from '../config.ts';
import { CANCELLED_MESSAGE, CONTRACT_VERSION, checkRefKey } from '../lab/contract.ts';
import type { AddedRequestField, CheckRef, JobAcceptedV1, JobRequestV1, JobStatusV1, LabErrorCode } from '../lab/contract.ts';
import { CHECK_CATALOG, CHECK_MODEL_SOURCE_REVIEW, catalogTitle, findCatalogEntry } from '../checks/catalog.ts';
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
  ReviewLimitError,
  ValidationError,
} from '../core/errors.ts';
import type { AccessRecheck, CatalogEntry, GitHubProvider, LabAdapter, NewRun, RepoRef, ReviewPreview, ReviewService, RunPatch, StartedReview, StartReviewInput, Store } from '../core/ports.ts';
import type { CommitRelation, Finding, Mode, ModelUsage, Project, Run, User } from '../core/types.ts';
import { isCancelling } from './cancelled.ts';
import { compareReports } from './compare.ts';
import { asksAbout, canBeAskedAbout, earlierFindings } from './earlier.ts';
import { LOST_JOB_WAIT_HOURS } from './lab-wait.ts';
import { FINDING_RULE } from './ledger.ts';
import { PREVIEW_FILES, PREVIEW_NAMES, forecastChecks, forecastCommit } from './preview.ts';
import type { CommitForecasts } from './preview.ts';
import { createRelationResolver } from './relations.ts';
import { observedCommitsSinceResolved, reconcileCompletedRun, reconcileFailedRun, settleProject } from './reconcile.ts';
import { withKnownSecrets } from './secret-identity.ts';
import { shortSha } from './text.ts';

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
  /** How many reviews one user may have waiting or running. Default DEFAULT_MAX_ACTIVE_REVIEWS. */
  maxActivePerUser?: number;
  clock?: Clock;
  logger?: ReviewLogger;
}

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const REQUEST_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,100}$/;
const MAX_RELATED_COMMITS = 20;
/** Recent run commits plus every commit an open finding was seen on, at most this many. */
const MAX_RELATION_COMMITS = 60;
const RUNS_SCANNED_FOR_RELATIONS = 200;
/**
 * How long an attempt to submit a job can still get its answer: longer than the longest request
 * time limit the configuration allows. One that is older says nothing any more.
 */
const SUBMISSION_OPEN_MS = 3 * 60_000;
const LOST_JOB_WAIT_MS = LOST_JOB_WAIT_HOURS * 3_600_000;
/** After the wait, how long the lab must have kept saying so without a break before the run ends. */
const LOST_JOB_CONFIRM_MS = 10 * 60_000;
/** The longest a page waits to be told which checks can run. */
const PREVIEW_WAIT_MS = 5_000;
/** Commits whose forecast is kept. A commit never changes, so neither does what it means for a check. */
const MAX_KEPT_FORECASTS = 200;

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

function checksKey(checks: CheckRef[]): string {
  return checks.map(checkRefKey).join(',');
}

/** A request token stands for one selection: the same token with another commit or checks is refused. */
export class RequestTokenConflictError extends ValidationError {
  constructor() {
    super('This form was already used to start a review of a different commit or set of checks. Start the new review from a fresh form.');
  }
}

/**
 * What a failed job submission says about the job:
 *  - `refused`: the lab will not run this request as it stands; sending it again cannot change that.
 *  - `lab_unusable`: the lab turned the call away before looking at the job (every request would
 *    get the same answer). It did not take the job on this call, but says nothing about an
 *    earlier call with the same key.
 *  - `unknown`: no answer, an unreadable one, or an error inside the lab; the job may have been taken.
 */
type SubmitErrorKind = 'refused' | 'lab_unusable' | 'unknown';

/** Each lab error code, classified on purpose: a new code in the contract must be added here. */
const SUBMIT_ERROR_KINDS: Record<LabErrorCode, SubmitErrorKind> = {
  // About the request's content: the lab will refuse this exact request every time.
  invalid_request: 'refused',
  check_not_allowed: 'refused',
  mode_not_supported: 'refused',
  // The key was used for a different body: this request can never be taken under its key.
  idempotency_conflict: 'refused',
  // The website sends its one contract version with every request: a mismatch is a
  // deployment where one side was upgraded first, and the lab checks it before the key.
  unsupported_contract_version: 'lab_unusable',
  // A wrong or changed shared secret, or a lab answering without the jobs route: the call
  // never reached the job store.
  unauthorized: 'lab_unusable',
  not_found: 'lab_unusable',
  // An error inside the lab (adapters normally report it as unavailable): it may have saved the job.
  internal: 'unknown',
};

function submitErrorKind(err: unknown): SubmitErrorKind | null {
  if (err instanceof LabUnavailableError) return 'unknown';
  if (!(err instanceof LabRejectedError)) return null;
  // `invalid_response` and any code this website does not know: the answer cannot be trusted.
  return Object.hasOwn(SUBMIT_ERROR_KINDS, err.labCode) ? SUBMIT_ERROR_KINDS[err.labCode as LabErrorCode] : 'unknown';
}

function isTerminal(run: Run): boolean {
  return run.state === 'complete' || run.state === 'failed' || run.reconciled;
}

/**
 * Whether an active status is newer than what the run shows now. `asked` is the run as it was
 * when the lab was asked. A higher attempt, running after queued, and more checks done are ahead
 * by themselves (a requeue after a worker restart comes with a higher attempt). Within the same
 * count only the phase differs, and a phase does not say which one it follows. Then the status
 * is newer if the run still shows what it did when the lab was asked. If it does not, another
 * website process has applied an answer meanwhile, which may be the later one: this one is
 * dropped, and the next sync brings the present phase.
 */
function isAhead(status: JobStatusV1, current: Run, asked: Run): boolean {
  if (status.attempt !== current.attempt) return status.attempt > current.attempt;
  if (status.state !== current.state) return status.state === 'running';
  if (current.progress === null) return true;
  if (status.progress.checks_done !== current.progress.checks_done) return status.progress.checks_done > current.progress.checks_done;
  return asked.attempt === current.attempt && asked.state === current.state && JSON.stringify(asked.progress) === JSON.stringify(current.progress);
}

/**
 * What to store as the run's model usage. The numbers are the latest attempt's alone, so nothing
 * is counted twice. When the lab reports none for an attempt the run already has numbers of (the
 * worker stopped, and its counts with it), those stay, but nothing is waiting for a model any more.
 */
function modelUsageFrom(current: Run, status: JobStatusV1): ModelUsage[] | null {
  if (!status.model_usage) return status.attempt === current.attempt ? withoutOpenCalls(current) : null;
  return status.model_usage.map((usage) => ({
    model: usage.model,
    contextTokens: usage.context_tokens,
    calls: usage.calls,
    callsWithoutUsage: usage.calls_without_usage,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    totalTokens: usage.total_tokens,
    cachedInputTokens: usage.cached_input_tokens,
    reasoningTokens: usage.reasoning_tokens,
    largestPromptTokens: usage.largest_prompt_tokens,
    inFlight: usage.in_flight && { promptTokensEstimate: usage.in_flight.prompt_tokens_estimate, startedAt: usage.in_flight.started_at },
  }));
}

function withoutOpenCalls(run: Run): ModelUsage[] | null {
  return run.modelUsage?.map((usage) => ({ ...usage, inFlight: null })) ?? null;
}

const CANCELLED_FAILURE = { code: 'cancelled', message: CANCELLED_MESSAGE };

function refusedMessage(code: string): string {
  return `The lab refused this review (${code}), so it did not run.`;
}

export function idempotencyKeyFor(userId: string, projectId: string, requestToken: string): string {
  const digest = createHash('sha256').update(`${userId}\n${projectId}\n${requestToken}`).digest('hex');
  return `rv_${digest}`.slice(0, 60);
}

export function createReviewService(deps: ReviewServiceDeps): ReviewService {
  const { store, github, lab, mode } = deps;
  const maxActive = deps.maxActivePerUser ?? DEFAULT_MAX_ACTIVE_REVIEWS;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? silentLogger;
  const now = (): string => clock.now().toISOString();
  const relations = createRelationResolver({ store, github, logger, now: () => clock.now().getTime() });
  const warn = (message: string): void => logger.warn(`reviews: ${message}`);
  /** Brings the findings of one project in line with what is stored, all of them or, if that fails, none. */
  const settle = (project: Pick<Project, 'id' | 'userId' | 'mode'>): { waiting: boolean } =>
    store.transaction(() => settleProject(store, project, warn, { awaitArchive: project.mode === mode ? github.filesInArchive !== undefined : project.mode === 'live' }), { immediate: true });
  /** Whether every project was given a turn to ask what its findings wait for, since this process started. */
  let everyProjectWaits = false;

  /*
   * Snapshots go by their digest, and runs of the same commit can share one (those recorded by an
   * earlier version of the website do, and demo snapshots are always shared). A snapshot is
   * protected by every active run row that names it, and from the start of a preparation
   * until its run row exists (the digest is unknown until the archive is written). While a
   * preparation is in progress discards wait; a preparation waits for discards already
   * deleting a file, so a delete never removes an archive a new submission has just written.
   */
  let preparing = 0;
  const discarding = new Set<Promise<void>>();
  const deferredDiscards = new Set<string>();

  async function beginPreparation(): Promise<void> {
    while (discarding.size > 0) await Promise.allSettled([...discarding]);
    preparing += 1;
  }

  function endPreparation(): void {
    preparing -= 1;
    if (preparing > 0 || deferredDiscards.size === 0) return;
    const ids = [...deferredDiscards];
    deferredDiscards.clear();
    for (const id of ids) void discardSnapshot(id);
  }

  /** A snapshot can be shared by runs of the same commit: keep it while one of them is still active. */
  function discardSnapshot(snapshotId: string): Promise<void> {
    if (preparing > 0) {
      deferredDiscards.add(snapshotId);
      return Promise.resolve();
    }
    try {
      if (store.listActiveRuns().some((r) => r.snapshotId === snapshotId)) return Promise.resolve();
    } catch (err) {
      logger.warn(`reviews: could not discard a snapshot: ${errorLabel(err)}`);
      return Promise.resolve();
    }
    let call: Promise<void>;
    try {
      call = github.discardSnapshot(snapshotId);
    } catch (err) {
      call = Promise.reject(err);
    }
    const task: Promise<void> = call
      .catch((err: unknown) => logger.warn(`reviews: could not discard a snapshot: ${errorLabel(err)}`))
      .finally(() => discarding.delete(task));
    discarding.add(task);
    return task;
  }

  /** The worker may have been given an account of its own after the snapshot was written. */
  async function shareSnapshot(snapshotId: string): Promise<void> {
    try {
      await github.shareSnapshot?.(snapshotId);
    } catch (err) {
      logger.warn(`reviews: a snapshot could not be opened to the lab worker's group, so a worker under another account cannot read it: ${errorLabel(err)}`);
    }
  }

  /**
   * The commits a new run needs relations for: the most recent distinct run commits, plus
   * the commits on which a currently open finding was observed since it was last resolved,
   * newest first (reconciliation needs the new commit to be ahead of all of them, and a
   * relation to the newest proves the older ones through the stored chain between them).
   */
  function relationCommits(user: User, project: Project): string[] {
    const shas: string[] = [];
    for (const run of store.listRuns(user.id, project.id, { limit: RUNS_SCANNED_FOR_RELATIONS })) {
      if (!shas.includes(run.commitSha)) shas.push(run.commitSha);
      if (shas.length >= MAX_RELATED_COMMITS) break;
    }
    for (const finding of store.listFindingsForProject(project.id)) {
      if (finding.status !== 'open' && finding.status !== 'verification_required') continue;
      for (const sha of observedCommitsSinceResolved(store, user.id, finding).reverse()) {
        if (shas.length >= MAX_RELATION_COMMITS) return shas;
        if (!shas.includes(sha)) shas.push(sha);
      }
    }
    return shas;
  }

  /** Stored relations first; GitHub only for pairs not confirmed yet (see relations.ts). */
  async function commitRelations(user: User, project: Project, repo: Parameters<GitHubProvider['compareCommits']>[1], sha: string) {
    return relations.relationsFor(user.id, project.id, repo, sha, relationCommits(user, project));
  }

  /** By repository and commit, the one used last at the end. */
  const commitForecasts = new Map<string, CommitForecasts>();

  async function forecastOfCommit(user: User, repo: RepoRef, commitSha: string): Promise<CommitForecasts | null> {
    if (!github.commitContents || !SHA_PATTERN.test(commitSha)) return null;
    const key = `${repo.id} ${commitSha}`;
    let forecasts = commitForecasts.get(key);
    if (!forecasts) forecasts = await forecastCommit(CHECK_CATALOG, await github.commitContents(user.id, repo, commitSha, PREVIEW_FILES, PREVIEW_NAMES));
    commitForecasts.delete(key);
    commitForecasts.set(key, forecasts);
    for (const oldest of commitForecasts.keys()) {
      if (commitForecasts.size <= MAX_KEPT_FORECASTS) break;
      commitForecasts.delete(oldest);
    }
    return forecasts;
  }

  /** What `asked` answers, or null when it fails or takes longer than a page waits. */
  async function forPage<T>(what: string, asked: Promise<T | null>): Promise<T | null> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), PREVIEW_WAIT_MS)));
    const answer = asked.catch((err: unknown) => {
      logger.warn(`reviews: could not tell ${what}: ${errorLabel(err)}`);
      return null;
    });
    try {
      return await Promise.race([answer, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function previewReview(user: User, repo: RepoRef, commitSha: string): Promise<ReviewPreview> {
    const [commit, models] = await Promise.all([
      forPage('which checks can run on a commit', forecastOfCommit(user, repo, commitSha)),
      forPage('whether the models of the lab are there', (async () => (await lab.models?.()) ?? null)()),
    ]);
    return { commitSha, checks: forecastChecks(CHECK_CATALOG, commit, models) };
  }

  /** Concurrent requests with the same key in this process share one submission, if they ask for the same thing. */
  const inFlight = new Map<string, { commitSha: string; checks: string; started: Promise<StartedReview> }>();
  /** Requests being prepared that have no run row yet, by key, with their user: they count towards the limit too. */
  const unrecorded = new Map<string, string>();

  function checkLimit(userId: string, alsoStarting: number): void {
    if (store.listUserActiveRuns(userId, mode).length + alsoStarting >= maxActive) throw new ReviewLimitError(maxActive);
  }

  /** Replays a stored run for a repeated token, or refuses when the token was used for another selection. */
  function replay(run: Run, commitSha: string, checks: CheckRef[]): StartedReview {
    if (run.commitSha !== commitSha || checksKey(run.checksRequested) !== checksKey(checks)) throw new RequestTokenConflictError();
    return { run, created: false };
  }

  async function startReview(user: User, projectId: string, input: StartReviewInput, about: Finding | null = null): Promise<StartedReview> {
    const project = store.getProject(user.id, projectId);
    if (!project || project.mode !== mode) throw new NotFoundError('Project not found');

    const { commitSha, requestToken } = (input ?? {}) as Partial<StartReviewInput>;
    if (typeof commitSha !== 'string' || !SHA_PATTERN.test(commitSha)) throw new ValidationError('The commit must be a full 40-character commit id');
    if (typeof requestToken !== 'string' || !REQUEST_TOKEN_PATTERN.test(requestToken)) throw new ValidationError('The request token is missing or invalid');
    const checks = validateChecks(input?.checks);

    const idempotencyKey = idempotencyKeyFor(user.id, project.id, requestToken);
    // The key is derived from the user and project, so a pending request with it is theirs.
    // This comes before the stored run, so that a repeated request gets the outcome of the first.
    const pending = inFlight.get(idempotencyKey);
    if (pending) {
      if (pending.commitSha !== commitSha || pending.checks !== checksKey(checks)) throw new RequestTokenConflictError();
      return { run: (await pending.started).run, created: false };
    }
    // A recorded run is never removed, so it can be named whatever becomes of it. If the lab has
    // not confirmed it (for example after a restart), syncing submits it again.
    const existing = store.getRunByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (existing.userId === user.id && existing.projectId === project.id) return replay(existing, commitSha, checks);
      throw new ValidationError('The request token was already used');
    }
    // Nothing is awaited between this and the reservation, so requests sent at once cannot pass it together.
    checkLimit(user.id, [...unrecorded.values()].filter((id) => id === user.id).length);
    unrecorded.set(idempotencyKey, user.id);
    const started = submitReview(user, project, commitSha, checks, idempotencyKey, about);
    inFlight.set(idempotencyKey, { commitSha, checks: checksKey(checks), started });
    try {
      return await started;
    } finally {
      unrecorded.delete(idempotencyKey);
      if (inFlight.get(idempotencyKey)?.started === started) inFlight.delete(idempotencyKey);
    }
  }

  /** The repository as GitHub has it now, after a fresh access check whose outcome is recorded on the project. */
  async function confirmedRepo(user: User, project: Project): Promise<RepoRef> {
    // An inconclusive answer throws (github_unavailable) and records nothing; only a complete "no" revokes.
    const repo = await github.checkRepoAccess(user.id, project.repoId);
    if (!repo) {
      store.setProjectAccess(project.id, 'revoked', now());
      throw new AccessRevokedError();
    }
    store.setProjectAccess(project.id, 'ok', now());
    // The repository is resolved by id: keep a renamed repository's name and a new default branch.
    store.updateProjectRepo(project.id, { repoFullName: repo.fullName, defaultBranch: repo.defaultBranch, installationId: repo.installationId });
    return repo;
  }

  async function checkFix(user: User, findingId: string, requestToken: string): Promise<StartedReview> {
    const finding = store.getFinding(user.id, findingId)?.finding;
    const project = finding && store.getProject(user.id, finding.projectId);
    if (!project || project.mode !== mode) throw new NotFoundError('Finding not found');
    if (typeof requestToken !== 'string' || !REQUEST_TOKEN_PATTERN.test(requestToken)) throw new ValidationError('The request token is missing or invalid');
    const check = CHECK_CATALOG.find((entry) => entry.ref.id === finding.checkId)?.ref;
    if (!check) throw new ValidationError('The check that found this can no longer be run.');
    // A review of the model says something only about the findings that its request names (see earlier.ts).
    const byModel = checkRefKey(check) === checkRefKey(CHECK_MODEL_SOURCE_REVIEW);

    // The same form sent again names its run, also when a newer commit or that run's own result came in between.
    const earlier = store.getRunByIdempotencyKey(idempotencyKeyFor(user.id, project.id, requestToken));
    if (earlier) return replay(earlier, earlier.commitSha, [check]);

    if (finding.status !== 'open' && finding.status !== 'verification_required') throw new ValidationError('This finding is already resolved, so there is no fix to check.');
    const repo = await confirmedRepo(user, project);
    const [newest] = await github.listCommits(user.id, repo, { limit: 1 });
    if (!newest) throw new ValidationError(`No commits were found on ${repo.defaultBranch}.`);
    // A result on a commit that has the problem on record never settles it (see ledger.ts).
    if (observedCommitsSinceResolved(store, user.id, finding).includes(newest.sha)) {
      throw new ValidationError(`There is no fix to check yet: this was seen on ${shortSha(newest.sha)}, which is still the newest commit on ${repo.defaultBranch}. Push the fix to ${repo.defaultBranch}, then try again.`);
    }
    const active = store
      .listRuns(user.id, project.id, { limit: RUNS_SCANNED_FOR_RELATIONS })
      .find((run) => !isTerminal(run) && !isCancelling(run) && run.commitSha === newest.sha && run.checksRequested.some((ref) => checkRefKey(ref) === checkRefKey(check)) && (!byModel || asksAbout(store, run.id, finding)));
    if (active) return { run: active, created: false };
    if (byModel && !canBeAskedAbout(store, finding)) {
      throw new ValidationError('A new review cannot say whether this problem is gone: which line was flagged is not on record. If it is fixed, mark it as "It no longer applies" below.');
    }
    return startReview(user, project.id, { commitSha: newest.sha, checks: [check], requestToken }, byModel ? finding : null);
  }

  /** `about`: the finding that the review has to answer for, one of the model source review. */
  async function submitReview(user: User, project: Project, commitSha: string, checks: CheckRef[], idempotencyKey: string, about: Finding | null): Promise<StartedReview> {
    const repo = await confirmedRepo(user, project);
    project = store.getProject(user.id, project.id) ?? project;

    const commit = await github.getCommit(user.id, repo, commitSha);
    if (!commit) throw new ValidationError('Unknown commit');

    const relations = await commitRelations(user, project, repo, commitSha);

    // An offline lab is refused before anything is downloaded or recorded.
    const health = await lab.health();
    if (!health.online) throw new LabUnavailableError(health.detail || 'The lab cannot be reached.');
    if (!health.health.ok) throw new LabUnavailableError(health.health.detail ?? 'The lab answered but reports that it is not ready.');
    // The lab may be on another release than this website: do not send it a job it would refuse.
    const offered = new Set(health.health.checks.map(checkRefKey));
    const missing = checks.filter((ref) => !offered.has(checkRefKey(ref)));
    if (missing.length > 0) {
      const names = missing.map((ref) => `"${catalogTitle(ref.id)}" (version ${ref.version})`).join(', ');
      throw new ValidationError(`The connected lab does not offer ${names}. The review was not started and nothing was recorded. Choose only checks the lab offers, or ask the operator to update the lab.`);
    }
    // A worker that does not name this field refuses a request with it. Without it the review runs,
    // and leaves the findings of earlier reviews as they are: nothing in its result speaks for them.
    const canFollowUp = health.health.request_fields?.includes('earlier_findings' satisfies AddedRequestField) ?? false;
    if (about && !canFollowUp) throw new ValidationError('The connected lab is from an older version and cannot say whether this problem is gone. The review was not started. Ask the operator to update the lab.');

    // The run row, with the exact request, exists before the lab hears of the job: whatever
    // happens to the answer, the row keeps the snapshot and lets syncing submit it again.
    await beginPreparation();
    let snapshotId: string | null = null;
    let request: JobRequestV1 | null = null;
    let run: Run | null = null;
    let submission = '';
    let recordError: unknown = null;
    try {
      ({ snapshotId } = await github.prepareSnapshot(user.id, repo, commitSha));
      const earlier = canFollowUp ? earlierFindings(store, project.id, checks, idempotencyKey, about) : [];
      request = {
        contract_version: CONTRACT_VERSION,
        idempotency_key: idempotencyKey,
        mode,
        subject: { user_ref: user.id, project_ref: project.id },
        source: { repository: project.repoFullName, commit_sha: commitSha, snapshot_id: snapshotId },
        checks,
        ...(earlier.length > 0 ? { earlier_findings: earlier } : {}),
        submitted_at: now(),
      };
      const newRun: NewRun = {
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
        labRequest: request,
      };
      ({ run, submission } = store.transaction(
        () => {
          // Again, for what another website process recorded meanwhile.
          checkLimit(user.id, 0);
          const created = store.createRun(newRun);
          return { run: created, submission: store.beginSubmission(created.id) };
        },
        { immediate: true },
      ));
      unrecorded.delete(idempotencyKey);
    } catch (err) {
      recordError = err;
    } finally {
      endPreparation();
    }

    if (run === null || request === null || snapshotId === null) {
      if (snapshotId === null) throw recordError;
      let raced: Run | null = null;
      try {
        raced = store.getRunByIdempotencyKey(idempotencyKey);
      } catch {
        raced = null;
      }
      if (raced && raced.userId === user.id && raced.projectId === project.id) {
        // Another process won the race; keep its snapshot, drop ours if it is a different one.
        if (raced.snapshotId !== snapshotId) await discardSnapshot(snapshotId);
        return replay(raced, commitSha, checks);
      }
      // No run records this submission, so nothing will ever discard the snapshot later.
      await discardSnapshot(snapshotId);
      throw recordError;
    }

    let accepted: JobAcceptedV1;
    try {
      accepted = await lab.submit(request);
    } catch (err) {
      const kind = submitErrorKind(err);
      if (kind === 'refused' || kind === 'lab_unusable') {
        // The key is new, so when the lab turned this attempt away no job runs under it: the review
        // is over, and the user is told at once. Unless another website process has submitted the
        // run too (syncing does that): what it linked, or is waiting to hear about, is left alone.
        const ended = endRefused(run, submission, { code: 'lab_refused', message: refusedMessage((err as LabRejectedError).labCode) });
        if (ended) await discardSnapshot(ended.snapshotId);
        // It is over as well when the other process was refused last, and recorded that.
        const kept = store.getRunUnscoped(run.id);
        if (kept === null || (kept.state === 'failed' && kept.labJobId === null)) throw err;
      }
      // The job may have been accepted, by this attempt or by another process's. Unless the run is
      // linked already, syncing submits the same request again with the same key and attaches the
      // job the lab names.
      logger.warn(`reviews: the lab did not take run ${run.id} on this call, or its answer was lost; the run is kept: ${errorLabel(err)}`);
      return { run: endUnanswered(run, submission), created: true };
    }
    return { run: attachJob(run.id, accepted) ?? store.getRunUnscoped(run.id) ?? run, created: true };
  }

  /**
   * Records that a run which is not known to be submitted is about to be sent again. Returns the
   * row as it is then, for endRefused.
   */
  function beginResubmission(run: Run): { run: Run; submission: string } {
    return store.transaction(() => {
      // Nothing is on record of the first attempt: a website of an earlier version made the run,
      // may be waiting for the answer right now, and only looks at the run's own row. So the
      // attempt is recorded for it, and the row says that somebody else is asking the lab too.
      if (run.labUnreachableSince === null && canBeAnswered(run.createdAt) && store.listSubmissions(run.id).length === 0) {
        store.beginSubmission(run.id, run.createdAt);
        run = markUnreachable(run) ?? run;
      }
      return { run, submission: store.beginSubmission(run.id) };
    });
  }

  const canBeAnswered = (sentAt: string): boolean => clock.now().getTime() - Date.parse(sentAt) < SUBMISSION_OPEN_MS;

  /**
   * The lab refused one attempt to submit a run. `run` is the row as it was when that attempt was
   * sent. The refusal ends the run only if it speaks for every attempt: not while another one can
   * still be answered, not when the answer to another one was lost meanwhile (the lab may have
   * taken the job with it), and not when another process has linked the job or marked the run as
   * waiting for the lab. The next sync asks again and settles it.
   */
  function endRefused(run: Run, submission: string, failure: { code: string; message: string }): Run | null {
    return store.transaction(() => {
      const attempts = store.listSubmissions(run.id);
      store.endSubmission(submission);
      if (attempts.some((a) => (a.id === submission ? a.inconclusive : canBeAnswered(a.sentAt)))) return null;
      if (store.getRunUnscoped(run.id)?.labUnreachableSince !== run.labUnreachableSince) return null;
      return failRun(run, failure, now());
    });
  }

  /** The answer to an attempt was lost, or a lab that cannot be used turned it away: the run goes on waiting. Returns the row. */
  function endUnanswered(run: Run, submission: string): Run {
    return store.transaction(() => {
      store.endSubmission(submission, { answerLost: true });
      return markUnreachable(run) ?? store.getRunUnscoped(run.id) ?? run;
    });
  }

  /**
   * Links an accepted job to its run. A terminal state is left for syncRun, which stores results and reconciles findings.
   * `taken`: the request that this answer is to, when it differs from the one on record.
   */
  function attachJob(runId: string, accepted: JobAcceptedV1, taken: JobRequestV1 | null = null): Run | null {
    return store.transaction(() => {
      const current = store.getRunUnscoped(runId);
      if (!current || isTerminal(current)) return null;
      if (current.labJobId !== null) return current;
      // The lab has the job, so however the other attempts end, they decide nothing.
      store.endSubmissions(runId);
      // On record is what the job was asked: its result is read by it, and later reviews go by it. Only a
      // job that was made for this very request says that it was asked something else. A worker that
      // had the job already compares only what it can read of it, so its answer says nothing of the rest.
      if (taken !== null && !accepted.duplicate) store.setRunLabRequest(runId, taken);
      const state = accepted.state === 'running' ? 'running' : current.state;
      return store.updateRun(runId, { labJobId: accepted.job_id, state, labUnreachableSince: null });
    });
  }

  /**
   * The request recorded with the run; runs recorded before requests were kept get theirs
   * rebuilt from the row (`rebuilt`). That matches the original only with the name the repository
   * had then: `otherNames` are the ones it may have had instead of its present one.
   */
  function labRequestFor(run: Run): { request: JobRequestV1; rebuilt: boolean; otherNames: string[] } | null {
    const stored = store.getRunLabRequest(run.id);
    if (stored) return { request: stored, rebuilt: false, otherNames: [] };
    const project = store.getProject(run.userId, run.projectId);
    if (!project) return null;
    const request: JobRequestV1 = {
      contract_version: CONTRACT_VERSION,
      idempotency_key: run.idempotencyKey,
      mode: run.mode,
      subject: { user_ref: run.userId, project_ref: run.projectId },
      source: { repository: project.repoFullName, commit_sha: run.commitSha, snapshot_id: run.snapshotId },
      checks: run.checksRequested,
      submitted_at: run.createdAt,
    };
    return { request, rebuilt: true, otherNames: store.listRepoNames(project.id).filter((name) => name !== project.repoFullName) };
  }

  /**
   * Submits a request that may have been submitted before. A conflict means that the lab has a job
   * under the key, for a request that differs. For a rebuilt one that is the repository's name, so
   * the other names are tried until the lab recognises its job. That cannot start a second one:
   * under this key the lab takes nothing else.
   *
   * The worker may have gone back to an earlier release since. One that cannot read the findings of
   * earlier reviews refuses the request with them, and has the job, if it does, without them: so
   * that is tried too. When that starts a job, the review says nothing about those findings. When the
   * job was there, it was made for one of the two requests, and only its result shows for which.
   */
  async function submitAgain(request: JobRequestV1, otherNames: string[]): Promise<{ accepted: JobAcceptedV1; taken: JobRequestV1 }> {
    const { earlier_findings, ...plain } = request;
    let refusal: unknown;
    for (const form of earlier_findings ? [request, plain] : [request]) {
      for (const repository of [form.source.repository, ...otherNames]) {
        const taken = { ...form, source: { ...form.source, repository } };
        try {
          return { accepted: await lab.submit(taken), taken };
        } catch (err) {
          if (!(err instanceof LabRejectedError)) throw err;
          refusal = err;
          if (err.labCode === 'idempotency_conflict') continue;
          if (err.labCode === 'invalid_request') break;
          throw err;
        }
      }
    }
    throw refusal;
  }

  /**
   * A run whose submission was never confirmed: send the same request with the same key
   * again. The lab answers with the job it already has, or takes it now. Only a refusal of
   * the request fails the run, unless another process has linked it meanwhile; no answer, or a
   * lab that cannot be used right now (it may still hold and finish the job), leaves it waiting
   * for the next sync.
   */
  async function resubmit(stored: Run): Promise<Run> {
    const found = labRequestFor(stored);
    if (!found) {
      const failed = failRun(stored, { code: 'lab_not_submitted', message: 'The review could not be sent to the lab again, so it did not run.' }, now());
      if (failed) await discardSnapshot(failed.snapshotId);
      return failed ?? store.getRunUnscoped(stored.id) ?? stored;
    }
    const { request, rebuilt, otherNames } = found;
    await shareSnapshot(stored.snapshotId);
    const { run, submission } = beginResubmission(stored);
    let answer: { accepted: JobAcceptedV1; taken: JobRequestV1 };
    try {
      answer = await submitAgain(request, otherNames);
    } catch (err) {
      if (err instanceof LabRejectedError && submitErrorKind(err) === 'refused') {
        // The lab has the job, and names it only to the request it was first sent with: nothing on
        // record says what that was, and nothing later will.
        const failure =
          rebuilt && err.labCode === 'idempotency_conflict'
            ? {
                code: 'lab_request_not_kept',
                message:
                  'The lab has a job for this review, but its result cannot be fetched: the review was recorded before its request was kept, and the request could not be rebuilt as it was first sent (the repository may have been renamed). What the job found is not known here. Start a new review of this commit.',
              }
            : { code: 'lab_refused', message: refusedMessage(err.labCode) };
        const failed = endRefused(run, submission, failure);
        if (failed) await discardSnapshot(failed.snapshotId);
        return failed ?? store.getRunUnscoped(run.id) ?? run;
      }
      const waiting = endUnanswered(run, submission);
      if (!(err instanceof LabUnavailableError) && !(err instanceof LabRejectedError)) throw err;
      logger.warn(`reviews: run ${run.id} could not be submitted again yet: ${errorLabel(err)}`);
      return waiting;
    }
    const { accepted, taken } = answer;
    return attachJob(run.id, accepted, request.earlier_findings && !taken.earlier_findings ? taken : null) ?? store.getRunUnscoped(run.id) ?? run;
  }

  /** Writes a patch only while the stored run is still active and not reconciled, and only if `accept` allows it. */
  function patchActive(runId: string, patch: RunPatch, accept: (current: Run) => boolean = () => true): Run | null {
    return store.transaction(() => {
      const current = store.getRunUnscoped(runId);
      if (!current || current.state === 'complete' || current.state === 'failed' || current.reconciled) return null;
      if (!accept(current)) return null;
      return store.updateRun(runId, patch);
    });
  }

  /** `run` is the row as the failed call knew it: a job linked since then means that another process did reach the lab. */
  function markUnreachable(run: Run): Run | null {
    return store.transaction(() => {
      const current = store.getRunUnscoped(run.id);
      if (!current || current.state === 'complete' || current.state === 'failed' || current.reconciled) return null;
      if (current.labUnreachableSince || current.labJobId !== run.labJobId) return current;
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
    // Only an assertion can pass or fail: a result must be of the kind the catalog gives its check,
    // in the version this run asked for. That version may since have been replaced for new reviews.
    for (const result of status.results ?? []) {
      const entry = findCatalogEntry(result.check);
      if (!entry || entry.kind !== result.kind) return 'a result is not of the kind its check has in the catalog';
    }
    return null;
  }

  /**
   * `status` is the lab's own failed status, when it passed the match check: its attempt,
   * progress, start time and worker are saved with the failure. Failures the website
   * decides itself (lost job, mismatch, refusal) have none and keep what the run last showed.
   * The failure is about `run` as the lab was asked about it: when another process linked a job
   * since then, it says nothing about that job, and the run is left to polling.
   */
  function failRun(run: Run, failure: { code: string; message: string }, finishedAt: string, status?: JobStatusV1): Run | null {
    return store.transaction(() => {
      const current = store.getRunUnscoped(run.id);
      if (!current || current.state === 'complete' || current.state === 'failed' || current.reconciled) return null;
      if (current.labJobId !== run.labJobId) return null;
      // It never ran, or nobody can say how it ended: for a review the user has given up, that is the reason that counts.
      if (current.cancelRequestedAt && !status) failure = CANCELLED_FAILURE;
      store.endSubmissions(run.id);
      reconcileFailedRun(store, current, failure);
      const final: RunPatch = status
        ? {
            attempt: status.attempt,
            progress: status.progress,
            startedAt: status.started_at ?? current.startedAt,
            labRunner: status.lab.runner,
            labWorkerId: status.lab.worker_id,
            modelUsage: modelUsageFrom(current, status),
          }
        : { modelUsage: withoutOpenCalls(current) };
      return store.updateRun(run.id, { ...final, state: 'failed', failure, finishedAt, labUnreachableSince: null, labJobMissingSince: null, jobsAhead: null, reconciled: true });
    });
  }

  /** Per run: from when on every answer about its job that this process got was that the lab does not know it. */
  const unknownToLab = new Map<string, number>();

  /**
   * The lab answers, but does not know the job it took. That can pass: an older worker skips job
   * files it cannot read until it is updated again, and a jobs directory can be mounted late. So
   * the run keeps waiting, with its snapshot, and ends only when the time is up. The lab must
   * have said so for a while just before, too: after a long stop of the website or the lab, the
   * first answer does not count for the time in between. Returns the run if it is over.
   */
  function jobUnknown(run: Run): Run | null {
    const at = clock.now().getTime();
    const from = unknownToLab.get(run.id) ?? at;
    unknownToLab.set(run.id, from);
    return store.transaction(() => {
      const current = store.getRunUnscoped(run.id);
      if (!current || isTerminal(current)) return null;
      const since = current.labJobMissingSince ?? null;
      if (since !== null && at - Date.parse(since) >= LOST_JOB_WAIT_MS && at - from >= LOST_JOB_CONFIRM_MS) {
        return failRun(run, { code: 'lab_lost_job', message: `The lab has not known this job for ${LOST_JOB_WAIT_HOURS} hours, so the run ended without a result.` }, now());
      }
      store.updateRun(run.id, { labJobMissingSince: since ?? now(), labUnreachableSince: null });
      return null;
    });
  }

  function completeRun(run: Run, status: JobStatusV1): Run | null {
    return store.transaction(() => {
      const current = store.getRunUnscoped(run.id);
      if (!current || current.state === 'complete' || current.state === 'failed' || current.reconciled) return null;
      store.saveRunResults(run.id, withKnownSecrets(store, current.projectId, status.results ?? []));
      reconcileCompletedRun(store, current, warn);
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
        labJobMissingSince: null,
        jobsAhead: null,
        modelUsage: modelUsageFrom(current, status),
      });
    });
  }

  /**
   * At most one sync of a run is in progress in this process (the poller and pages can all
   * ask for it), so an older answer is never applied after a newer one. A request that comes
   * while a sync is in progress joins it instead of queueing another lab call behind it:
   * reloads during a hung lab call wait for that one call, not one call each.
   */
  const syncing = new Map<string, Promise<Run>>();

  function syncSerialized(run: Run): Promise<Run> {
    const current = syncing.get(run.id);
    if (current) return current;
    const started = Promise.resolve()
      .then(() => {
        // A caller may hold a run from an older list. The stored row says whether there is still
        // something to sync: a run the lab refused since then must not be submitted again.
        const stored = store.getRunUnscoped(run.id);
        return stored ? syncLoaded(stored) : run;
      })
      .finally(() => {
        if (syncing.get(run.id) === started) syncing.delete(run.id);
      });
    syncing.set(run.id, started);
    return started;
  }

  async function syncLoaded(run: Run): Promise<Run> {
    if (run.state === 'complete' || run.state === 'failed') return run;

    if (run.labJobId === null) {
      // This process is still submitting it; startReview attaches the job.
      if (inFlight.has(run.idempotencyKey)) return run;
      run = await resubmit(run);
      if (run.labJobId === null || isTerminal(run)) return run;
    }

    // From here on the lab confirmed the job: a null status means that it does not know it now.
    let status: JobStatusV1 | null;
    try {
      // Told again with every sync until the job is over: a worker that restarts meanwhile runs it again.
      status = run.cancelRequestedAt ? await lab.cancel(run.labJobId) : null;
      status ??= await lab.status(run.labJobId);
      if (status !== null) unknownToLab.delete(run.id);
    } catch (err) {
      unknownToLab.delete(run.id);
      if (err instanceof LabRejectedError) {
        logger.warn(`reviews: the lab gave an unusable answer for run ${run.id}: ${errorLabel(err)} (${err.labCode})`);
      } else if (!(err instanceof LabUnavailableError)) {
        throw err;
      }
      return markUnreachable(run) ?? store.getRunUnscoped(run.id) ?? run;
    }

    let finished: Run | null;
    const mismatch = status === null ? null : statusMismatch(run, status);
    if (status === null) {
      // Whether the job comes back does not matter once the user has given it up.
      finished = run.cancelRequestedAt ? failRun(run, CANCELLED_FAILURE, now()) : jobUnknown(run);
    } else if (mismatch !== null) {
      finished = failRun(run, { code: 'lab_mismatch', message: `The lab's answer does not match this run (${mismatch}), so its results were not used.` }, now());
    } else if (status.state === 'queued' || status.state === 'running') {
      const active = status;
      const updated = patchActive(
        run.id,
        {
          state: active.state,
          attempt: active.attempt,
          progress: active.progress,
          startedAt: active.started_at ?? null,
          labRunner: active.lab.runner,
          labWorkerId: active.lab.worker_id,
          labUnreachableSince: null,
          labJobMissingSince: null,
          jobsAhead: active.jobs_ahead ?? null,
          modelUsage: modelUsageFrom(run, active),
        },
        (current) => isAhead(active, current, run),
      );
      // Not newer than what is shown, but the lab does know the job.
      return updated ?? patchActive(run.id, { labUnreachableSince: null, labJobMissingSince: null }) ?? store.getRunUnscoped(run.id) ?? run;
    } else if (status.state === 'failed') {
      const failure = status.failure ?? { code: 'internal', message: 'The lab reported a failure without details.' };
      // A worker from before cancelling, which this one was changed back to, has no code for it.
      const cancelled = !!run.cancelRequestedAt && failure.message === CANCELLED_MESSAGE;
      finished = failRun(run, cancelled ? CANCELLED_FAILURE : { code: failure.code, message: failure.message }, status.finished_at ?? now(), status);
    } else {
      // The relations the reconciliation needs are fetched outside its transaction.
      const complete = status;
      finished = await relations.reconcileWithRelations(run, () => completeRun(run, complete));
    }

    if (!finished) return store.getRunUnscoped(run.id) ?? run;
    unknownToLab.delete(run.id);
    await discardSnapshot(finished.snapshotId);
    return finished;
  }

  return {
    listChecks(): CatalogEntry[] {
      return CHECK_CATALOG.map((entry) => ({ ...entry, ref: { ...entry.ref } }));
    },

    previewReview,

    async labStatus() {
      const result = await lab.health();
      if (!result.online) return { online: false, detail: result.detail || 'The lab cannot be reached.' };
      if (!result.health.ok) return { online: false, detail: result.health.detail ?? 'The lab answered but reports that it is not ready.' };
      return { online: true, detail: null, checks: result.health.checks };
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
    checkFix,

    activeReviews: (userId) => ({ runs: store.listUserActiveRuns(userId, mode), limit: maxActive }),

    async cancelReview(userId: string, runId: string): Promise<Run | null> {
      const run = store.getRun(userId, runId);
      if (!run || run.mode !== mode) return null;
      const recorded = store.transaction(
        () => {
          const current = store.getRunUnscoped(runId);
          if (!current || isTerminal(current)) return false;
          if (!current.cancelRequestedAt) store.updateRun(runId, { cancelRequestedAt: now() });
          return true;
        },
        { immediate: true },
      );
      if (recorded) {
        try {
          // A sync that is in progress may have read the run before this was recorded.
          await syncing.get(runId)?.catch(() => undefined);
          await syncSerialized(run);
        } catch (err) {
          logger.warn(`reviews: run ${runId} is to be cancelled, and the lab could not be told yet: ${errorLabel(err)}`);
        }
      }
      return store.getRun(userId, runId);
    },

    recover(): void {
      for (const run of store.listRunsBeingSubmitted()) {
        store.transaction(() => {
          store.endSubmissions(run.id);
          markUnreachable(run);
        });
      }
      // What a crash left behind: the snapshot of a review that ended, or that was never recorded.
      // Those that active runs still need are kept.
      for (const snapshotId of github.listSnapshots?.() ?? []) void discardSnapshot(snapshotId);
      // The lab may start a job it has queued at any moment, and then reads the snapshot.
      for (const snapshotId of new Set(store.listActiveRuns().map((run) => run.snapshotId))) void shareSnapshot(snapshotId);
    },

    async syncRun(userId: string, runId: string): Promise<Run | null> {
      const run = store.getRun(userId, runId);
      if (!run || run.mode !== mode) return null;
      return syncSerialized(run);
    },

    settleFindings(options: { userId?: string; budgetMs?: number } = {}): void {
      try {
        const until = performance.now() + (options.budgetMs ?? Infinity);
        for (const project of store.listProjectsWithFindings({ userId: options.userId, notSettledUnder: FINDING_RULE })) {
          // Read, polled or started: none of these asks GitHub, so what needs an answer waits for catchUp.
          if (settle(project).waiting && project.mode === mode) relations.catchUpSoon(project);
          if (performance.now() >= until) break;
        }
      } catch (err) {
        logger.error(`reviews: the stored findings could not be brought in line with their evidence: ${errorLabel(err)}`);
      }
    },

    async catchUp(): Promise<void> {
      try {
        if (!everyProjectWaits) {
          for (const project of store.listProjectsWithFindings()) if (project.mode === mode) relations.catchUpLater(project, 0);
          everyProjectWaits = true;
        }
        await relations.catchUp((project) => void settle({ ...project, mode }));
      } catch (err) {
        logger.error(`reviews: the questions stored findings wait for could not be asked: ${errorLabel(err)}`);
      }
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
          await syncSerialized(run);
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
