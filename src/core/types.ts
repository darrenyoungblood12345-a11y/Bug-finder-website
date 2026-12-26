/**
 * Records the website keeps. These are the authoritative history: the assistant and the
 * report pages read from them, never from a model's recollection.
 *
 * Every timestamp is an ISO-8601 UTC string (`2026-12-19T12:00:00.000Z`).
 */
import type {
  CheckKind,
  CheckOutcome,
  CheckRef,
  EvidenceType,
  JobProgress,
  JsonValue,
  Location,
  Mode,
  ObservationStatus,
  RunnerKind,
  Severity,
  SourceCoverageV1,
} from '../lab/contract.ts';

export type { CheckKind, CheckOutcome, CheckRef, EvidenceType, JsonValue, Location, Mode, ObservationStatus, RunnerKind, Severity };

// ---------------------------------------------------------------------------------------
// People and sessions
// ---------------------------------------------------------------------------------------

export interface User {
  id: string; // usr_…
  /** Null for the built-in fixture users. */
  githubUserId: number | null;
  login: string;
  displayName: string;
  isFixture: boolean;
  createdAt: string;
}

export interface Session {
  /** sha256 (hex) of the cookie token. The token itself is never stored. */
  tokenHash: string;
  userId: string;
  csrfToken: string;
  createdAt: string;
  expiresAt: string;
}

/** GitHub user-to-server token, encrypted at rest. Only the GitHub adapter decrypts it. */
export interface StoredGitHubToken {
  userId: string;
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
  updatedAt: string;
}

// ---------------------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------------------

export type AccessState = 'ok' | 'revoked' | 'unknown';

export interface Project {
  id: string; // prj_…
  userId: string;
  mode: Mode;
  repoId: number;
  repoFullName: string; // owner/name
  installationId: number | null;
  defaultBranch: string;
  /** Result of the latest access check against GitHub. */
  accessState: AccessState;
  accessCheckedAt: string | null;
  createdAt: string;
}

// ---------------------------------------------------------------------------------------
// Runs and what they observed
// ---------------------------------------------------------------------------------------

export type RunState = 'queued' | 'running' | 'complete' | 'failed';

/** How the commit of a run relates to another commit: is it newer, older, the same, or unrelated? */
export type CommitRelation = 'identical' | 'ahead' | 'behind' | 'diverged' | 'unknown';

export interface Run {
  id: string; // run_…
  projectId: string;
  userId: string;
  mode: Mode;
  commitSha: string;
  commitSummary: string;
  commitCommittedAt: string | null;
  checksRequested: CheckRef[];
  idempotencyKey: string;
  snapshotId: string;
  labJobId: string | null;
  state: RunState;
  attempt: number;
  progress: JobProgress | null;
  failure: { code: string; message: string } | null;
  /**
   * For each earlier commit this project has runs for: how THIS run's commit relates to it.
   * `ahead` means this commit is a descendant of that one (it is newer).
   * Worked out once, when the run is created, because it needs GitHub.
   */
  commitRelations: Record<string, CommitRelation>;
  labRunner: RunnerKind | null;
  labWorkerId: string | null;
  /** Set while the lab cannot be reached for this run. Cleared on the next successful poll. */
  labUnreachableSince: string | null;
  /**
   * Set while the lab answers, but says that it does not know the job it took (an older version of
   * it runs, or its job records are not in place). The run waits for a limited time: see
   * src/reviews/lab-wait.ts. Null or absent while the lab knows the job.
   */
  labJobMissingSince?: string | null;
  /** Set once the user has cancelled the review. It is over only when `state` says so: the lab has to stop its job first. */
  cancelRequestedAt?: string | null;
  /** While the run is queued: how many jobs the lab does before it, as the lab last said. Null or absent when that is not known. */
  jobsAhead?: number | null;
  /** True once findings have been updated from this run's results (exactly once per run). */
  reconciled: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /**
   * What the review's latest attempt asked of each model, one entry per model. Empty when the
   * lab reported that no model was asked. Null or absent when the lab reported nothing (an older
   * worker, a run from before this was recorded, or a job that has not started).
   */
  modelUsage?: ModelUsage[] | null;
}

