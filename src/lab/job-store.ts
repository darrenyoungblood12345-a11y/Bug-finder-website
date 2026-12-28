import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  JOB_STATES,
  checkRefKey,
  checkResultSchema,
  jobFailureSchema,
  jobProgressSchema,
  jobRequestSchema,
  modelUsageListSchema,
  sourceCoverageSchema,
} from './contract.ts';
import type { CheckResultV1, JobFailureInfo, JobProgress, JobRequestV1, JobState, ModelUsageV1 } from './contract.ts';
import { isId } from '../core/ids.ts';

/** Everything the lab keeps about one job. `seq` orders jobs by acceptance. */
export interface StoredJob {
  job_id: string;
  seq: number;
  request: JobRequestV1;
  state: JobState;
  attempt: number;
  progress: JobProgress;
  results: CheckResultV1[] | null;
  failure: JobFailureInfo | null;
  accepted_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** What this attempt asked of the models. Absent until its executor reports it. */
  model_usage?: ModelUsageV1[];
  /** Set once a running job was told to stop because it was cancelled: whatever becomes of the worker, it is not run again. */
  cancel_requested?: true;
}

export interface JobStore {
  /** Copies of every job, in acceptance order. */
  list(): StoredJob[];
  get(jobId: string): StoredJob | null;
  getByIdempotencyKey(key: string): StoredJob | null;
  /** How many queued jobs were accepted before the job with this sequence number. */
  countQueuedBefore(seq: number): number;
  /** Inserts or replaces the job. Durable before it returns (file store). */
  save(job: StoredJob): void;
  /** A sequence number greater than any stored job's. */
  nextSeq(): number;
}

export interface JobStoreLogger {
  warn(msg: string): void;
}

const timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);

const storedJobSchema = z
  .strictObject({
    format: z.literal(1),
    job_id: z.string().regex(/^job_[0-9a-z]{8,40}$/),
    seq: z.number().int().min(0),
    request: jobRequestSchema,
    state: z.enum(JOB_STATES),
    attempt: z.number().int().min(1),
    progress: jobProgressSchema,
    results: z.array(checkResultSchema).nullable(),
    failure: jobFailureSchema.nullable(),
    accepted_at: timestamp,
    started_at: timestamp.nullable(),
    finished_at: timestamp.nullable(),
    // Only in files of the one release that kept it inside; see USAGE_SUFFIX. Read apart from the
    // rest, so that numbers this worker cannot read do not cost the job.
    model_usage: z.unknown().optional(),
  })
  .superRefine((job, ctx) => {
    if (job.state === 'complete') {
      const want = job.request.checks.map(checkRefKey).join(',');
      const got = (job.results ?? []).map((r) => checkRefKey(r.check)).join(',');
      if (!job.results || want !== got) ctx.addIssue({ code: 'custom', message: 'complete job without matching results' });
      if (job.failure) ctx.addIssue({ code: 'custom', message: 'complete job with a failure' });
    } else {
      if (job.results) ctx.addIssue({ code: 'custom', message: 'results on a job that is not complete' });
      if ((job.state === 'failed') !== (job.failure !== null)) ctx.addIssue({ code: 'custom', message: 'failure does not match state' });
    }
  });

/**
 * What job files did not have before is kept in files next to them: a worker from before it refuses
 * a job file with a key or a value it does not know, and would forget the job, while a file with
 * one of these names it leaves alone. So a worker of an earlier release finds every job, and
 * reports it as it would have done itself. Anything added to a job later needs the same care: it
 * goes into one of these files, and `apart` leaves it out of the job file.
 *
 * `<job_id>.added` has what the job cannot be without: the findings that its request names, what the
 * review answered about them, and that it is, or was, to be cancelled. It is written before the job
 * file, and a save that cannot write it fails. What belongs to the end of the job names the ending,
 * as below.
 */
