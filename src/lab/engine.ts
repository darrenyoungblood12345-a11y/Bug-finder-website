import { CONTRACT_VERSION, checkRefKey, checkResultSchema, jobProgressSchema, jobRequestSchema, jobStatusSchema } from './contract.ts';
import type { CheckResultV1, FailureCode, JobAcceptedV1, JobRequestV1, JobStatusV1, LabHealthV1 } from './contract.ts';
import { JobFailure, LabContractError } from './ports.ts';
import type { JobExecutor, LabEngine } from './ports.ts';
import type { JobStore, StoredJob } from './job-store.ts';
import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import { isId, newId } from '../core/ids.ts';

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
}

const silentLogger: EngineLogger = { info() {}, warn() {}, error() {} };

/** After a timeout aborts the signal, how long the job may take to settle before it is reported failed anyway. */
const MAX_TIMEOUT_GRACE_MS = 30_000;

interface RunningJob {
  record: StoredJob;
  controller: AbortController;
  settled: Promise<void>;
  /** Set when stop() aborted the job: nothing more is recorded for it. */
  abandoned: boolean;
  timedOut: boolean;
  /** Set when the outcome was already recorded (timeout grace ran out). */
  recorded: boolean;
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

/** Returns why the executor's output is not acceptable, or null if it is. */
function resultsProblem(request: JobRequestV1, output: unknown): { problem: string } | { results: CheckResultV1[] } {
  if (!Array.isArray(output)) return { problem: 'executor did not return a list' };
  if (output.length !== request.checks.length) {
    return { problem: `executor returned ${output.length} results for ${request.checks.length} checks` };
  }
  const results: CheckResultV1[] = [];
  for (let i = 0; i < output.length; i++) {
    const parsed = checkResultSchema.safeParse(output[i]);
    if (!parsed.success) return { problem: `result ${i} is not valid: ${describeFirstIssue(parsed.error.issues)}` };
    const want = request.checks[i];
    if (!want || checkRefKey(parsed.data.check) !== checkRefKey(want)) return { problem: `result ${i} is not for the requested check` };
    results.push(parsed.data);
  }
  return { results };
}

export function createLabEngine(options: LabEngineOptions): LabEngine {
  const { executor, jobs, workerId, maxAttempts, jobTimeoutMs } = options;
  const clock = options.clock ?? systemClock;
  const log = options.logger ?? silentLogger;

  let started = false;
  let stopped = false;
  let running: RunningJob | null = null;
  let idleWaiters: Array<() => void> = [];

  const now = () => clock.now().toISOString();

  function queuedJobs(): StoredJob[] {
    return jobs.list().filter((j) => j.state === 'queued');
  }

  function notifyIdleIfIdle(): void {
    if (running || queuedJobs().length > 0) return;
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
    };
  }

  function fail(record: StoredJob, code: FailureCode, message: string): void {
    record.state = 'failed';
    record.results = null;
    record.failure = { code, message: short(message, 1000) };
    record.finished_at = now();
    record.progress = { ...record.progress, phase: 'failed' };
    jobs.save(record);
  }

  function complete(record: StoredJob, results: CheckResultV1[]): void {
    record.state = 'complete';
    record.results = results;
    record.failure = null;
    record.finished_at = now();
    record.progress = { phase: 'complete', checks_done: results.length, checks_total: results.length };
    jobs.save(record);
  }

