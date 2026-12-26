import { z } from 'zod';
import type {
  AccessState,
  AssistantMessage,
  AssistantSource,
  Chat,
  ChatSummary,
  PersonalAgentMessage,
  CheckKind,
  CheckOutcome,
  CheckResultRecord,
  CheckRef,
  Citation,
  CommitRelation,
  EvidenceRecord,
  EvidenceType,
  DismissalReason,
  Finding,
  FindingEvent,
  FindingDismissalRecord,
  FindingEventType,
  FindingKind,
  FindingStatus,
  JsonValue,
  Location,
  Mode,
  ModelUsage,
  ObservationRecord,
  ObservationStatus,
  Project,
  ProjectNote,
  Run,
  RunnerKind,
  RunState,
  Session,
  Severity,
  StoredGitHubToken,
  User,
} from '../core/types.ts';
import type { JobProgress, SourceCoverageV1 } from '../lab/contract.ts';

export interface UserRow {
  id: string;
  github_user_id: number | null;
  login: string;
  display_name: string;
  is_fixture: number;
  created_at: string;
  github_issuer: string | null;
}

export interface SessionRow {
  token_hash: string;
  user_id: string;
  csrf_token: string;
  created_at: string;
  expires_at: string;
}

export interface GitHubTokenRow {
  user_id: string;
  access_token_enc: string;
  refresh_token_enc: string | null;
  access_expires_at: string | null;
  refresh_expires_at: string | null;
  updated_at: string;
}

export interface ProjectRow {
  id: string;
  user_id: string;
  mode: string;
  repo_id: number;
  repo_full_name: string;
  installation_id: number | null;
  default_branch: string;
  access_state: string;
  access_checked_at: string | null;
  created_at: string;
}

export interface RunRow {
  id: string;
  project_id: string;
  user_id: string;
  mode: string;
  commit_sha: string;
  commit_summary: string;
  commit_committed_at: string | null;
  checks_requested: string;
  idempotency_key: string;
  snapshot_id: string;
  lab_job_id: string | null;
  state: string;
  attempt: number;
  progress: string | null;
  failure: string | null;
  commit_relations: string;
  lab_runner: string | null;
  lab_worker_id: string | null;
  lab_unreachable_since: string | null;
  lab_job_missing_since: string | null;
  cancel_requested_at: string | null;
  jobs_ahead: number | null;
  reconciled: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** JSON, or NULL when the lab reported no model use (and for runs stored before it was recorded). */
  model_usage: string | null;
}

export interface CheckResultRow {
  id: string;
  run_id: string;
  project_id: string;
  check_id: string;
  check_version: string;
  kind: string;
  outcome: string;
  summary: string;
  reason: string | null;
  duration_ms: number;
  position: number;
  /** JSON, or NULL when the result reported no coverage (and for results stored before it existed). */
  coverage: string | null;
}

export interface ObservationRow {
  id: string;
  check_result_id: string;
  run_id: string;
  project_id: string;
  key: string;
  title: string;
  status: string;
  severity: string;
  expected: string;
  observed: string;
  location: string;
  remediation: string | null;
  position: number;
}

export interface EvidenceRow {
  id: string;
  observation_id: string;
  check_result_id: string;
  run_id: string;
  project_id: string;
  type: string;
  summary: string;
  data: string;
  redactions: string;
  position: number;
}

export interface FindingRow {
  id: string;
  project_id: string;
  check_id: string;
  key: string;
  kind: string;
  title: string;
  severity: string;
  status: string;
  first_run_id: string;
  last_seen_run_id: string;
  last_seen_commit_sha: string;
  resolved_run_id: string | null;
  created_at: string;
  updated_at: string;
  /** Of the mark the finding carries now, all NULL when it has none (see FINDING_COLUMNS in index.ts). */
  dismissed_reason: string | null;
  dismissed_note: string | null;
  dismissed_at: string | null;
}

export interface FindingDismissalRow {
  reason: string;
  note: string;
  created_at: string;
  ended_at: string | null;
  ended_by: string | null;
}

export interface FindingEventRow {
  id: string;
  finding_id: string;
  project_id: string;
  run_id: string;
  observation_id: string | null;
  type: string;
  detail: string;
  created_at: string;
}

