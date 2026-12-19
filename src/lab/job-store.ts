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
} from './contract.ts';
import type { CheckResultV1, JobFailureInfo, JobProgress, JobRequestV1, JobState } from './contract.ts';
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
}

export interface JobStore {
  /** Copies of every job, in acceptance order. */
  list(): StoredJob[];
  get(jobId: string): StoredJob | null;
  getByIdempotencyKey(key: string): StoredJob | null;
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

function clone(job: StoredJob): StoredJob {
  return structuredClone(job);
}

function assertJobId(jobId: string): void {
  if (!isId(jobId, 'job')) throw new Error('invalid job id');
}

/** Temp files written by `writeAtomically`: `.<job_id>.<hex>.tmp`. */
const LEFTOVER_TEMP = /^\.job_[0-9a-z]{8,40}\.[0-9a-f]+\.tmp$/;

/** Makes a rename in `dir` durable. Some platforms cannot fsync a directory; that is ignored. */
function syncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Not supported here (for example Windows); the file itself was already fsynced.
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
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
    save: (job) => {
      assertJobId(job.job_id);
      jobs.set(job.job_id, clone(job));
      if (job.seq > maxSeq) maxSeq = job.seq;
    },
    nextSeq: () => maxSeq + 1,
  };
}

/**
 * One JSON file per job, `<job_id>.json`, written atomically. Existing files are read once,
 * when the store is created; unreadable or inconsistent files are skipped with a warning.
 */
export function createFileJobStore(dir: string, options: { logger?: JobStoreLogger } = {}): JobStore {
  const logger = options.logger;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const memory = createMemoryJobStore();

  for (const name of fs.readdirSync(dir).sort()) {
    if (LEFTOVER_TEMP.test(name)) {
      // A write that never reached its rename (the process stopped mid-save).
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        logger?.warn('job store: could not remove a leftover temp file');
      }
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
      const { format: _format, ...job } = parsed.data;
      memory.save(job);
    } catch {
      logger?.warn(`job store: skipping ${expectedId}: file could not be read`);
    }
  }

  function writeAtomically(job: StoredJob): void {
    const target = path.join(dir, `${job.job_id}.json`);
    const temp = path.join(dir, `.${job.job_id}.${randomBytes(6).toString('hex')}.tmp`);
    const data = JSON.stringify({ format: 1, ...job });
    const fd = fs.openSync(temp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(temp, target);
    } catch (err) {
      fs.rmSync(temp, { force: true });
      throw err;
    }
    syncDirectory(dir);
  }

  return {
    list: memory.list,
    get: memory.get,
    getByIdempotencyKey: memory.getByIdempotencyKey,
    nextSeq: memory.nextSeq,
    save: (job) => {
      assertJobId(job.job_id);
      writeAtomically(job);
      memory.save(job);
    },
  };
}