  function pump(): void {
    if (!started || stopped || running) return;
    const next = queuedJobs()[0];
    if (!next) {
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
    jobs.save(record);

    const controller = new AbortController();
    const job: RunningJob = { record, controller, settled: Promise.resolve(), abandoned: false, timedOut: false, recorded: false };
    running = job;
    log.info(`job ${record.job_id} started (attempt ${record.attempt})`);

    let graceTimer: NodeJS.Timeout | undefined;
    const timeoutTimer = setTimeout(() => {
      job.timedOut = true;
      controller.abort(new Error('job timed out'));
      graceTimer = setTimeout(() => {
        if (job.abandoned || job.recorded) return;
        job.recorded = true;
        log.error(`job ${record.job_id} did not stop after its timeout; recorded as failed`);
        fail(record, 'timeout', `The job did not finish within ${jobTimeoutMs} ms.`);
      }, Math.min(jobTimeoutMs, MAX_TIMEOUT_GRACE_MS));
    }, jobTimeoutMs);

    const ctx = {
      signal: controller.signal,
      onProgress(progress: unknown) {
        if (running !== job || job.recorded || job.abandoned) return;
        const parsed = jobProgressSchema.safeParse(progress);
        if (!parsed.success) {
          log.warn(`job ${record.job_id}: executor reported invalid progress; ignored`);
          return;
        }
        record.progress = parsed.data;
      },
    };

    const execution = Promise.resolve().then(() => executor.execute(structuredClone(record.request), ctx));

    job.settled = execution.then(
      (output) => settle({ ok: true, output }),
      (error: unknown) => settle({ ok: false, error }),
    );

    function settle(outcome: { ok: true; output: unknown } | { ok: false; error: unknown }): void {
      clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (job.abandoned) {
        log.info(`job ${record.job_id} aborted by shutdown; left as running`);
        return;
      }
      try {
        if (!job.recorded) {
          job.recorded = true;
          if (job.timedOut) {
            fail(record, 'timeout', `The job did not finish within ${jobTimeoutMs} ms.`);
          } else if (outcome.ok) {
            const checked = resultsProblem(record.request, outcome.output);
            if ('results' in checked) {
              complete(record, checked.results);
            } else {
              log.error(`job ${record.job_id}: invalid executor output: ${checked.problem}`);
              fail(record, 'internal', 'The lab produced an invalid result, so the job was not completed.');
            }
          } else if (outcome.error instanceof JobFailure) {
            fail(record, outcome.error.code, outcome.error.message);
          } else {
            const detail = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
            log.error(`job ${record.job_id}: executor error: ${short(detail, 500)}`);
            fail(record, 'internal', 'The lab hit an internal error while running the checks.');
          }
          log.info(`job ${record.job_id} finished: ${record.state}`);
        }
      } catch (err) {
        log.error(`job ${record.job_id}: could not record its outcome: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        running = null;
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
        if (job.attempt < maxAttempts) {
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
        if (running) await running.settled;
        return;
      }
      stopped = true;
      const current = running;
      if (current) {
        current.abandoned = true;
        current.controller.abort(new Error('lab worker stopping'));
        await current.settled;
      }
      running = null;
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const w of waiters) w();
    },

    health(): LabHealthV1 {
      const ok = started && !stopped;
      return {
        contract_version: CONTRACT_VERSION,
        ok,
        worker_id: workerId,
        runner: executor.runner,
        checks: executor.supportedChecks().map((c) => ({ id: c.id, version: c.version })),
        queued: queuedJobs().length,
        running: running ? 1 : 0,
        detail: ok ? null : stopped ? 'worker is stopping' : 'worker has not started',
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

      if (!executor.modes.includes(request.mode)) {
        throw new LabContractError('mode_not_supported', `This lab does not run mode "${request.mode}".`);
      }
      const allowed = new Set(executor.supportedChecks().map(checkRefKey));
      const refused = request.checks.find((c) => !allowed.has(checkRefKey(c)));
      if (refused) throw new LabContractError('check_not_allowed', `Check ${checkRefKey(refused)} is not on this lab's allowlist.`);

      const existing = jobs.getByIdempotencyKey(request.idempotency_key);
      if (existing) {
        if (!sameRequestIgnoringTime(existing.request, request)) {
          throw new LabContractError('idempotency_conflict', 'This idempotency key was already used for a different request.');
        }
        return { contract_version: CONTRACT_VERSION, job_id: existing.job_id, state: currentState(existing), duplicate: true };
      }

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

    status(jobId: string): JobStatusV1 | null {
      if (!isId(jobId, 'job')) return null;
      const job = running && running.record.job_id === jobId ? running.record : jobs.get(jobId);
      if (!job) return null;
      const status = toStatus(structuredClone(job));
      const check = jobStatusSchema.safeParse(status);
      if (!check.success) {
        log.error(`job ${jobId}: stored status is not valid: ${describeFirstIssue(check.error.issues)}`);
        return null;
      }
      return check.data;
    },

    idle(): Promise<void> {
      if (stopped || (!running && queuedJobs().length === 0)) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
  };

  function currentState(job: StoredJob) {
    return running && running.record.job_id === job.job_id ? running.record.state : job.state;
  }
}
