/**
 * Job contract, version 1: the only interface between the website and the lab.
 *
 * The website (trusted server) sends a JobRequest. The lab answers with JobAccepted and,
 * when polled, JobStatus. Nothing in a request can choose a command, a mount, a network
 * or a host path: the lab resolves `snapshot_id` inside its own snapshot directory and
 * only runs checks that are on its own allowlist.
 *
 * Rules that both sides rely on:
 *  - Duplicate submission: the same `idempotency_key` with the same body returns the same
 *    job (`duplicate: true`). The same key with a different body is rejected
 *    (`idempotency_conflict`).
 *  - Worker interruption: a job found `running` when the worker starts is queued again
 *    with `attempt + 1`. After `max_attempts` it becomes `failed` with
 *    `failure.code = "worker_interrupted"`. It never becomes `complete` without results.
 *  - Cancelling: a waiting job ends at once. A running one is stopped first, and is `running` until
 *    it has. Either way it ends as `failed` with `failure.code = "cancelled"` and no results. A job
 *    that is over stays as it ended.
 *  - A `failed` job carries no pass. Skipped, unsupported and error outcomes are never
 *    passes either, and each must say why in `reason`.
 *  - Source review can only say `flagged` or `nothing_flagged`. Only an assertion can
 *    `pass` or `fail`.
 *  - Evidence is sanitized by the lab before it leaves: no cookie values, tokens,
 *    passwords or request bodies. `redactions` lists what was removed.
 */
import { z } from 'zod';

export const CONTRACT_VERSION = '1' as const;

// ---------------------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------------------

export const checkRefSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{2,48}$/),
  version: z.string().regex(/^[0-9]{1,4}$/),
});
export type CheckRef = z.infer<typeof checkRefSchema>;

export function checkRefKey(ref: CheckRef): string {
  return `${ref.id}@${ref.version}`;
}

export const MODES = ['fixture', 'live'] as const;
export type Mode = (typeof MODES)[number];

export const JOB_STATES = ['queued', 'running', 'complete', 'failed'] as const;
export type JobState = (typeof JOB_STATES)[number];

export function isTerminalState(state: JobState): boolean {
  return state === 'complete' || state === 'failed';
}