export interface AssistantMessageRow {
  id: string;
  user_id: string;
  project_id: string;
  role: string;
  content: string;
  citations: string;
  source: string;
  created_at: string;
  turn_id: string | null;
  chat_id: string | null;
}

export interface ChatRow {
  id: string;
  user_id: string;
  project_id: string | null;
  title: string;
  created_at: string;
  last_message_at: string;
  message_count?: number;
  match_id?: string | null;
}

export interface PersonalAgentMessageRow {
  id: string;
  user_id: string;
  role: string;
  content: string;
  citations: string;
  source: string;
  created_at: string;
  turn_id: string | null;
  chat_id: string | null;
}

export interface ProjectNoteRow {
  id: string;
  user_id: string;
  project_id: string;
  body: string;
  author: string;
  created_at: string;
}

function parseJson<T>(text: string): T {
  return JSON.parse(text) as T;
}

function parseJsonOrNull<T>(text: string | null): T | null {
  return text === null ? null : (JSON.parse(text) as T);
}

const count = z.number().int().min(0);
const modelUsageList: z.ZodType<ModelUsage[]> = z.array(
  z.object({
    model: z.string().min(1),
    contextTokens: count.nullable(),
    calls: count,
    callsWithoutUsage: count,
    inputTokens: count,
    outputTokens: count,
    totalTokens: count,
    cachedInputTokens: count.nullable(),
    reasoningTokens: count.nullable(),
    largestPromptTokens: count,
    inFlight: z.object({ promptTokensEstimate: count, startedAt: z.string() }).nullable(),
  }),
);

