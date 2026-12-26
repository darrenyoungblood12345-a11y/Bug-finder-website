/**
 * Boundaries inside the lab. The engine (job states, persistence, HTTP) knows nothing
 * about how a check is run; an executor knows nothing about queues or HTTP.
 */
import type {
  CheckRef,
  CheckResultV1,
  EarlierFindingV1,
  FailureCode,
  JobAcceptedV1,
  JobProgress,
  JobRequestV1,
  JobStatusV1,
  LabErrorCode,
  LabHealthV1,
  LabModelsV1,
  Mode,
  ModelUsageV1,
  RunnerKind,
} from './contract.ts';
import type { ModelMeter } from './model-meter.ts';

/** Thrown by an executor when the whole job cannot run. The engine turns it into state "failed". */
export class JobFailure extends Error {
  readonly code: FailureCode;
  constructor(code: FailureCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'JobFailure';
    this.code = code;
  }
}

/** Thrown by the engine when a submission is refused. The HTTP layer turns it into a LabErrorBody. */
export class LabContractError extends Error {
  readonly code: LabErrorCode;
  constructor(code: LabErrorCode, message: string) {
    super(message);
    this.name = 'LabContractError';
    this.code = code;
  }
}

export interface ExecutionContext {
  /** Aborted when the engine stops, or the job times out or is cancelled. Executors must clean up and reject. */
  signal: AbortSignal;
  onProgress(progress: JobProgress): void;
  /** Milliseconds until the engine ends the job. Absent: no limit is known. */
  timeLeftMs?(): number;
  /**
   * Hands over the finished result of one check, by its place in the request, as soon as there is
   * one. Should the job run out of time after that, the engine still has it.
   */
  onResult?(index: number, result: CheckResultV1): void;
  /** The whole list each time, empty when no model was asked yet. Never called: nothing is known. */
  onModelUsage?(usage: ModelUsageV1[]): void;
}

export interface JobExecutor {
  readonly runner: RunnerKind;
  /** Modes this executor accepts. The fixture executor accepts only "fixture", the Docker one only "live". */
  readonly modes: readonly Mode[];
  /** The allowlist. Anything else is refused at submission with `check_not_allowed`. */
  supportedChecks(): CheckRef[];
  /**
   * Runs every requested check and returns one result per check, in request order.
   * A check that cannot produce a verdict returns skipped/unsupported/error with a reason;
   * it does not throw. Throw JobFailure only when the job as a whole cannot run
   * (snapshot missing, runtime unavailable). Always cleans up what it started.
   */
  execute(job: JobRequestV1, ctx: ExecutionContext): Promise<CheckResultV1[]>;
  /**
   * Whether the executor can safely take another job. An executor that could not confirm
   * its own cleanup (a container that may still be running, a runtime that stopped
   * answering) reports `ok: false` with a short reason; the engine then reports the worker
   * as not ready and starts no new job until this is ok again. Optional: an executor
   * without it is always ready.
   */
  readiness?(): { ok: boolean; detail: string | null };
  /** Asks the server of each model a check needs whether it is there. A check about which nothing can be said is left out. */
  modelStates?(): Promise<LabModelsV1['checks']>;
  /** Whether apps with dependencies are started. Left out: it is not known. */
  installsPackages?: boolean;
}

export interface LabEngine {
  /** Loads persisted jobs, re-queues or fails interrupted ones, and starts processing. */
  start(): void;
  /** Stops taking work and aborts the running job WITHOUT marking it finished (as a crash would). */
  stop(): Promise<void>;
  health(): LabHealthV1;
  /** Whether the models the checks need could be asked just now, and whether packages are installed. Never rejects. */
  models(): Promise<LabModelsV1>;
  /** Validates and accepts a job. Throws LabContractError. */
  submit(body: unknown): JobAcceptedV1;
  status(jobId: string): JobStatusV1 | null;
  /**
   * Ends a queued job at once, or tells a running one to stop, and returns its status: `running`
   * until it has stopped. Changes nothing about a job that is over. Null for an unknown job.
   */
  cancel(jobId: string): JobStatusV1 | null;
  /** Resolves when nothing is queued or running. For tests. */
  idle(): Promise<void>;
}

/** One text file from a snapshot, as given to source checks. */
export interface SourceFile {
  /** Path relative to the repository root, with forward slashes. */
  path: string;
  content: string;
}

export interface SourceReviewInput {
  check: CheckRef;
  files: SourceFile[];
  /** Files left out before the review (binary, too large, lock files), so the result can say so. */
  omitted: Array<{ path: string; reason: string }>;
  /** The project it is for: a line has another fingerprint in every project. */
  project?: string;
  /** Findings of earlier runs that the review should answer for (see the job contract). */
  earlier?: readonly EarlierFindingV1[];
  signal: AbortSignal;
  /** Counts the model calls of the job this review belongs to. */
  meter?: ModelMeter;
}

/**
 * Runs the model source review and returns a finished check result
 * (flagged / nothing_flagged / error). Provided by src/assistant, injected into executors.
 */
export type SourceReviewer = ((input: SourceReviewInput) => Promise<CheckResultV1>) & {
  /** Whether the server of its model answers. Never rejects. */
  available?(): Promise<boolean>;
};