export const CHECK_KINDS = ['assertion', 'source_review'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

/**
 * assertion      -> pass | fail
 * source_review  -> flagged | nothing_flagged
 * either         -> skipped | unsupported | error   (none of these is a pass)
 */
export const CHECK_OUTCOMES = ['pass', 'fail', 'flagged', 'nothing_flagged', 'skipped', 'unsupported', 'error'] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

/** Outcomes that mean "the check did not produce a verdict". */
export const NON_VERDICT_OUTCOMES: readonly CheckOutcome[] = ['skipped', 'unsupported', 'error'];

export const OBSERVATION_STATUSES = ['violated', 'satisfied', 'suspected'] as const;
export type ObservationStatus = (typeof OBSERVATION_STATUSES)[number];

export const SEVERITIES = ['info', 'low', 'medium', 'high'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const FAILURE_CODES = [
  'worker_interrupted',
  'snapshot_missing',
  'snapshot_invalid',
  'runtime_unavailable',
  'timeout',
  'cancelled',
  'internal',
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

export const RUNNER_KINDS = ['fixture', 'docker'] as const;
export type RunnerKind = (typeof RUNNER_KINDS)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);

// ---------------------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------------------

/** At most this many findings of earlier reviews are named in one request. */
export const MAX_EARLIER_FINDINGS = 200;

/** The key of a finding within its check: see observationSchema. */
const findingKeySchema = z.string().regex(/^[A-Za-z0-9_.:\/-]{1,120}$/);

/** A line as a review flagged it. Stored from its result, so the text has been through the redactor. */
export const flaggedLineSchema = z.strictObject({
  path: z.string().min(1).max(400),
  line: z.number().int().min(1),
  /** The flagged line as stored: with markers where something was removed, and "..." at the end when it was cut. */
  excerpt: z.string().min(1).max(300),
  /** The fingerprint that the lab gave the line. Absent for findings from before there was one. */
  line_id: z.string().regex(/^[0-9a-f]{8}\.[0-9a-f]{32}$/).optional(),
  /** How many lines of other files read exactly the same when it was flagged. */
  copies: z.number().int().min(1).optional(),
  /** Present when the line had a secret in it: with another secret it is still the line that was flagged. */
  secret: z.literal(true).optional(),
});
export type FlaggedLineV1 = z.infer<typeof flaggedLineSchema>;

/** At most this many other lines are named for one finding. */
export const MAX_OTHER_LINES = 8;

/**
 * A finding of the model source review that an earlier run stored. A model that does not mention a
 * problem has not said that it is gone, so the website names the findings it knows and the lab
 * answers for each of them (`earlier` in the coverage).
 */
export const earlierFindingSchema = flaggedLineSchema.extend({
  key: findingKeySchema,
  title: z.string().min(1).max(200),
  severity: z.enum(SEVERITIES),
  /**
   * The other lines that reviews flagged this finding on, newest first: it was moved, or it is another
   * line on another branch. After them come lines that read like its own and were flagged for another
   * finding, where it is not known which of the two was moved there. An answer that the problem is
   * gone is about all of them.
   */
  other_lines: z.array(flaggedLineSchema).min(1).max(MAX_OTHER_LINES).optional(),
  /** The stored suggestion, perhaps shortened, to be repeated when the model says that the problem is still there. */
  remediation: z.string().min(1).max(300).optional(),
  /** Present when the finding is resolved: the model is not asked about it, but a report of the same problem is this finding again. */
  resolved: z.literal(true).optional(),
});
export type EarlierFindingV1 = z.infer<typeof earlierFindingSchema>;

export const jobRequestSchema = z.strictObject({
  contract_version: z.literal(CONTRACT_VERSION),
  /** Chosen by the website. Stable for one "start review" action. */
  idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{16,80}$/),
  mode: z.enum(MODES),
  /** Opaque references the server derived from the signed-in account. Never user input. */
  subject: z.strictObject({
    user_ref: z.string().regex(/^usr_[0-9a-z]{8,40}$/),
    project_ref: z.string().regex(/^prj_[0-9a-z]{8,40}$/),
  }),
  source: z.strictObject({
    /** For display in the report only. The lab never fetches from it. */
    repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
    commit_sha: z.string().regex(/^[0-9a-f]{40}$/),
    /** sha256 of the prepared snapshot. Resolved by the lab inside its own directory. */
    snapshot_id: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  checks: z
    .array(checkRefSchema)
    .min(1)
    .max(16)
    .refine((list) => new Set(list.map(checkRefKey)).size === list.length, 'checks must be unique'),
  /**
   * For the model source review: the findings it should answer for. Absent when there are none, or that
   * check is not requested. A worker from before this field refuses a request that carries it, so it
   * is only sent to one that says it can read it (see ADDED_REQUEST_FIELDS).
   */
  earlier_findings: z.array(earlierFindingSchema).min(1).max(MAX_EARLIER_FINDINGS).optional(),
  submitted_at: isoDate,
});
export type JobRequestV1 = z.infer<typeof jobRequestSchema>;

// ---------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.string().max(4000), z.number(), z.boolean(), z.null(), z.array(jsonValueSchema).max(200), z.record(z.string().max(100), jsonValueSchema)]),
);

export const locationSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('scenario'),
    /** Scenario id and version, e.g. "synthetic-sign-in@1". */
    scenario: z.string().max(100),
    step: z.string().max(100).nullable(),
  }),
  z.strictObject({
    type: z.literal('source'),
    path: z.string().max(400),
    line_start: z.number().int().min(1),
    line_end: z.number().int().min(1).nullable(),
  }),
]);
export type Location = z.infer<typeof locationSchema>;

export const EVIDENCE_TYPES = ['http_exchange', 'response_header', 'source_excerpt', 'process_log', 'note'] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

export const evidenceSchema = z.strictObject({
  type: z.enum(EVIDENCE_TYPES),
  summary: z.string().min(1).max(500),
  /** Already sanitized. Small, JSON only. */
  data: z.record(z.string().max(100), jsonValueSchema),
  /** Human-readable list of what was removed, e.g. "cookie value (43 characters)". */
  redactions: z.array(z.string().max(200)).max(20),
});
export type EvidenceV1 = z.infer<typeof evidenceSchema>;

