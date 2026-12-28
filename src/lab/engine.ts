import { ADDED_REQUEST_FIELDS, CANCELLED_MESSAGE, CONTRACT_VERSION, FAILURE_CODES, checkRefKey, checkResultSchema, jobProgressSchema, jobRequestSchema, jobStatusSchema, modelUsageListSchema } from './contract.ts';
import type { CheckResultV1, FailureCode, JobAcceptedV1, JobRequestV1, JobStatusV1, LabHealthV1, LabModelsV1 } from './contract.ts';
import { JobFailure, LabContractError } from './ports.ts';
import type { JobExecutor, LabEngine } from './ports.ts';
import type { JobStore, StoredJob } from './job-store.ts';
import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import { isId, newId } from '../core/ids.ts';
import { outOfTimeResult } from './checks/common.ts';

export interface EngineLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface LabEngineOptions {
  executor: JobExecutor;
  jobs: JobStore;
  workerId: string;
  maxAttempts: number;
  jobTimeoutMs: number;
  clock?: Clock;
  logger?: EngineLogger;
  /** How long stop() waits for a running job to settle after aborting it. Default 10 s. */
  stopTimeoutMs?: number;
  /** After the first quick retries, how often an unsaved final state is tried again. Default 5 s. */
  saveRetryIntervalMs?: number;
  /** While the executor is not ready and jobs wait, how often its readiness is asked again. Default 1 s. */
  readinessPollMs?: number;
}

const silentLogger: EngineLogger = { info() {}, warn() {}, error() {} };

/**
 * After a timeout or a cancellation aborts the signal, how long the job may take to settle before it is reported
 * failed anyway. Past it the executor is overdue: the worker reports itself not ready, so a
 * supervisor can restart it, and starts nothing on top of the unfinished job.
 */
const MAX_TIMEOUT_GRACE_MS = 30_000;

const DEFAULT_SAVE_RETRY_INTERVAL_MS = 5_000;
const DEFAULT_READINESS_POLL_MS = 1_000;
const DETAIL_MAX = 500;
/** How long an answer about the models is given again: every open project page asks. */
const MODELS_KEPT_MS = 5_000;

const DEFAULT_STOP_TIMEOUT_MS = 10_000;

/** Waits between attempts to save a job's final state (so 1 + length attempts in all). */
const SAVE_RETRY_DELAYS_MS = [25, 100, 250];

const UNRECORDED_MESSAGE = 'The lab could not record the result';

const OVERDUE_DETAIL = {
  timeout: 'A timed-out job has not stopped; the lab worker needs a restart.',
  cancelled: 'A cancelled job has not stopped; the lab worker needs a restart.',
};
const UNSAVED_DETAIL = 'The lab could not save a job result; it starts no new job until the result is saved or the worker restarts.';

const FAILURE_MESSAGE_MAX = 1000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normaliseFailureCode(code: unknown): FailureCode {
  return (FAILURE_CODES as readonly unknown[]).includes(code) ? (code as FailureCode) : 'internal';
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validateOptions(options: LabEngineOptions): void {
  const { maxAttempts, jobTimeoutMs, workerId, stopTimeoutMs, saveRetryIntervalMs, readinessPollMs } = options;
  if (typeof maxAttempts !== 'number' || !Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error('lab engine option maxAttempts must be an integer of at least 1');
  }
  if (typeof jobTimeoutMs !== 'number' || !Number.isFinite(jobTimeoutMs) || jobTimeoutMs <= 0) {
    throw new Error('lab engine option jobTimeoutMs must be a number greater than 0');
  }
  if (typeof workerId !== 'string' || workerId.length < 1 || workerId.length > 100) {
    throw new Error('lab engine option workerId must be 1 to 100 characters');
  }
  if (stopTimeoutMs !== undefined && (typeof stopTimeoutMs !== 'number' || !Number.isFinite(stopTimeoutMs) || stopTimeoutMs <= 0)) {
    throw new Error('lab engine option stopTimeoutMs must be a number greater than 0');
  }
  for (const [name, value] of [['saveRetryIntervalMs', saveRetryIntervalMs], ['readinessPollMs', readinessPollMs]] as const) {
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
      throw new Error(`lab engine option ${name} must be a number greater than 0`);
    }
  }
}