const ADDED_SUFFIX = '.added';
const storedAddedSchema = z.strictObject({
  format: z.literal(1),
  earlier_findings: jobRequestSchema.shape.earlier_findings,
  cancel_requested: z.literal(true).optional(),
  ending: z
    .strictObject({
      attempt: z.number().int().min(1),
      finished_at: timestamp,
      /** Its failure is that it was cancelled: a code that the job file gives as "internal". */
      cancelled: z.literal(true).optional(),
      /** `earlier` of the coverage, by the place of the result. */
      earlier: z.array(z.strictObject({ result: z.number().int().min(0), answers: sourceCoverageSchema.shape.earlier.unwrap() })).optional(),
    })
    .optional(),
});
type StoredAdded = z.infer<typeof storedAddedSchema>;

/**
 * The model use of a finished job is kept in `<job_id>.model-usage`, for the same reason. It is
 * written before the job file and names the ending it belongs to, so whatever a crash leaves of
 * the two, numbers are never shown for another attempt. They are only numbers: when they are
 * missing, damaged or cannot be saved, the job is reported without them.
 *
 * Some releases kept one or the other inside the job file. The store takes it out when it opens, so
 * that going back to a worker from before those releases forgets no job.
 */
const USAGE_SUFFIX = '.model-usage';
const storedUsageSchema = z.strictObject({
  format: z.literal(1),
  attempt: z.number().int().min(1),
  finished_at: timestamp,
  model_usage: modelUsageListSchema,
});

/** The job in the parts it is stored in: what every worker can read in the job file, and what was added since, if there is any. */
function apart({ model_usage: _usage, cancel_requested, ...job }: StoredJob): { plain: Omit<StoredJob, 'model_usage' | 'cancel_requested'>; added: StoredAdded | null } {
  const { earlier_findings, ...request } = job.request;
  const earlier: NonNullable<NonNullable<StoredAdded['ending']>['earlier']> = [];
  const results = job.results?.map((result, i) => {
    if (result.coverage?.earlier === undefined) return result;
    const { earlier: answers, ...coverage } = result.coverage;
    earlier.push({ result: i, answers });
    return { ...result, coverage };
  });
  const cancelled = job.failure?.code === 'cancelled';
  const added: StoredAdded = {
    format: 1,
    ...(earlier_findings === undefined ? {} : { earlier_findings }),
    ...(cancel_requested ? { cancel_requested } : {}),
    ...(job.finished_at !== null && (cancelled || earlier.length > 0)
      ? { ending: { attempt: job.attempt, finished_at: job.finished_at, ...(cancelled ? { cancelled } : {}), ...(earlier.length > 0 ? { earlier } : {}) } }
      : {}),
  };
  return {
    // A worker from before cancelling reports the same words under a code it knows.
    plain: { ...job, request, results: results ?? null, failure: job.failure && cancelled ? { ...job.failure, code: 'internal' } : job.failure },
    added: Object.keys(added).length > 1 ? added : null,
  };
}

/** Puts back what `apart` took out. What the job file itself says comes first. */
function joined(job: StoredJob, added: StoredAdded): StoredJob {
  const whole: StoredJob = { ...job };
  if (added.earlier_findings && !job.request.earlier_findings) whole.request = { ...job.request, earlier_findings: added.earlier_findings };
  if (added.cancel_requested) whole.cancel_requested = true;
  const { ending } = added;
  if (!ending || ending.attempt !== job.attempt || ending.finished_at !== job.finished_at) return whole;
  if (ending.cancelled && job.failure) whole.failure = { ...job.failure, code: 'cancelled' };
  const answers = new Map(ending.earlier?.map((entry) => [entry.result, entry.answers]));
  whole.results = job.results?.map((result, i) => (answers.has(i) && result.coverage && !result.coverage.earlier ? { ...result, coverage: { ...result.coverage, earlier: answers.get(i) } } : result)) ?? null;
  return whole;
}

function clone(job: StoredJob): StoredJob {
  return structuredClone(job);
}