export const observationSchema = z.strictObject({
  /**
   * Stable within one check, across commits. The website identifies "the same finding"
   * by (project, check id, key).
   */
  key: findingKeySchema,
  title: z.string().min(1).max(200),
  status: z.enum(OBSERVATION_STATUSES),
  severity: z.enum(SEVERITIES),
  expected: z.string().min(1).max(1000),
  observed: z.string().min(1).max(1000),
  location: locationSchema,
  remediation: z.string().max(2000).nullable(),
  evidence: z.array(evidenceSchema).max(10),
});
export type ObservationV1 = z.infer<typeof observationSchema>;

/**
 * What became of a finding that the request named (`earlier_findings`) and the review did not report:
 *  - `line_gone`: the flagged line is not in its file any more, and was not moved to another file that was read;
 *  - `line_present`: it is still there, and nothing says that the problem is gone;
 *  - `resolved`: it is still there, and the model, asked about it, pointed to the code that takes care
 *    of the problem, which was found in the source.
 * When the model answers that the problem is still there, the review reports it.
 */
export const EARLIER_STATES = ['line_gone', 'line_present', 'resolved'] as const;
export const earlierAnswerSchema = z
  .strictObject({
    key: findingKeySchema,
    state: z.enum(EARLIER_STATES),
    /** The model's words for "resolved", redacted, and the place it pointed to. Null for the other states. */
    reason: z.string().min(1).max(300).nullable(),
  })
  .refine((answer) => (answer.state === 'resolved') === (answer.reason !== null), 'only "resolved" has a reason, and it needs one');
export type EarlierAnswerV1 = z.infer<typeof earlierAnswerSchema>;

export const sourceCoverageSchema = z.strictObject({
  /** True only when every in-scope file was read in full and no cap cut the review or its report. */
  complete: z.boolean(),
  /** When not complete: in-scope files that were not reviewed, or only reviewed in part. */
  unreviewed_paths: z.array(z.string().min(1).max(500)).max(200),
  /**
   * True when the list above is itself cut short, or the gap is not tied to particular files
   * (a report cap was reached, a model reply was cut off). Then no absence proves anything.
   */
  indeterminate: z.boolean(),
  /** One entry for each finding of the request that the review can say something about and did not report. */
  earlier: z.array(earlierAnswerSchema).max(MAX_EARLIER_FINDINGS).optional(),
});
export type SourceCoverageV1 = z.infer<typeof sourceCoverageSchema>;

export const checkResultSchema = z
  .strictObject({
    check: checkRefSchema,
    kind: z.enum(CHECK_KINDS),
    outcome: z.enum(CHECK_OUTCOMES),
    summary: z.string().min(1).max(1000),
    /** Required when the outcome is skipped, unsupported or error. */
    reason: z.string().min(1).max(1000).nullable(),
    observations: z.array(observationSchema).max(50),
    duration_ms: z.number().int().min(0),
    /**
     * How much of the source a source review's verdict covers. A key that is absent from
     * the observations only says "no longer flagged" when the file it was seen in was
     * actually reviewed, and, for the model source review, when `earlier` says so too. Absent on
     * assertions and on results written before this field existed: treat an absent value as
     * unknown coverage, never as complete.
     */
    coverage: sourceCoverageSchema.optional(),
  })
  .superRefine((result, ctx) => {
    const problem = checkResultProblem(result);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });
export type CheckResultV1 = z.infer<typeof checkResultSchema>;