interface RunningJob {
  record: StoredJob;
  controller: AbortController;
  settled: Promise<void>;
  /** Set when stop() aborted the job: nothing more is recorded for it. */
  abandoned: boolean;
  /** Why the job was told to stop before it was done, or null. The first reason stays. */
  stopped: 'timeout' | 'cancelled' | null;
  /** Set once the outcome is being recorded: from then on status comes from the job store. */
  recorded: boolean;
  /** Set when the grace after the job was told to stop ran out and the executor still had not settled. */
  overdue: boolean;
  /** The results the executor handed over so far, by their place in the request. */
  finished: Map<number, CheckResultV1>;
  /** Tells the job to stop. Does nothing once it was told so, or its outcome is being recorded. */
  stopEarly(why: 'timeout' | 'cancelled'): void;
}

function short(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function sameRequestIgnoringTime(a: JobRequestV1, b: JobRequestV1): boolean {
  const { submitted_at: _a, ...restA } = a;
  const { submitted_at: _b, ...restB } = b;
  return stableStringify(restA) === stableStringify(restB);
}

function describeFirstIssue(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): string {
  const issue = issues[0];
  if (!issue) return 'request is not valid';
  const where = issue.path.length > 0 ? issue.path.map((p) => (typeof p === 'number' ? `[${p}]` : String(p))).join('.') : 'request';
  return short(`${short(where, 100)}: ${short(issue.message, 200)}`, 400);
}

/** One result of the executor for the check at `index`, or why it is not acceptable. */
function readResult(request: JobRequestV1, index: number, value: unknown): { problem: string } | { result: CheckResultV1 } {
  const parsed = checkResultSchema.safeParse(value);
  if (!parsed.success) return { problem: `result ${index} is not valid: ${describeFirstIssue(parsed.error.issues)}` };
  const want = request.checks[index];
  if (!want || checkRefKey(parsed.data.check) !== checkRefKey(want)) return { problem: `result ${index} is not for the requested check` };
  return { result: parsed.data };
}

/** Returns why the executor's output is not acceptable, or its results if it is. */
function readResults(request: JobRequestV1, output: unknown): { problem: string } | { results: CheckResultV1[] } {
  if (!Array.isArray(output)) return { problem: 'executor did not return a list' };
  if (output.length !== request.checks.length) {
    return { problem: `executor returned ${output.length} results for ${request.checks.length} checks` };
  }
  const results: CheckResultV1[] = [];
  for (let i = 0; i < output.length; i++) {
    const read = readResult(request, i, output[i]);
    if ('problem' in read) return read;
    results.push(read.result);
  }
  return { results };
}

export function createLabEngine(options: LabEngineOptions): LabEngine {
  validateOptions(options);
  const { executor, jobs, workerId, maxAttempts, jobTimeoutMs } = options;
  const clock = options.clock ?? systemClock;
  const log = options.logger ?? silentLogger;
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const saveRetryIntervalMs = options.saveRetryIntervalMs ?? DEFAULT_SAVE_RETRY_INTERVAL_MS;
  const readinessPollMs = options.readinessPollMs ?? DEFAULT_READINESS_POLL_MS;

  let started = false;
  let stopped = false;
  let running: RunningJob | null = null;
  let idleWaiters: Array<() => void> = [];
  /**
   * Final states not (yet) in the job store. They are never shown: until a final state is
   * durable, status shows the job's last durable state (queued or running), which is also what
   * a restart finds on disk and handles by the normal interruption rule. So the website never
   * imports an outcome that the worker could later replace.
   */
  const unsaved = new Map<string, StoredJob>();
  /** Saves in their first quick attempts. */
  let pendingSaves = 0;
  /** Of those, saves of a job whose start could not be recorded: no other job starts meanwhile. */
  let startSaving = 0;
  /** Jobs whose first attempts all failed; retried every saveRetryIntervalMs. */
  const stuck = new Set<string>();
  let saveRetryTimer: NodeJS.Timeout | undefined;
  let readinessTimer: NodeJS.Timeout | undefined;

  const now = () => clock.now().toISOString();

  /** The last question to the executor about its models, which may still be open. */
  let modelsAsked: { at: number; answer: Promise<LabModelsV1['checks']> } | null = null;

  function askForModels(): Promise<LabModelsV1['checks']> {
    const at = clock.now().getTime();
    if (modelsAsked && at - modelsAsked.at < MODELS_KEPT_MS) return modelsAsked.answer;
    const answer = (async () => (await executor.modelStates?.()) ?? [])().catch((err: unknown) => {
      log.error(`could not ask whether the models are there: ${short(errorText(err), 500)}`);
      return [];
    });
    modelsAsked = { at, answer };
    return answer;
  }

  function queuedJobs(): StoredJob[] {
    return jobs.list().filter((j) => j.state === 'queued' && !unsaved.has(j.job_id));
  }

  function executorReadiness(): { ok: boolean; detail: string | null } {
    if (!executor.readiness) return { ok: true, detail: null };
    try {
      const answer = executor.readiness();
      if (answer.ok) return { ok: true, detail: null };
      const detail = typeof answer.detail === 'string' && answer.detail ? answer.detail : 'The lab executor is not ready.';
      return { ok: false, detail: short(detail, DETAIL_MAX) };
    } catch (err) {
      log.error(`could not ask the executor whether it is ready: ${short(errorText(err), 500)}`);
      return { ok: false, detail: 'The lab executor could not say whether it is ready.' };
    }
  }

  /** Why no new job may start now, or null when one may. */
  function blockedReason(): string | null {
    if (running?.overdue) return OVERDUE_DETAIL[running.stopped ?? 'timeout'];
    if (stuck.size > 0) return UNSAVED_DETAIL;
    const readiness = executorReadiness();
    return readiness.ok ? null : readiness.detail;
  }

  /** Busy while something is in progress, or while a queued job can start. A blocked queue is not progress. */
  function busy(): boolean {
    if (running !== null || pendingSaves > 0) return true;
    return queuedJobs().length > 0 && blockedReason() === null;
  }

  function notifyIdleIfIdle(): void {
    if (busy()) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const w of waiters) w();
  }

  function toStatus(job: StoredJob): JobStatusV1 {
    return {
      contract_version: CONTRACT_VERSION,
      job_id: job.job_id,
      idempotency_key: job.request.idempotency_key,
      mode: job.request.mode,
      state: job.state,
      attempt: job.attempt,
      max_attempts: maxAttempts,
      source: job.request.source,
      checks_requested: job.request.checks,
      progress: job.progress,
      results: job.state === 'complete' ? job.results : null,
      failure: job.state === 'failed' ? job.failure : null,
      accepted_at: job.accepted_at,
      started_at: job.started_at,
      finished_at: job.finished_at,
      lab: { worker_id: workerId, runner: executor.runner },
      ...(job.model_usage ? { model_usage: job.model_usage } : {}),
      ...(job.state === 'queued' ? { jobs_ahead: jobs.countQueuedBefore(job.seq) + (running && running.record.job_id !== job.job_id ? 1 : 0) } : {}),
    };
  }

  /** A job that is over waits for no model, also when a call ignored the abort and is still open. */
  function endModelCalls(record: StoredJob): void {
    if (record.model_usage) record.model_usage = record.model_usage.map((usage) => ({ ...usage, in_flight: null }));
  }

  /** Sets the record to failed (in memory only), with a contract-valid code and message. */
  function markFailed(record: StoredJob, code: unknown, message: unknown): void {
    record.state = 'failed';
    record.results = null;
    record.failure = { code: normaliseFailureCode(code), message: short(typeof message === 'string' ? message : '', FAILURE_MESSAGE_MAX) };
    record.finished_at = now();
    record.progress = { ...record.progress, phase: 'failed' };
    endModelCalls(record);
  }

  function finalFailed(record: StoredJob, code: unknown, message: unknown): StoredJob {
    const final = structuredClone(record);
    markFailed(final, code, message);
    return final;
  }

  /**
   * The end of a job whose time is over: the checks that were done by then keep their results and
   * the others get no verdict. Without any result the whole job failed.
   */
  function markTimedOut(record: StoredJob, finished: ReadonlyMap<number, CheckResultV1>): void {
    if (finished.size === 0) return markFailed(record, 'timeout', `The job did not finish within ${jobTimeoutMs} ms.`);
    const why = `The whole job has a time limit of ${jobTimeoutMs} ms, and it passed before this check was done.`;
    markComplete(record, record.request.checks.map((check, i) => finished.get(i) ?? outOfTimeResult(check, why, 0)));
  }

  /** The end of a job that was told to stop before it was done. */
  function markStopped(record: StoredJob, job: RunningJob): void {
    if (job.stopped === 'cancelled') markFailed(record, 'cancelled', CANCELLED_MESSAGE);
    else markTimedOut(record, job.finished);
  }

  function fail(record: StoredJob, code: FailureCode, message: string): void {
    markFailed(record, code, message);
    jobs.save(record);
  }

  function markComplete(record: StoredJob, results: CheckResultV1[]): void {
    record.state = 'complete';
    record.results = results;
    record.failure = null;
    record.finished_at = now();
    record.progress = { phase: 'complete', checks_done: results.length, checks_total: results.length };
    endModelCalls(record);
  }

  /**
   * Saves a final state, retrying a few times. Until it is saved, status keeps showing the
   * job's last durable state. If every quick attempt fails the job is `stuck`: the worker
   * reports itself not ready, starts no new job, and keeps trying in the background. Never throws.
   */
  async function persistFinal(record: StoredJob): Promise<void> {
    const id = record.job_id;
    unsaved.set(id, structuredClone(record));
    pendingSaves += 1;
    try {
      let lastError: unknown;
      for (let attempt = 0; attempt <= SAVE_RETRY_DELAYS_MS.length; attempt++) {
        if (attempt > 0) await delay(SAVE_RETRY_DELAYS_MS[attempt - 1] ?? 0);
        if (stopped) return;
        try {
          jobs.save(record);
          unsaved.delete(id);
          return;
        } catch (err) {
          lastError = err;
        }
      }
      log.error(`job ${id}: could not record its outcome; will keep trying: ${short(errorText(lastError), 500)}`);
      stuck.add(id);
      scheduleSaveRetry();
    } finally {
      pendingSaves -= 1;
      notifyIdleIfIdle();
    }
  }

  function scheduleSaveRetry(): void {
    if (saveRetryTimer || stopped || stuck.size === 0) return;
    saveRetryTimer = setTimeout(() => {
      saveRetryTimer = undefined;
      if (stopped) return;
      for (const id of [...stuck]) {
        const record = unsaved.get(id);
        try {
          if (record) jobs.save(record);
          stuck.delete(id);
          unsaved.delete(id);
          log.info(`job ${id}: outcome recorded after earlier failures${record ? `: ${record.state}` : ''}`);
        } catch {
          // Still failing; tried again on the next round.
        }
      }
      if (stuck.size > 0) scheduleSaveRetry();
      else pump();
    }, saveRetryIntervalMs);
    saveRetryTimer.unref?.();
  }

  /** Asks the executor again later, so the queue moves once it is ready. */
  function scheduleReadinessPoll(): void {
    if (readinessTimer || stopped) return;
    readinessTimer = setTimeout(() => {
      readinessTimer = undefined;
      pump();
    }, readinessPollMs);
    readinessTimer.unref?.();
  }

  function pump(): void {
    if (!started || stopped || running || startSaving > 0) return;
    let next: StoredJob | undefined;
    try {
      next = queuedJobs()[0];
    } catch (err) {
      log.error(`could not read the job queue: ${short(errorText(err), 500)}`);
      return;
    }
    if (!next) {
      notifyIdleIfIdle();
      return;
    }
    // An unsaved result is retried on its own timer, which pumps once it is saved.
    if (stuck.size > 0) {
      notifyIdleIfIdle();
      return;
    }
    if (!executorReadiness().ok) {
      scheduleReadinessPoll();
      notifyIdleIfIdle();
      return;
    }
    runJob(next);
  }

  function runJob(record: StoredJob): void {
    record.state = 'running';
    record.started_at = now();
    record.finished_at = null;
    record.progress = { phase: 'running', checks_done: 0, checks_total: record.request.checks.length };
    try {
      jobs.save(record);
    } catch (err) {
      log.error(`job ${record.job_id}: could not record its start: ${short(errorText(err), 500)}`);
      // Registered in `unsaved` synchronously, so the next pump skips this job. The queue waits
      // until that save is done or stuck: a disk that fails briefly must not fail the jobs after it.
      startSaving += 1;
      void persistFinal(finalFailed(record, 'internal', UNRECORDED_MESSAGE)).then(() => {
        startSaving -= 1;
        pump();
      });
      return;
    }

    const controller = new AbortController();
    const job: RunningJob = { record, controller, settled: Promise.resolve(), abandoned: false, stopped: null, recorded: false, overdue: false, finished: new Map(), stopEarly };
    running = job;
    log.info(`job ${record.job_id} started (attempt ${record.attempt})`);

    let graceTimer: NodeJS.Timeout | undefined;
    const endsAt = performance.now() + jobTimeoutMs;
    const timeoutTimer = setTimeout(() => stopEarly('timeout'), jobTimeoutMs);

    function stopEarly(why: 'timeout' | 'cancelled'): void {
      if (job.stopped !== null || job.recorded || job.abandoned) return;
      job.stopped = why;
      clearTimeout(timeoutTimer);
      controller.abort(new Error(why === 'cancelled' ? 'job cancelled' : 'job timed out'));
      graceTimer = setTimeout(() => {
        if (job.abandoned) return;
        // The slot stays taken: nothing may start on top of work that is still going.
        job.overdue = true;
        log.error(`job ${record.job_id} did not stop after its ${why === 'cancelled' ? 'cancellation' : 'timeout'}; the worker reports not ready until it does`);
        if (job.recorded) return;
        job.recorded = true;
        const final = structuredClone(record);
        markStopped(final, job);
        void persistFinal(final);
      }, Math.min(jobTimeoutMs, MAX_TIMEOUT_GRACE_MS));
    }

    const ctx = {
      signal: controller.signal,
      timeLeftMs: () => Math.max(0, endsAt - performance.now()),
      onProgress(progress: unknown) {
        if (running !== job || job.recorded || job.abandoned) return;
        const parsed = jobProgressSchema.safeParse(progress);
        if (!parsed.success) {
          log.warn(`job ${record.job_id}: executor reported invalid progress; ignored`);
          return;
        }
        record.progress = parsed.data;
      },
      // Also after the time is up, for as long as the outcome is open: it is a finished result.
      onResult(index: number, result: unknown) {
        if (running !== job || job.recorded || job.abandoned) return;
        const read = readResult(record.request, index, result);
        if ('result' in read) job.finished.set(index, read.result);
        else log.warn(`job ${record.job_id}: executor handed over an invalid result; ignored: ${read.problem}`);
      },
      // Kept in memory like progress: an interrupted attempt loses its counts, and the next starts anew.
      onModelUsage(usage: unknown) {
        if (running !== job || job.recorded || job.abandoned) return;
        const parsed = modelUsageListSchema.safeParse(usage);
        if (!parsed.success) {
          log.warn(`job ${record.job_id}: executor reported invalid model usage; ignored`);
          return;
        }
        record.model_usage = parsed.data;
      },
    };

    const execution = Promise.resolve().then(() => executor.execute(structuredClone(record.request), ctx));

    job.settled = execution.then(
      (output) => settle({ ok: true, output }),
      (error: unknown) => settle({ ok: false, error }),
    );

    async function settle(outcome: { ok: true; output: unknown } | { ok: false; error: unknown }): Promise<void> {
      clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (job.abandoned) {
        log.info(`job ${record.job_id} aborted by shutdown; left as running`);
        return;
      }
      if (job.overdue) log.warn(`job ${record.job_id} stopped long after its ${job.stopped === 'cancelled' ? 'cancellation' : 'timeout'}; the worker is ready again`);
      try {
        if (!job.recorded) {
          job.recorded = true;
          // The running record stays as it is: status shows it until the final state is durable.
          const final = structuredClone(record);
          if (job.stopped !== null) {
            markStopped(final, job);
          } else if (outcome.ok) {
            const checked = readResults(record.request, outcome.output);
            if ('results' in checked) {
              markComplete(final, checked.results);
            } else {
              log.error(`job ${record.job_id}: invalid executor output: ${checked.problem}`);
              markFailed(final, 'internal', 'The lab produced an invalid result, so the job was not completed.');
            }
          } else if (outcome.error instanceof JobFailure) {
            markFailed(final, outcome.error.code, outcome.error.message);
          } else {
            log.error(`job ${record.job_id}: executor error: ${short(errorText(outcome.error), 500)}`);
            markFailed(final, 'internal', 'The lab hit an internal error while running the checks.');
          }
          await persistFinal(final);
          log.info(`job ${record.job_id} finished: ${final.state}${unsaved.has(record.job_id) ? ' (not yet saved)' : ''}`);
        }
      } catch (err) {
        log.error(`job ${record.job_id}: could not record its outcome: ${short(errorText(err), 500)}`);
      } finally {
        if (running === job) running = null;
        pump();
      }
    }
  }

  return {
    start() {
      if (started) return;
      if (stopped) throw new Error('a stopped engine cannot be started again');
      for (const job of jobs.list()) {
        if (job.state !== 'running') continue;
        if (job.cancel_requested) {
          fail(job, 'cancelled', CANCELLED_MESSAGE);
          log.info(`job ${job.job_id} was being cancelled when the worker stopped; marked cancelled`);
        } else if (job.attempt < maxAttempts) {
          job.state = 'queued';
          job.attempt += 1;
          job.started_at = null;
          job.progress = { phase: 'queued', checks_done: 0, checks_total: job.request.checks.length };
          jobs.save(job);
          log.warn(`job ${job.job_id} was interrupted; queued again (attempt ${job.attempt})`);
        } else {
          fail(job, 'worker_interrupted', `The lab worker stopped while the job was running, ${job.attempt} of ${maxAttempts} attempts.`);
          log.warn(`job ${job.job_id} was interrupted on its last attempt; marked failed`);
        }
      }
      started = true;
      pump();
    },

    async stop() {
      if (stopped) {
        if (running) await settledOrTimeout(running);
        return;
      }
      stopped = true;
      clearTimeout(saveRetryTimer);
      clearTimeout(readinessTimer);
      saveRetryTimer = undefined;
      readinessTimer = undefined;
      const current = running;
      if (current) {
        current.abandoned = true;
        current.controller.abort(new Error('lab worker stopping'));
        await settledOrTimeout(current);
      }
      running = null;
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const w of waiters) w();
    },

    health(): LabHealthV1 {
      const detail = stopped ? 'worker is stopping' : !started ? 'worker has not started' : blockedReason();
      return {
        contract_version: CONTRACT_VERSION,
        ok: detail === null,
        worker_id: workerId,
        runner: executor.runner,
        checks: executor.supportedChecks().map((c) => ({ id: c.id, version: c.version })),
        queued: queuedJobs().length,
        running: running ? 1 : 0,
        detail,
        request_fields: [...ADDED_REQUEST_FIELDS],
      };
    },

    async models(): Promise<LabModelsV1> {
      const states = await askForModels();
      // Some model servers answer nothing else while they write a reply.
      const waiting = running?.record.model_usage?.some((usage) => usage.in_flight !== null) ?? false;
      return {
        contract_version: CONTRACT_VERSION,
        checks: states.map(({ check, state }) => ({ check, state: state === 'unavailable' && waiting ? 'busy' : state })),
        ...(executor.installsPackages === undefined ? {} : { installs_packages: executor.installsPackages }),
      };
    },

    submit(body: unknown): JobAcceptedV1 {
      if (stopped) throw new LabContractError('internal', 'The lab worker is stopping and does not accept jobs.');
      if (!started) throw new LabContractError('internal', 'The lab worker has not started.');

      if (body && typeof body === 'object' && !Array.isArray(body) && 'contract_version' in body) {
        const version = (body as { contract_version: unknown }).contract_version;
        if (version !== CONTRACT_VERSION) {
          throw new LabContractError('unsupported_contract_version', `This lab speaks contract version ${CONTRACT_VERSION}.`);
        }
      }
      const parsed = jobRequestSchema.safeParse(body);
      if (!parsed.success) throw new LabContractError('invalid_request', describeFirstIssue(parsed.error.issues));
      const request = parsed.data;

      // First, so a repeat still finds its job after an upgrade changed what this worker offers.
      const existing = jobs.getByIdempotencyKey(request.idempotency_key);
      if (existing) {
        if (!sameRequestIgnoringTime(existing.request, request)) {
          throw new LabContractError('idempotency_conflict', 'This idempotency key was already used for a different request.');
        }
        // The store holds the last durable state, which is what status shows too.
        return { contract_version: CONTRACT_VERSION, job_id: existing.job_id, state: existing.state, duplicate: true };
      }

      if (!executor.modes.includes(request.mode)) {
        throw new LabContractError('mode_not_supported', `This lab does not run mode "${request.mode}".`);
      }
      const allowed = new Set(executor.supportedChecks().map(checkRefKey));
      const refused = request.checks.find((c) => !allowed.has(checkRefKey(c)));
      if (refused) throw new LabContractError('check_not_allowed', `Check ${checkRefKey(refused)} is not on this lab's allowlist.`);

      const record: StoredJob = {
        job_id: newId('job'),
        seq: jobs.nextSeq(),
        request,
        state: 'queued',
        attempt: 1,
        progress: { phase: 'queued', checks_done: 0, checks_total: request.checks.length },
        results: null,
        failure: null,
        accepted_at: now(),
        started_at: null,
        finished_at: null,
      };
      try {
        jobs.save(record);
      } catch (err) {
        log.error(`could not persist a new job: ${err instanceof Error ? err.message : String(err)}`);
        throw new LabContractError('internal', 'The lab could not record the job.');
      }
      log.info(`job ${record.job_id} accepted`);
      queueMicrotask(pump);
      return { contract_version: CONTRACT_VERSION, job_id: record.job_id, state: 'queued', duplicate: false };
    },

    status: statusOf,

    cancel(jobId: string): JobStatusV1 | null {
      if (stopped || !started) throw new LabContractError('internal', 'The lab worker is not running, so it cannot cancel a job.');
      if (!isId(jobId, 'job')) return null;
      if (running?.record.job_id === jobId) {
        running.stopEarly('cancelled');
        if (running.stopped === 'cancelled' && !running.recorded) recordCancelRequest(running.record);
        return statusOf(jobId);
      }
      const job = jobs.get(jobId);
      // One with an unsaved end is over already: only the record of that is still missing.
      if (job?.state === 'queued' && !unsaved.has(jobId)) {
        markFailed(job, 'cancelled', CANCELLED_MESSAGE);
        try {
          jobs.save(job);
        } catch (err) {
          log.error(`job ${jobId}: could not record that it was cancelled: ${short(errorText(err), 500)}`);
          throw new LabContractError('internal', 'The lab could not record that the job was cancelled.');
        }
        log.info(`job ${jobId} cancelled before it started`);
        notifyIdleIfIdle();
      }
      return statusOf(jobId);
    },

    idle(): Promise<void> {
      if (stopped || !busy()) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
  };

  /**
   * It can take a while until a job that was told to stop is over. Should the worker stop meanwhile, the
   * next start has to know that the job is not to be run again. So the cancellation is not confirmed
   * before that is on disk, and the website repeats it until then.
   */
  function recordCancelRequest(record: StoredJob): void {
    if (record.cancel_requested) return;
    try {
      jobs.save({ ...record, cancel_requested: true });
    } catch (err) {
      log.error(`job ${record.job_id}: could not record that it is being cancelled: ${short(errorText(err), 500)}`);
      throw new LabContractError('internal', 'The lab could not record that the job was cancelled.');
    }
    record.cancel_requested = true;
  }

  function statusOf(jobId: string): JobStatusV1 | null {
    if (!isId(jobId, 'job')) return null;
    // The live record (for its progress) only while no final state is being recorded;
    // otherwise the store's durable copy, never an unsaved final state.
    const live = running && running.record.job_id === jobId && !running.recorded ? running.record : null;
    const job = live ?? jobs.get(jobId);
    if (!job) return null;
    const status = toStatus(structuredClone(job));
    const check = jobStatusSchema.safeParse(status);
    if (!check.success) {
      log.error(`job ${jobId}: stored status is not valid: ${describeFirstIssue(check.error.issues)}`);
      return null;
    }
    return check.data;
  }

  /** Waits for the job to settle, but no longer than stopTimeoutMs. */
  async function settledOrTimeout(job: RunningJob): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), stopTimeoutMs);
    });
    const finished = await Promise.race([job.settled.then(() => false), timedOut]);
    clearTimeout(timer);
    if (finished) log.warn(`job ${job.record.job_id} did not stop within ${stopTimeoutMs} ms of shutdown; left as running`);
  }
}