function assertJobId(jobId: string): void {
  if (!isId(jobId, 'job')) throw new Error('invalid job id');
}

/** Temp files written by `replaceFile`: `.<job_id>.<hex>.tmp`, one name per job and store. */
const LEFTOVER_TEMP = /^\.job_[0-9a-z]{8,40}\.[0-9a-f]+\.tmp$/;

/**
 * Thrown by a save whose rename happened but could not be confirmed durable: after a crash
 * the job file may hold the new record or the previous one. The caller must not acknowledge
 * the save. The store keeps serving the previous record; a later save of the same job
 * replaces the file again, and a restart loads whichever complete record survived.
 */
export class UncertainWriteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UncertainWriteError';
  }
}

/** Errors from fsync on a directory that mean the file system cannot sync directories at all. */
const DIRECTORY_SYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']);

/**
 * Makes a rename in `dir` durable. Returns false when this platform or file system cannot sync
 * a directory at all (Windows cannot open one; some file systems refuse fsync on one): the
 * file itself was fsynced, which is all such a platform offers. Any other failure is a real
 * I/O error and is thrown.
 */
function syncDirectory(dir: string): boolean {
  if (process.platform === 'win32') return false;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
    return true;
  } catch (err) {
    if (DIRECTORY_SYNC_UNSUPPORTED.has((err as NodeJS.ErrnoException).code ?? '')) return false;
    throw err;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // The sync result above is what matters.
    }
  }
}

function byAcceptance(a: StoredJob, b: StoredJob): number {
  return a.seq - b.seq;
}

export function createMemoryJobStore(): JobStore {
  const jobs = new Map<string, StoredJob>();
  let maxSeq = -1;
  return {
    list: () => [...jobs.values()].sort(byAcceptance).map(clone),
    get: (jobId) => {
      const job = jobs.get(jobId);
      return job ? clone(job) : null;
    },
    getByIdempotencyKey: (key) => {
      for (const job of jobs.values()) if (job.request.idempotency_key === key) return clone(job);
      return null;
    },
    countQueuedBefore: (seq) => {
      let count = 0;
      for (const job of jobs.values()) if (job.state === 'queued' && job.seq < seq) count += 1;
      return count;
    },
    save: (job) => {
      assertJobId(job.job_id);
      jobs.set(job.job_id, clone(job));
      if (job.seq > maxSeq) maxSeq = job.seq;
    },
    nextSeq: () => maxSeq + 1,
  };
}

/**
 * One JSON file per job, `<job_id>.json`, written atomically, and up to two more next to it (see
 * ADDED_SUFFIX and USAGE_SUFFIX). Existing files are read once, when the store is created;
 * unreadable or inconsistent files are skipped with a warning.
 */