/** Model usage only informs: a value that is not a well-formed list reads as "not reported" and never takes the run down with it. */
export function parseModelUsage(text: string | null): ModelUsage[] | null {
  if (text === null) return null;
  try {
    return modelUsageList.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

export function toJson(value: unknown): string {
  return JSON.stringify(value);
}

export function toJsonOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

export function toUser(row: UserRow): User {
  return {
    id: row.id,
    githubUserId: row.github_user_id,
    login: row.login,
    displayName: row.display_name,
    isFixture: row.is_fixture === 1,
    createdAt: row.created_at,
  };
}

export function toSession(row: SessionRow): Session {
  return {
    tokenHash: row.token_hash,
    userId: row.user_id,
    csrfToken: row.csrf_token,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export function toGitHubToken(row: GitHubTokenRow): StoredGitHubToken {
  return {
    userId: row.user_id,
    accessTokenEnc: row.access_token_enc,
    refreshTokenEnc: row.refresh_token_enc,
    accessExpiresAt: row.access_expires_at,
    refreshExpiresAt: row.refresh_expires_at,
    updatedAt: row.updated_at,
  };
}

export function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    userId: row.user_id,
    mode: row.mode as Mode,
    repoId: row.repo_id,
    repoFullName: row.repo_full_name,
    installationId: row.installation_id,
    defaultBranch: row.default_branch,
    accessState: row.access_state as AccessState,
    accessCheckedAt: row.access_checked_at,
    createdAt: row.created_at,
  };
}

export function toRun(row: RunRow): Run {
  return {
    id: row.id,
    projectId: row.project_id,
    userId: row.user_id,
    mode: row.mode as Mode,
    commitSha: row.commit_sha,
    commitSummary: row.commit_summary,
    commitCommittedAt: row.commit_committed_at,
    checksRequested: parseJson<CheckRef[]>(row.checks_requested),
    idempotencyKey: row.idempotency_key,
    snapshotId: row.snapshot_id,
    labJobId: row.lab_job_id,
    state: row.state as RunState,
    attempt: row.attempt,
    progress: parseJsonOrNull<JobProgress>(row.progress),
    failure: parseJsonOrNull<{ code: string; message: string }>(row.failure),
    commitRelations: parseJson<Record<string, CommitRelation>>(row.commit_relations),
    labRunner: row.lab_runner as RunnerKind | null,
    labWorkerId: row.lab_worker_id,
    labUnreachableSince: row.lab_unreachable_since,
    labJobMissingSince: row.lab_job_missing_since,
    cancelRequestedAt: row.cancel_requested_at,
    jobsAhead: row.jobs_ahead,
    reconciled: row.reconciled === 1,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    modelUsage: parseModelUsage(row.model_usage),
  };
}

export function toCheckResult(row: CheckResultRow): CheckResultRecord {
  return {
    id: row.id,
    runId: row.run_id,
    projectId: row.project_id,
    checkId: row.check_id,
    checkVersion: row.check_version,
    kind: row.kind as CheckKind,
    outcome: row.outcome as CheckOutcome,
    summary: row.summary,
    reason: row.reason,
    durationMs: row.duration_ms,
    position: row.position,
    coverage: parseJsonOrNull<SourceCoverageV1>(row.coverage),
  };
}

export function toObservation(row: ObservationRow): ObservationRecord {
  return {
    id: row.id,
    checkResultId: row.check_result_id,
    runId: row.run_id,
    projectId: row.project_id,
    key: row.key,
    title: row.title,
    status: row.status as ObservationStatus,
    severity: row.severity as Severity,
    expected: row.expected,
    observed: row.observed,
    location: parseJson<Location>(row.location),
    remediation: row.remediation,
    position: row.position,
  };
}

export function toEvidence(row: EvidenceRow): EvidenceRecord {
  return {
    id: row.id,
    observationId: row.observation_id,
    checkResultId: row.check_result_id,
    runId: row.run_id,
    projectId: row.project_id,
    type: row.type as EvidenceType,
    summary: row.summary,
    data: parseJson<Record<string, JsonValue>>(row.data),
    redactions: parseJson<string[]>(row.redactions),
    position: row.position,
  };
}

export function toFinding(row: FindingRow): Finding {
  return {
    id: row.id,
    projectId: row.project_id,
    checkId: row.check_id,
    key: row.key,
    kind: row.kind as FindingKind,
    title: row.title,
    severity: row.severity as Severity,
    status: row.status as FindingStatus,
    firstRunId: row.first_run_id,
    lastSeenRunId: row.last_seen_run_id,
    lastSeenCommitSha: row.last_seen_commit_sha,
    resolvedRunId: row.resolved_run_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    dismissal: row.dismissed_reason === null ? null : { reason: row.dismissed_reason as DismissalReason, note: row.dismissed_note ?? '', createdAt: row.dismissed_at as string },
  };
}

export function toFindingDismissal(row: FindingDismissalRow): FindingDismissalRecord {
  return { reason: row.reason as DismissalReason, note: row.note, createdAt: row.created_at, endedAt: row.ended_at, endedBy: row.ended_by as FindingDismissalRecord['endedBy'] };
}

export function toFindingEvent(row: FindingEventRow): FindingEvent {
  return {
    id: row.id,
    findingId: row.finding_id,
    projectId: row.project_id,
    runId: row.run_id,
    observationId: row.observation_id,
    type: row.type as FindingEventType,
    detail: row.detail,
    createdAt: row.created_at,
  };
}

export function toAssistantMessage(row: AssistantMessageRow): AssistantMessage {
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id,
    role: row.role as 'user' | 'assistant',
    content: row.content,
    citations: parseJson<Citation[]>(row.citations),
    source: row.source as AssistantSource,
    createdAt: row.created_at,
    turnId: row.turn_id ?? null,
    chatId: row.chat_id ?? null,
  };
}

export function toProjectNote(row: ProjectNoteRow): ProjectNote {
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id,
    body: row.body,
    author: row.author as 'user' | 'assistant',
    createdAt: row.created_at,
  };
}

export function toPersonalAgentMessage(row: PersonalAgentMessageRow): PersonalAgentMessage {
  return {
    id: row.id,
    userId: row.user_id,
    role: row.role as 'user' | 'assistant',
    content: row.content,
    citations: parseJson<Citation[]>(row.citations),
    source: row.source as AssistantSource,
    createdAt: row.created_at,
    turnId: row.turn_id ?? null,
    chatId: row.chat_id ?? null,
  };
}

export function toChat(row: ChatRow): Chat {
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id ?? null,
    title: row.title,
    createdAt: row.created_at,
    lastMessageAt: row.last_message_at,
  };
}

export function toChatSummary(row: ChatRow): ChatSummary {
  return { ...toChat(row), messageCount: row.message_count ?? 0, ...(row.match_id ? { match: row.match_id } : {}) };
}