/** Returns a description of what is inconsistent in a check result, or null if it is sound. */
export function checkResultProblem(result: {
  kind: CheckKind;
  outcome: CheckOutcome;
  reason: string | null;
  observations: ReadonlyArray<{ status: ObservationStatus; key: string }>;
}): string | null {
  const { kind, outcome, observations } = result;
  const statuses = observations.map((o) => o.status);
  const keys = observations.map((o) => o.key);
  if (new Set(keys).size !== keys.length) return 'observation keys must be unique within a check';
  if (NON_VERDICT_OUTCOMES.includes(outcome)) {
    if (!result.reason) return `outcome "${outcome}" needs a reason`;
    if (observations.length > 0) return `outcome "${outcome}" cannot carry observations`;
    return null;
  }
  if (kind === 'assertion') {
    if (outcome !== 'pass' && outcome !== 'fail') return `an assertion cannot have outcome "${outcome}"`;
    if (observations.length === 0) return 'an assertion verdict needs at least one observation';
    if (statuses.includes('suspected')) return 'an assertion cannot carry a "suspected" observation';
    if (outcome === 'pass' && statuses.some((s) => s !== 'satisfied')) return 'a pass requires every observation to be satisfied';
    if (outcome === 'fail' && !statuses.includes('violated')) return 'a fail requires at least one violated observation';
    return null;
  }
  // source_review
  if (outcome !== 'flagged' && outcome !== 'nothing_flagged') return `a source review cannot have outcome "${outcome}"`;
  if (outcome === 'flagged' && (observations.length === 0 || statuses.some((s) => s !== 'suspected'))) {
    return 'a flagged source review needs observations, all of them "suspected"';
  }
  if (outcome === 'nothing_flagged' && observations.length > 0) return '"nothing_flagged" cannot carry observations';
  return null;
}

// ---------------------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------------------

export const jobAcceptedSchema = z.strictObject({
  contract_version: z.literal(CONTRACT_VERSION),
  job_id: z.string().regex(/^job_[0-9a-z]{8,40}$/),
  state: z.enum(JOB_STATES),
  /** True when this idempotency key had already been accepted. */
  duplicate: z.boolean(),
});
export type JobAcceptedV1 = z.infer<typeof jobAcceptedSchema>;

export const jobProgressSchema = z.strictObject({
  phase: z.string().max(100),
  checks_done: z.number().int().min(0),
  checks_total: z.number().int().min(0),
});
export type JobProgress = z.infer<typeof jobProgressSchema>;

export const MODEL_NAME_MAX = 200;
const count = z.number().int().min(0);

/**
 * What a job asked of one model, by the model server's own counts. The sums cover the calls that
 * were answered. A call that failed or was cancelled is in none of the numbers.
 */
export const modelUsageSchema = z.strictObject({
  /** The model name the lab is configured with and sends in its requests. */
  model: z.string().min(1).max(MODEL_NAME_MAX),
  /** Null when the lab's configuration does not say how large this model's context window is. */
  context_tokens: count.nullable(),
  calls: count,
  /** Answered calls whose reply carried no counts: the sums do not include them. */
  calls_without_usage: count,
  input_tokens: count,
  output_tokens: count,
  total_tokens: count,
  /** Part of input_tokens. Null when the model server never reported it. */
  cached_input_tokens: count.nullable(),
  /** Part of output_tokens. Null when the model server never reported it. */
  reasoning_tokens: count.nullable(),
  largest_prompt_tokens: count,
  /** A call that has no answer yet. Its size is the lab's estimate. Only while the job runs. */
  in_flight: z.strictObject({ prompt_tokens_estimate: count, started_at: isoDate }).nullable(),
});
export type ModelUsageV1 = z.infer<typeof modelUsageSchema>;
export const modelUsageListSchema = z.array(modelUsageSchema).max(16);

export const jobFailureSchema = z.strictObject({
  code: z.enum(FAILURE_CODES),
  message: z.string().max(1000),
});
export type JobFailureInfo = z.infer<typeof jobFailureSchema>;
export const CANCELLED_MESSAGE = 'The review was cancelled before it finished, so it has no results.';