/**
 * Token counts of one model over one review, as the model server reported them. The sums cover
 * finished calls only; a call that is still running shows in `inFlight` with an estimate.
 */
export interface ModelUsage {
  /** The name the lab is configured with, which it sends in its requests. */
  model: string;
  /** Size of the model's context window as configured. Null when not known. */
  contextTokens: number | null;
  /** Model calls that were answered, with or without usage numbers. Failed calls are not counted. */
  calls: number;
  /** Finished calls whose reply carried no usage numbers: their tokens are not in the sums. */
  callsWithoutUsage: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Only when the server reports them; null otherwise (never guessed). */
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  /** The largest single prompt among finished calls: what "context window used" is measured against. */
  largestPromptTokens: number;
  /** A call that is running now. Its prompt size is an estimate until the reply arrives. */
  inFlight: { promptTokensEstimate: number; startedAt: string } | null;
}

/** Where the tokens of an answered question were spent: the user's personal agent, or the assistant of one project. */
export type TokenSource = 'personal_agent' | 'assistant';

/**
 * Token counts added up over answered model calls. A call whose reply came without counts is in
 * `calls` and in `callsWithoutCounts`, and adds nothing to the three sums.
 */
export interface TokenSum {
  calls: number;
  callsWithoutCounts: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface CheckResultRecord {
  id: string; // chk_…
  runId: string;
  projectId: string;
  checkId: string;
  checkVersion: string;
  kind: CheckKind;
  outcome: CheckOutcome;
  summary: string;
  reason: string | null;
  durationMs: number;
  position: number;
  /**
   * What a source review read, as the lab reported it. Null when it reported none (and for
   * results stored before coverage existed): then an absent observation proves nothing.
   */
  coverage?: SourceCoverageV1 | null;
}

export interface ObservationRecord {
  id: string; // obs_…
  checkResultId: string;
  runId: string;
  projectId: string;
  key: string;
  title: string;
  status: ObservationStatus;
  severity: Severity;
  expected: string;
  observed: string;
  location: Location;
  remediation: string | null;
  position: number;
}

export interface EvidenceRecord {
  id: string; // evd_…
  observationId: string;
  checkResultId: string;
  runId: string;
  projectId: string;
  type: EvidenceType;
  summary: string;
  data: Record<string, JsonValue>;
  redactions: string[];
  position: number;
}

export interface ObservationWithEvidence extends ObservationRecord {
  evidence: EvidenceRecord[];
}

export interface CheckResultWithObservations extends CheckResultRecord {
  observations: ObservationWithEvidence[];
}

export interface RunReport {
  run: Run;
  project: Project;
  checks: CheckResultWithObservations[];
}

// ---------------------------------------------------------------------------------------
// Findings: one per (project, check, observation key), with a history of events
// ---------------------------------------------------------------------------------------

/** A failed assertion was observed by running the app. A source suspicion is something a source check flagged. */
export type FindingKind = 'failed_assertion' | 'source_suspicion';

/**
 * open              - seen and not resolved
 * verification_required - what resolved it was withdrawn, and it was not seen again since
 * verified_fixed    - failed_assertion only: the same check passed on a newer commit
 * no_longer_flagged - source_suspicion only: the same check completed on a newer commit and did not flag it
 */
export type FindingStatus = 'open' | 'verification_required' | 'verified_fixed' | 'no_longer_flagged';

export interface Finding {
  id: string; // fnd_…
  projectId: string;
  checkId: string;
  key: string;
  kind: FindingKind;
  title: string;
  severity: Severity;
  status: FindingStatus;
  firstRunId: string;
  /** Latest run in which the observation was violated/suspected. */
  lastSeenRunId: string;
  lastSeenCommitSha: string;
  /** Run that resolved it, when the finding has a valid resolution. */
  resolvedRunId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Set while its owner has it marked as not a problem. The status does not change with it: that is what the evidence says. */
  dismissal?: FindingDismissal | null;
}

/**
 * Why the owner says that a finding is not a problem:
 * wrong    - the check misread the code or the app
 * outdated - what was flagged is gone; ends by itself when a review of another commit reports it again
 * accepted - it is true, but fine for this app
 */
export type DismissalReason = 'wrong' | 'outdated' | 'accepted';

export interface FindingDismissal {
  reason: DismissalReason;
  /** What the owner wrote with it; empty when nothing. */
  note: string;
  createdAt: string;
}

/** A mark on a finding, with what ended it. Both are null for the one that stands. */
export interface FindingDismissalRecord extends FindingDismissal {
  endedAt: string | null;
  endedBy: 'user' | 'seen_again' | null;
}

export type FindingEventType =
  | 'opened' // first time the observation was violated/suspected
  | 'observed_again' // seen again while open
  | 'verified_fixed' // same check passed on a newer commit
  | 'no_longer_flagged' // same source check completed on a newer commit without flagging it
  | 'reopened' // seen again after being resolved
  | 'verification_withdrawn' // what resolved it was taken back, because the evidence on record does not show it; not a new observation
  | 'not_evaluated' // the check was requested but skipped/unsupported/error, or the run failed: status unchanged
  | 'passed_same_commit' // the check passed on the very commit it failed on: status unchanged
  | 'passed_unrelated_commit'; // the check passed on a commit that is not a descendant: status unchanged

export interface FindingEvent {
  id: string; // fev_…
  findingId: string;
  projectId: string;
  runId: string;
  /** The observation this event is based on, when there is one. */
  observationId: string | null;
  type: FindingEventType;
  detail: string;
  createdAt: string;
}

export interface FindingWithEvents {
  finding: Finding;
  events: FindingEvent[];
  /** Every time its owner marked it as not a problem, oldest first. */
  dismissals?: FindingDismissalRecord[];
}

// ---------------------------------------------------------------------------------------
// Assistant
// ---------------------------------------------------------------------------------------

export interface Citation {
  type: 'run' | 'finding';
  id: string;
}

/**
 * model   - written by the local model, from the records in its prompt
 * agent   - written by the user's own agent for the project, from the records in its prompt
 * records - written by the server straight from the records (no model involved)
 * outage  - the model could not be reached; says so plainly
 * user    - the user's own message
 */
export type AssistantSource = 'model' | 'agent' | 'records' | 'outage' | 'user';

export interface AssistantMessage {
  id: string; // msg_…
  userId: string;
  projectId: string;
  role: 'user' | 'assistant';
  content: string;
  citations: Citation[];
  source: AssistantSource;
  createdAt: string;
  /** Shared by a question and its answers. Null for messages stored before turns existed. */
  turnId?: string | null;
  /** The chat the message is part of. Null only for a message stored without one. */
  chatId: string | null;
}

/**
 * One conversation of a user: with their personal agent (`projectId` null) or with the assistant
 * of one of their projects. Each chat starts clean: only its own earlier exchanges are sent
 * along with a question asked in it.
 */
export interface Chat {
  id: string; // chat_…
  userId: string;
  /** Null for a chat with the personal agent. */
  projectId: string | null;
  title: string;
  createdAt: string;
  /** When the newest message was stored; the time the chat was made while it has none. */
  lastMessageAt: string;
}

/** A chat as a list shows it. */
export interface ChatSummary extends Chat {
  messageCount: number;
  /** For a search: the newest message that contains the text. Missing when only the title does. */
  match?: string;
}

/**
 * One message of a user's conversation with their personal agent. Unlike an AssistantMessage it
 * belongs to the user alone, not to one project: the personal agent talks about all of the
 * user's projects.
 */
export interface PersonalAgentMessage {
  id: string; // msg_…
  userId: string;
  role: 'user' | 'assistant';
  content: string;
  /** Runs and findings of the user's own projects that the content refers to. */
  citations: Citation[];
  source: AssistantSource;
  createdAt: string;
  /** Shared by a question and its answers. */
  turnId: string | null;
  /** The chat the message is part of. Null only for a message stored without one. */
  chatId: string | null;
}

export interface ProjectNote {
  id: string; // note_…
  userId: string;
  projectId: string;
  body: string;
  author: 'user' | 'assistant';
  createdAt: string;
}