export function createFileJobStore(dir: string, options: { logger?: JobStoreLogger } = {}): JobStore {
  const logger = options.logger;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const memory = createMemoryJobStore();
  /** Highest seq ever written, including saves that failed: a retry must not reuse it. */
  let seqFloor = -1;
  let warnedUnsupportedSync = false;
  /**
   * The same for every save, so a job whose saves keep failing never has more than one temp
   * file, even when removing it fails too. Saves are synchronous: two never share the file.
   */
  const tempTag = randomBytes(6).toString('hex');
  const loaded = new Map<string, StoredJob>();
  /** Jobs whose file still has something inside that an older worker cannot read. */
  const unreadable = new Set<string>();
  const names = new Set(fs.readdirSync(dir).sort());

  for (const name of names) {
    if (LEFTOVER_TEMP.test(name)) {
      // A write that never reached its rename (the process stopped mid-save).
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        logger?.warn('job store: could not remove a leftover temp file');
      }
      continue;
    }
    const beside = [ADDED_SUFFIX, USAGE_SUFFIX].find((suffix) => name.endsWith(suffix));
    if (beside !== undefined) {
      const jobId = name.slice(0, -beside.length);
      if (isId(jobId, 'job') && !names.has(`${jobId}.json`)) removeBeside(jobId, beside);
      continue;
    }
    if (!name.endsWith('.json')) continue;
    const expectedId = name.slice(0, -'.json'.length);
    if (!isId(expectedId, 'job')) {
      logger?.warn(`job store: ignoring unexpected file name`);
      continue;
    }
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const parsed = storedJobSchema.safeParse(raw);
      if (!parsed.success) {
        logger?.warn(`job store: skipping ${expectedId}: stored record is not valid`);
        continue;
      }
      if (parsed.data.job_id !== expectedId) {
        logger?.warn(`job store: skipping ${expectedId}: file name does not match its job id`);
        continue;
      }
      const { format: _format, model_usage: inside, ...record } = parsed.data;
      let job: StoredJob = record;
      if (apart(job).added !== null) unreadable.add(expectedId);
      if (names.has(`${expectedId}${ADDED_SUFFIX}`)) job = withAdded(job);
      if (inside !== undefined) {
        const usage = modelUsageListSchema.safeParse(inside);
        if (usage.success) job.model_usage = usage.data;
        else logger?.warn(`job store: the model use of job ${expectedId} could not be read; the job is reported without it`);
        // That release only wrote it with the ending.
        if (job.finished_at !== null) unreadable.add(expectedId);
      }
      if (names.has(`${expectedId}${USAGE_SUFFIX}`)) {
        const usage = readUsage(job);
        if (usage) job.model_usage = usage;
      }
      const twin = loaded.get(job.request.idempotency_key);
      if (twin) {
        // Only an uncertain save leaves two jobs for one key: the website was not told about the
        // first, then submitted again. Keep the later one, which is the one it was told about.
        // The earlier one never ran: a job only runs once its save was acknowledged, and the
        // store removes an unacknowledged new job's file again (this pair means that failed).
        logger?.warn(`job store: two jobs share an idempotency key; keeping the later one`);
        if (twin.seq > job.seq) continue;
      }
      loaded.set(job.request.idempotency_key, job);
    } catch {
      logger?.warn(`job store: skipping ${expectedId}: file could not be read`);
    }
  }
  for (const job of loaded.values()) memory.save(job);
  makeReadable([...loaded.values()].filter((job) => unreadable.has(job.job_id)));

  /**
   * Writes the files of these jobs again in the form an older worker reads. The worker holds the lock
   * of the directory, so nobody else saves a job meanwhile. Best effort: a file that cannot be
   * written stays as it was, is still read here, and is tried at the next start.
   */
  function makeReadable(jobs: readonly StoredJob[]): void {
    for (const job of jobs) {
      try {
        // The job file comes last: this drops from it what has no other file yet.
        if (job.model_usage && job.finished_at !== null) replaceUsage(job, job.model_usage);
        replaceJob(job);
      } catch {
        logger?.warn(`job store: could not write the file of job ${job.job_id} again for older workers; one of those would skip that job`);
      }
    }
    try {
      if (jobs.length > 0) syncDirectory(dir);
    } catch {
      // Either form of each file is complete; the next start finds what is left.
    }
  }

  /** Best effort: one that stays is read again at the next start, and matches no job then either. */
  function removeBeside(jobId: string, suffix: string): void {
    try {
      fs.rmSync(path.join(dir, `${jobId}${suffix}`), { force: true });
    } catch {
      logger?.warn(`job store: could not remove a file next to that of job ${jobId}, which is no longer needed`);
    }
  }

  /** The job with what its other file adds to it. */
  function withAdded(job: StoredJob): StoredJob {
    try {
      return joined(job, storedAddedSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, `${job.job_id}${ADDED_SUFFIX}`), 'utf8'))));
    } catch {
      logger?.warn(`job store: what belongs to job ${job.job_id} besides its own file could not be read; the job is kept without the findings of earlier reviews`);
      return job;
    }
  }

  /** The model use of this very ending of the job, or null. Removes one of an attempt that was cut short. */
  function readUsage(job: StoredJob): ModelUsageV1[] | null {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, `${job.job_id}${USAGE_SUFFIX}`), 'utf8'));
    } catch {
      raw = null;
    }
    const parsed = storedUsageSchema.safeParse(raw);
    if (!parsed.success) {
      logger?.warn(`job store: the model use of job ${job.job_id} could not be read; the job is reported without it`);
      return null;
    }
    if (parsed.data.attempt === job.attempt && parsed.data.finished_at === job.finished_at) return parsed.data.model_usage;
    removeBeside(job.job_id, USAGE_SUFFIX);
    return null;
  }

  function saveJob(job: StoredJob): void {
    if (job.model_usage && job.finished_at !== null) {
      try {
        replaceUsage(job, job.model_usage);
      } catch {
        logger?.warn(`job store: could not save the model use of job ${job.job_id}; after a restart the job is reported without it`);
      }
    }
    replaceJob(job);
    // Covers all of its files: they are in the same directory.
    let synced: boolean;
    try {
      synced = syncDirectory(dir);
    } catch (err) {
      throw new UncertainWriteError(`job store: job ${job.job_id} was written but its directory could not be synced, so the save is not durable`, { cause: err });
    }
    if (!synced && !warnedUnsupportedSync) {
      warnedUnsupportedSync = true;
      logger?.warn('job store: this file system cannot sync a directory; a power loss may undo the latest job saves');
    }
  }

  function replaceUsage(job: StoredJob, model_usage: ModelUsageV1[]): void {
    replaceFile(job.job_id, USAGE_SUFFIX, { format: 1, attempt: job.attempt, finished_at: job.finished_at, model_usage });
  }

  function replaceJob(job: StoredJob): void {
    const { plain, added } = apart(job);
    if (added) replaceFile(job.job_id, ADDED_SUFFIX, added);
    replaceFile(job.job_id, '.json', { format: 1, ...plain });
  }

  /** Writes a file of this job in one step, so that a crash leaves the old content or the new. */
  function replaceFile(jobId: string, suffix: string, content: object): void {
    const target = path.join(dir, `${jobId}${suffix}`);
    const temp = path.join(dir, `.${jobId}.${tempTag}.tmp`);
    const data = JSON.stringify(content);
    try {
      const fd = fs.openSync(temp, 'w', 0o600);
      let written = false;
      try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
        written = true;
      } finally {
        try {
          fs.closeSync(fd);
        } catch (err) {
          // A write or sync error came first and says more about what is wrong.
          if (written) throw err;
        }
      }
      fs.renameSync(temp, target);
    } catch (err) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // The next save of this job writes to the same name, and the next start removes it.
        logger?.warn('job store: could not remove the temp file of a failed save');
      }
      throw err;
    }
  }

  /** Best effort: removes the file of a new job whose save was uncertain. */
  function removeUnacknowledged(jobId: string): void {
    try {
      fs.unlinkSync(path.join(dir, `${jobId}.json`));
      if (!syncDirectory(dir)) return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      logger?.warn(`job store: job ${jobId} was not acknowledged, but its file could not be removed for certain, so a restart may run it`);
    }
  }

  return {
    list: memory.list,
    get: memory.get,
    getByIdempotencyKey: memory.getByIdempotencyKey,
    countQueuedBefore: memory.countQueuedBefore,
    nextSeq: () => Math.max(memory.nextSeq(), seqFloor + 1),
    save: (job) => {
      assertJobId(job.job_id);
      if (job.seq > seqFloor) seqFloor = job.seq;
      const isNew = memory.get(job.job_id) === null;
      try {
        saveJob(job);
      } catch (err) {
        // A new job that is not acknowledged must not be run by the next start, so its file goes
        // again. An update keeps its file: the caller retries, and either record is valid to load.
        if (isNew && err instanceof UncertainWriteError) removeUnacknowledged(job.job_id);
        throw err;
      }
      memory.save(job);
    },
  };
}