export const jobStatusSchema = z
  .strictObject({
    contract_version: z.literal(CONTRACT_VERSION),
    job_id: z.string().regex(/^job_[0-9a-z]{8,40}$/),
    idempotency_key: z.string(),
    mode: z.enum(MODES),
    state: z.enum(JOB_STATES),
    /** Starts at 1. Goes up when the job is queued again after a worker interruption. */
    attempt: z.number().int().min(1),
    max_attempts: z.number().int().min(1),
    source: jobRequestSchema.shape.source,
    checks_requested: z.array(checkRefSchema),
    progress: jobProgressSchema,
    /** One entry per requested check, in request order, when state is "complete". Otherwise null. */
    results: z.array(checkResultSchema).nullable(),
    /** Set when state is "failed". Otherwise null. */
    failure: jobFailureSchema.nullable(),
    accepted_at: isoDate,
    started_at: isoDate.nullable(),
    finished_at: isoDate.nullable(),
    lab: z.strictObject({
      worker_id: z.string().max(100),
      runner: z.enum(RUNNER_KINDS),
    }),
    /**
     * One entry per model this attempt of the job has asked so far; empty when it asked none.
     * Absent when the lab has nothing to report: the job is queued, an interrupted attempt lost
     * its counts, or the worker is from before this field existed.
     */
    model_usage: modelUsageListSchema.optional(),
    /**
     * How many jobs come before this one, the running one included. Only while it is queued, and
     * absent from a worker from before this field existed.
     */
    jobs_ahead: z.number().int().min(0).optional(),
  })
  .superRefine((status, ctx) => {
    if (status.state === 'complete') {
      if (!status.results) return ctx.addIssue({ code: 'custom', message: 'a complete job needs results' });
      const want = status.checks_requested.map(checkRefKey).join(',');
      const got = status.results.map((r) => checkRefKey(r.check)).join(',');
      if (want !== got) ctx.addIssue({ code: 'custom', message: 'results must match checks_requested, in order' });
      if (status.failure) ctx.addIssue({ code: 'custom', message: 'a complete job cannot carry a failure' });
    } else {
      if (status.results) ctx.addIssue({ code: 'custom', message: 'only a complete job carries results' });
      if (status.state === 'failed' && !status.failure) ctx.addIssue({ code: 'custom', message: 'a failed job needs a failure' });
      if (status.state !== 'failed' && status.failure) ctx.addIssue({ code: 'custom', message: 'only a failed job carries a failure' });
    }
  });
export type JobStatusV1 = z.infer<typeof jobStatusSchema>;

/**
 * Status, result and health fields added after version 1 was first deployed. Every schema here is strict, so a
 * website from before a field existed refuses the whole status that carries it. The website
 * therefore names the added fields it can read in this request header, and the worker leaves
 * out the ones it was not told about. An older worker ignores the header, so a reader must
 * also accept an answer without them. A new optional field belongs in one of these lists: the
 * first for a field of a check result, the second for a field of the status itself, and
 * ADDED_HEALTH_FIELDS for one of the health. The header names all kinds together, so a name must
 * be in one list only.
 */
export const RESULT_FIELDS_HEADER = 'x-lab-result-fields';
export const ADDED_RESULT_FIELDS = ['coverage'] as const satisfies ReadonlyArray<keyof CheckResultV1>;
export const ADDED_STATUS_FIELDS = ['model_usage', 'jobs_ahead'] as const satisfies ReadonlyArray<keyof JobStatusV1>;

function namedFields(accepted: unknown): Set<string> {
  return new Set(typeof accepted === 'string' ? accepted.split(',').map((name) => name.trim().toLowerCase()) : []);
}

/** The status as the reader that sent `accepted` (the header's value, if any) can parse it. */
export function statusForReader(status: JobStatusV1, accepted: unknown): JobStatusV1 {
  const readable = namedFields(accepted);
  const answer = { ...status };
  for (const field of ADDED_STATUS_FIELDS) if (!readable.has(field)) delete answer[field];
  // The failure code `cancelled` came with `jobs_ahead`. A website from before it would refuse the status.
  if (!readable.has('jobs_ahead') && answer.failure?.code === 'cancelled') answer.failure = { ...answer.failure, code: 'internal' };
  const withheld = ADDED_RESULT_FIELDS.filter((field) => !readable.has(field));
  if (!status.results || withheld.length === 0) return answer;
  answer.results = status.results.map((result) => {
    const copy = { ...result };
    for (const field of withheld) delete copy[field];
    return copy;
  });
  return answer;
}

/**
 * Request fields added after version 1 was first deployed, for the other direction: the worker
 * names the ones it can read in its health (`request_fields`), and the website leaves out any that
 * is not named there. A worker from before that names none.
 */
export const ADDED_REQUEST_FIELDS = ['earlier_findings'] as const satisfies ReadonlyArray<keyof JobRequestV1>;
export type AddedRequestField = (typeof ADDED_REQUEST_FIELDS)[number];

/** Error body the lab returns with a 4xx/5xx status. */
export const LAB_ERROR_CODES = [
  'invalid_request',
  'unsupported_contract_version',
  'check_not_allowed',
  'mode_not_supported',
  'idempotency_conflict',
  'unauthorized',
  'not_found',
  'internal',
] as const;
export type LabErrorCode = (typeof LAB_ERROR_CODES)[number];

export const labErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.enum(LAB_ERROR_CODES),
    message: z.string().max(1000),
  }),
});
export type LabErrorBody = z.infer<typeof labErrorSchema>;

/** GET /v1/health */
export const labHealthSchema = z.strictObject({
  contract_version: z.literal(CONTRACT_VERSION),
  ok: z.boolean(),
  worker_id: z.string().max(100),
  runner: z.enum(RUNNER_KINDS),
  /** Checks this lab will accept. */
  checks: z.array(checkRefSchema),
  queued: z.number().int().min(0),
  running: z.number().int().min(0),
  detail: z.string().max(500).nullable(),
  /** The added request fields this lab can read (see ADDED_REQUEST_FIELDS). Absent from a worker from before this field existed. */
  request_fields: z.array(z.string().max(100)).max(50).optional(),
});
export type LabHealthV1 = z.infer<typeof labHealthSchema>;

export const ADDED_HEALTH_FIELDS = ['request_fields'] as const satisfies ReadonlyArray<keyof LabHealthV1>;
/** The value of RESULT_FIELDS_HEADER: every added field this version can read. */
export const READABLE_ADDED_FIELDS = [...ADDED_RESULT_FIELDS, ...ADDED_STATUS_FIELDS, ...ADDED_HEALTH_FIELDS].join(',');

/** The health as the reader that sent `accepted` (the value of RESULT_FIELDS_HEADER, if any) can parse it. */
export function healthForReader(health: LabHealthV1, accepted: unknown): LabHealthV1 {
  const readable = namedFields(accepted);
  const answer = { ...health };
  for (const field of ADDED_HEALTH_FIELDS) if (!readable.has(field)) delete answer[field];
  return answer;
}

/**
 * GET /v1/models: for each check that needs a local model, whether that model could be asked just now.
 *  - `available`: its server answers. That says nothing about how well or how fast the model works;
 *  - `busy`: its server did not answer, while a check that is running waits for a reply of it;
 *  - `unavailable`: its server did not answer, or refused the question;
 *  - `not_configured`: the lab has no model for this check.
 * Not strict, so that a later worker can say more. A worker from before this route answers 404: then
 * nothing is known, and the same goes for a check that is not listed.
 *
 * `installs_packages` says whether the worker starts apps with dependencies. Left out: it does not say.
 */
export const MODEL_STATES = ['available', 'busy', 'unavailable', 'not_configured'] as const;
export type ModelState = (typeof MODEL_STATES)[number];
export const labModelsSchema = z.object({
  contract_version: z.literal(CONTRACT_VERSION),
  checks: z.array(z.object({ check: checkRefSchema, state: z.enum(MODEL_STATES) })).max(50),
  installs_packages: z.boolean().optional(),
});
export type LabModelsV1 = z.infer<typeof labModelsSchema>;

/**
 * HTTP binding (worker service):
 *   GET  /v1/health            -> 200 LabHealthV1
 *   GET  /v1/models            -> 200 LabModelsV1
 *   POST /v1/jobs              -> 202 JobAcceptedV1 (new) or 200 JobAcceptedV1 (duplicate)
 *   GET  /v1/jobs/:job_id      -> 200 JobStatusV1 | 404 LabErrorBody
 *   POST /v1/jobs/:job_id/cancel -> 200 JobStatusV1 | 404 LabErrorBody (also from a worker from before
 *                                 this route existed). No body. Safe to repeat.
 * Every request carries `Authorization: Bearer <shared secret>`. Errors use LabErrorBody.
 * A request that is answered with a status or the health may carry RESULT_FIELDS_HEADER; without it the
 * answer holds only the fields version 1 started with.
 */
export const LAB_ROUTES = {
  health: '/v1/health',
  models: '/v1/models',
  jobs: '/v1/jobs',
  job: (jobId: string) => `/v1/jobs/${encodeURIComponent(jobId)}`,
  cancel: (jobId: string) => `/v1/jobs/${encodeURIComponent(jobId)}/cancel`,
} as const;
