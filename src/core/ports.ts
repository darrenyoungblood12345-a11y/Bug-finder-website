/**
 * Module boundaries. Each module is built and tested against these interfaces, and
 * `src/compose.ts` wires the real implementations together.
 *
 * Ownership rule: every method that takes a `userId` returns `null` (or an empty list)
 * when the record does not exist OR belongs to someone else. Callers cannot tell the
 * two apart, and neither can the person at the browser.
 */
import type { ChatPage } from '../chats/exchanges.ts';
import type { ChatChoice } from '../chats/index.ts';
import type { ReviewStanding } from '../reviews/verdicts.ts';
import type { CheckRef, CheckResultV1, FlaggedLineV1, JobAcceptedV1, JobRequestV1, JobStatusV1, JsonValue, LabHealthV1, LabModelsV1, ModelState } from '../lab/contract.ts';
import type {
  AccessState,
  AssistantMessage,
  Chat,
  ChatSummary,
  AssistantSource,
  CheckOutcome,
  Citation,
  CommitRelation,
  EvidenceRecord,
  Finding,
  FindingEvent,
  FindingDismissal,
  FindingEventType,
  FindingKind,
  FindingStatus,
  FindingWithEvents,
  Mode,
  ModelUsage,
  ObservationWithEvidence,
  Project,
  PersonalAgentMessage,
  ProjectNote,
  Run,
  RunReport,
  Session,
  Severity,
  StoredGitHubToken,
  TokenSource,
  TokenSum,
  User,
} from './types.ts';

// =======================================================================================
// Store (src/db) - SQLite, synchronous
// =======================================================================================

export interface NewProject {
  userId: string;
  mode: Mode;
  repoId: number;
  repoFullName: string;
  installationId: number | null;
  defaultBranch: string;
}

export interface NewRun {
  projectId: string;
  userId: string;
  mode: Mode;
  commitSha: string;
  commitSummary: string;
  commitCommittedAt: string | null;
  checksRequested: CheckRef[];
  idempotencyKey: string;
  snapshotId: string;
  commitRelations: Record<string, CommitRelation>;
  /** The exact job request, recorded before the lab is called so a lost answer can be retried with it. */
  labRequest?: JobRequestV1;
}

/** Fields the review service may change on a run after it is created. */
export type RunPatch = Partial<
  Pick<Run, 'labJobId' | 'state' | 'attempt' | 'progress' | 'failure' | 'labRunner' | 'labWorkerId' | 'labUnreachableSince' | 'labJobMissingSince' | 'cancelRequestedAt' | 'jobsAhead' | 'reconciled' | 'startedAt' | 'finishedAt' | 'modelUsage'>
>;

export interface NewFinding {
  projectId: string;
  checkId: string;
  key: string;
  kind: FindingKind;
  title: string;
  severity: Severity;
  firstRunId: string;
  lastSeenRunId: string;
  lastSeenCommitSha: string;
}

export type FindingPatch = Partial<Pick<Finding, 'title' | 'severity' | 'status' | 'lastSeenRunId' | 'lastSeenCommitSha' | 'resolvedRunId'>>;

/** A stored check result with the run fields the finding ledger needs (see listCheckResultsForProject). */
export interface StoredCheckResult {
  run: Pick<Run, 'id' | 'commitSha' | 'state' | 'createdAt' | 'finishedAt' | 'checksRequested'>;
  result: import('./types.ts').CheckResultRecord;
}

/**
 * The fields of a stored observation the finding ledger needs (see listItemObservations).
 * `path`: the file of a source location, as stored; null for other locations.
 * `sessionCheck`: what its evidence says about how the sign-in was confirmed (see sessionConfirmed
 * in src/reviews/ledger.ts); null when it says nothing, and for every check but the session-cookie one.
 * `testEntries`: what its evidence says about each test entry of a satisfied item of the
 * input-logging check (see src/checks/input-evidence.ts), with only the start of its text; empty for
 * every other observation.
 * `flagged`: the line that the model source review flagged; null when it is not on record, and for
 * every other check.
 * `secret`: where in its file a committed secret stands; null for every other check.
 */
export type ItemObservation = Pick<import('./types.ts').ObservationRecord, 'id' | 'checkResultId' | 'key' | 'status'> & {
  path: string | null;
  sessionCheck: JsonValue;
  testEntries: Array<Record<string, JsonValue>>;
  flagged: Omit<FlaggedLineV1, 'path'> | null;
  secret: SecretPlace | null;
};

export interface SecretPlace {
  line: number | null;
  /** Its place among all that the result reports, which has the secrets of one file from top to bottom. */
  position: number;
  /** Its line up to the value, as it is shown; null when that is not on record. */
  text: string | null;
  /** In which block of the file (see src/checks/secret-keys.ts); null when that is not on record. */
  block: string | null;
  /** Whether the secret may be the one of another finding, so that this may not be the block of its own (see src/reviews/secret-identity.ts). */
  unsure: boolean;
}

/**
 * What a check of a run came to. `observations` is filled only where the outcome alone does not say
 * whether it is a verdict: for a pass of the session-cookie check (see resultReliability).
 */
export type RunOutcome = Pick<import('./types.ts').CheckResultRecord, 'checkId' | 'checkVersion' | 'outcome'> & {
  observations: Array<Pick<ItemObservation, 'key' | 'status' | 'sessionCheck' | 'testEntries'>>;
};

/**
 * Whether the archive a review reads held a file of its commit: the commit does not have the file
 * any more (`deleted`), the archive has it, the archive leaves it out or may do so, or GitHub
 * could not say.
 */
export type ArchiveFileState = 'deleted' | 'in_archive' | 'left_out' | 'unknown';
export interface ArchiveFileRecord {
  commitSha: string;
  path: string;
  state: ArchiveFileState;
}

/** A stored commit relation: `head` is `relation` of `base` (never unknown or identical). */
export type StoredCommitRelation = [baseSha: string, headSha: string, relation: 'ahead' | 'behind' | 'diverged'];

export interface NewFindingEvent {
  findingId: string;
  projectId: string;
  runId: string;
  observationId: string | null;
  type: FindingEventType;
  detail: string;
}

/** What a message of a chat is, without its text and what it cites. */
export type MessageOutline = Pick<AssistantMessage, 'id' | 'role' | 'source'> & { turnId: string | null };

/** The messages of one chat without their texts, read a part at a time (see src/chats/reader.ts). */
export interface ChatOutline {
  /** The `limit` messages nearest to `message` on one side of it, nearest first. Without a message, from that end of the chat: the newest ones for `older`. */
  beside(side: 'older' | 'newer', message: string | null, limit: number): MessageOutline[];
  /** All messages of these turns, oldest first. */
  ofTurns(turnIds: readonly string[]): MessageOutline[];
  /** All messages that have no turn id, oldest first: only those from before turn ids existed. */
  withoutTurn(): MessageOutline[];
  message(id: string): MessageOutline | null;
  /** How many messages the chat holds. */
  count(): number;
}

export interface Store {
  /**
   * Runs `fn` in one SQLite transaction. Nested calls join the outer transaction. `immediate` takes
   * the write lock before `fn` reads anything, so that nothing it decides on can change under it.
   */
  transaction<T>(fn: () => T, options?: { immediate: boolean }): T;
  close(): void;

  // ---- users --------------------------------------------------------------------------
  /**
   * Creates the user on first sign-in, otherwise updates login and display name. The user of a
   * GitHub id is that of the instance on record (see `bindGitHubIssuer`). One from before an
   * instance was recorded is taken to be the same account when its login is the same as well, and
   * its open sessions end; otherwise throws AccountNotConfirmedError and changes nothing. So it does,
   * like `putGitHubToken`, when the instance on record is not the one this process works with.
   */
  upsertGitHubUser(input: { githubUserId: number; login: string; displayName: string }): User;
  /** Creates the fixture user if missing. Keyed by login among fixture users. */
  ensureFixtureUser(input: { login: string; displayName: string }): User;
  getUser(userId: string): User | null;
  /**
   * Ties the database to one GitHub instance: records `issuer` if none is recorded yet, and
   * returns the recorded one (equal to `issuer` the first time). When that is `issuer`, this store
   * works for it from then on: should the record be corrected to another instance later, it gives
   * out no session and no token any more, and stores no account, until the process is started again.
   */
  bindGitHubIssuer(issuer: string): string;
  /**
   * The operator's word that the accounts from before an instance was recorded are of `issuer`:
   * returns how many there were. Records `issuer` in place of another instance only while no
   * account has been signed in with that one; otherwise changes nothing and returns null.
   */
  confirmGitHubIssuer(issuer: string): number | null;

  // ---- sessions -----------------------------------------------------------------------
  insertSession(session: Session): void;
  /**
   * Returns null for unknown or expired sessions (`now` is an ISO timestamp), and, like
   * `getGitHubToken`, for those of an account that is not known to be of the instance on record.
   */
  getSession(tokenHash: string, now: string): Session | null;
  deleteSession(tokenHash: string): void;
  deleteExpiredSessions(now: string): number;

  // ---- GitHub tokens (encrypted by the caller) -----------------------------------------
  putGitHubToken(token: StoredGitHubToken): void;
  getGitHubToken(userId: string): StoredGitHubToken | null;
  deleteGitHubToken(userId: string): void;
  /**
   * Compare-and-set: replaces the stored token only while its access token ciphertext is still
   * `expectedAccessTokenEnc` (each save encrypts with a fresh IV, so the ciphertext names one save).
   * False when the row was replaced or removed in the meantime.
   */
  replaceGitHubTokenIf(token: StoredGitHubToken, expectedAccessTokenEnc: string): boolean;
  /** Compare-and-delete, with the same meaning as `replaceGitHubTokenIf`. */
  deleteGitHubTokenIf(userId: string, expectedAccessTokenEnc: string): boolean;

  // ---- projects -----------------------------------------------------------------------
  /** One project per (user, mode, repoId). Returns the existing one if it is already there. */
  createProject(input: NewProject): Project;
  listProjects(userId: string, mode: Mode): Project[];
  getProject(userId: string, projectId: string): Project | null;
  setProjectAccess(projectId: string, state: AccessState, checkedAt: string): void;
  /** Records the repository's current name, default branch and installation. The project id and its history stay. */
  updateProjectRepo(projectId: string, repo: { repoFullName: string; defaultBranch: string; installationId: number | null }): void;

  // ---- operator approvals of named repositories ----------------------------------------
  /**
   * The repository id an approved `owner/name` (lower case) was first seen with on this GitHub
   * instance. When the name has no binding yet, records the repository id of the oldest live project
   * with that name, or `repoId` if there is none. Returns the bound id.
   */
  bindApprovedRepo(instance: string, fullName: string, repoId: number): number;
  /**
   * Binds each approved name (lower case) that has no binding yet, and that a live project is stored
   * under, to that project's repository. To be called before any project's name is refreshed: a
   * refresh writes a renamed repository's new name over the approved one, and with it goes the only
   * record of which repository was meant.
   */
  bindApprovedProjects(instance: string, fullNames: string[]): void;
  /**
   * Forgets the binding, so the next repository seen under that name is approved (existing projects
   * are not consulted again). True if a repository was bound.
   */
  forgetApprovedRepo(instance: string, fullName: string): boolean;

  // ---- runs ---------------------------------------------------------------------------
  createRun(input: NewRun): Run;
  /** Used for duplicate detection. Not owner-scoped: callers must compare `userId` themselves. */
  getRunByIdempotencyKey(idempotencyKey: string): Run | null;
  getRun(userId: string, runId: string): Run | null;
  /** Newest first. */
  listRuns(userId: string, projectId: string, options?: { limit?: number }): Run[];
  /**
   * One page of a project's runs, newest first. `before` is the id of the last run of the previous
   * page; `nextBefore` is set when older runs exist. An unknown or foreign `before` gives an empty page.
   */
  listRunsPage(userId: string, projectId: string, options?: { limit?: number; before?: string }): { runs: Run[]; nextBefore: string | null };
  /** The newest run of the project that finished with its results stored, or null. */
  getLatestFinishedRun(userId: string, projectId: string): Run | null;
  /** The runs of one commit that finished with their results stored, newest first: the 100 newest of them. */
  listFinishedRunsOf(userId: string, projectId: string, commitSha: string): Run[];
  /**
   * The outcomes of these runs' checks, by run id, without what the checks observed: enough to say
   * which of them gave a verdict. Runs without a result, and runs that are not the user's, are not in it.
   */
  listRunOutcomes(userId: string, runIds: readonly string[]): Map<string, RunOutcome[]>;
  /** The run of the same project just before this one in the listing order, or null. */
  getPreviousRun(userId: string, runId: string): Run | null;
  /** System use (poller): every run that is queued or running, oldest first. */
  listActiveRuns(): Run[];
  /** The user's queued and running runs of one mode, over all of their projects, oldest first. */
  listUserActiveRuns(userId: string, mode: Mode): Run[];
  /** System use. */
  getRunUnscoped(runId: string): Run | null;
  /** System use: the job request recorded with the run, or null for runs recorded before requests were kept. */
  getRunLabRequest(runId: string): JobRequestV1 | null;
  /** Only for when the lab took the job in another form than the one recorded. */
  setRunLabRequest(runId: string, request: JobRequestV1): void;
  /**
   * System use: the names this project's repository is known to have or to have had, the present
   * one included, the most likely ones for an old request first.
   */
  listRepoNames(projectId: string): string[];
  /**
   * System use: records that the run's request is about to be sent to the lab, and returns the id
   * of this attempt. It stays on record until it is ended, also across a crash.
   * `sentAt` (default: now) is for an attempt that was made without being recorded.
   */
  beginSubmission(runId: string, sentAt?: string): string;
  /**
   * System use: the attempts of a run that have no answer yet, oldest first. `inconclusive`: the
   * answer to another attempt was lost while this one was under way.
   */
  listSubmissions(runId: string): Array<{ id: string; sentAt: string; inconclusive: boolean }>;
  /**
   * System use: the attempt has its answer, or with `answerLost`, will not get one any more, which
   * makes the run's other attempts inconclusive. Safe to call twice.
   */
  endSubmission(submissionId: string, options?: { answerLost: boolean }): void;
  /** System use: it no longer matters how the attempts of this run end. */
  endSubmissions(runId: string): void;
  /** System use: every run with an attempt on record. */
  listRunsBeingSubmitted(): Run[];
  /** System use: this website is about to put a snapshot archive with this id into the snapshot directory. */
  addSnapshotArchive(snapshotId: string): void;
  /** System use: that archive is gone. Safe to call twice. */
  removeSnapshotArchive(snapshotId: string): void;
  /** System use: the ids of the archives this website wrote and has not removed. */
  listSnapshotArchives(): string[];
  updateRun(runId: string, patch: RunPatch): Run;
  /** Stores the lab's results for a run (check results, observations, evidence). Replaces any earlier results for the run. */
  saveRunResults(runId: string, results: CheckResultV1[]): void;
  /** The run with its project and every check result, observation and evidence record. */
  getRunReport(userId: string, runId: string): RunReport | null;
  /** System use: same as getRunReport without the owner check. */
  getRunReportUnscoped(runId: string): RunReport | null;
  getEvidence(userId: string, evidenceId: string): EvidenceRecord | null;

  // ---- findings -----------------------------------------------------------------------
  /**
   * Unresolved findings first, then those of them that are marked as not a problem, then the
   * resolved ones; newest update first within each group. With `status`, only those that have it: of
   * the unresolved ones then only those without such a mark, which still ask for something.
   */
  listFindings(userId: string, projectId: string, options?: { status?: FindingStatus }): Finding[];
  getFinding(userId: string, findingId: string): FindingWithEvents | null;
  /** System use (reconciler). */
  listFindingsForProject(projectId: string): Finding[];
  findFinding(projectId: string, checkId: string, key: string): Finding | null;
  insertFinding(input: NewFinding): Finding;
  updateFinding(findingId: string, patch: FindingPatch): Finding;
  addFindingEvent(input: NewFindingEvent): FindingEvent;
  /** Marks a finding as not a problem. A finding carries one mark at a time: null when it has one already. */
  dismissFinding(findingId: string, input: Pick<FindingDismissal, 'reason' | 'note'>): Finding | null;
  /** Ends the mark on a finding, if it has one. */
  restoreFinding(findingId: string): void;
  /** Events for one run, across findings (for the report page). Owner-scoped. */
  listFindingEventsForRun(userId: string, runId: string): FindingEvent[];

  // ---- commit relations (system use) --------------------------------------------------
  /**
   * How `headSha` relates to `baseSha` in this project, from a relation confirmed in either
   * direction: `ahead` means head descends from base. `unknown` when none is stored.
   */
  getCommitRelation(projectId: string, baseSha: string, headSha: string): CommitRelation;
  /** Records a relation confirmed by GitHub. `unknown` is never stored, so it never masks a confirmed one. */
  putCommitRelation(projectId: string, baseSha: string, headSha: string, relation: CommitRelation): void;
  /** Every relation stored for the project, as [base, head, relation], in one read (the ledger chains them). */
  listCommitRelations(projectId: string): StoredCommitRelation[];

  // ---- evidence for findings (system use, reconciler) ----------------------------------
  /**
   * Every stored result of `checkId` in the project, with the few run fields the ledger
   * needs, oldest run first. No limit: a finding's evidence must never fall out of reach.
   */
  listCheckResultsForProject(projectId: string, checkId: string): StoredCheckResult[];
  /** Every stored observation in a result of `checkId` in the project, with only the fields the ledger needs. */
  listItemObservations(projectId: string, checkId: string): ItemObservation[];
  /**
   * The projects that have findings, oldest first: every one, or one user's. With
   * `notSettledUnder`, those whose findings were not settled under that rule since the last
   * evidence was stored.
   */
  listProjectsWithFindings(options?: { userId?: string; notSettledUnder?: number }): Array<Pick<Project, 'id' | 'userId' | 'mode'>>;
  /** Records that every finding of the project was settled under `rule`. Evidence stored later takes that back. */
  markFindingsSettled(projectId: string, rule: number): void;
  /** What is known of files that source reviews of a commit did not mention (see GitHubProvider.filesInArchive). */
  listArchiveFiles(projectId: string): ArchiveFileRecord[];
  /**
   * Records what GitHub said about a file of a commit. From then on every reader is given a file
   * that was left out of the archive, or about which GitHub could not say, as one that the source
   * reviews of the commit did not read. `unknown` never replaces an answer.
   */
  putArchiveFile(projectId: string, file: ArchiveFileRecord): void;

  // ---- assistant ----------------------------------------------------------------------
  addAssistantMessage(input: {
    userId: string;
    projectId: string;
    role: 'user' | 'assistant';
    content: string;
    citations: Citation[];
    source: AssistantSource;
    /** Shared by a question and its answers. */
    turnId?: string | null;
    /** The chat the message is part of: one of this user's chats of this project, or NotFoundError is thrown. Without one it joins the earlier conversation, or the chat of its turn's question. */
    chatId?: string | null;
  }): AssistantMessage;
  /** Oldest first. Scoped by BOTH user and project; with `chatId`, the messages of that chat only. All of them, with their texts: a page reads a chat by its outline (see chatOutline). */
  listAssistantMessages(userId: string, projectId: string, options?: { limit?: number; chatId?: string }): AssistantMessage[];
  /** These messages, in the order of `ids`. One that is not of this user and project is left out. */
  getAssistantMessages(userId: string, projectId: string, ids: readonly string[]): AssistantMessage[];
  addProjectNote(input: { userId: string; projectId: string; body: string; author: 'user' | 'assistant' }): ProjectNote;
  /** Oldest first. Scoped by BOTH user and project. */
  listProjectNotes(userId: string, projectId: string): ProjectNote[];
  deleteProjectNote(userId: string, noteId: string): boolean;

  // ---- personal agent -----------------------------------------------------------------
  /** Stores one message of the user's conversation with their personal agent. Throws NotFoundError when the user does not exist. */
  addPersonalAgentMessage(input: {
    userId: string;
    role: 'user' | 'assistant';
    content: string;
    citations: Citation[];
    source: AssistantSource;
    /** Shared by a question and its answers. */
    turnId?: string | null;
    /** The chat the message is part of: one of this user's personal agent chats, or NotFoundError is thrown. Without one it joins the earlier conversation, or the chat of its turn's question. */
    chatId?: string | null;
  }): PersonalAgentMessage;
  /** Oldest first; with a limit, the newest `limit` messages, still oldest first. Scoped by user; with `chatId`, the messages of that chat only. */
  listPersonalAgentMessages(userId: string, options?: { limit?: number; chatId?: string }): PersonalAgentMessage[];
  /** These messages, in the order of `ids`. One that is not this user's is left out. */
  getPersonalAgentMessages(userId: string, ids: readonly string[]): PersonalAgentMessage[];

  // ---- chats (personal agent and assistant) -------------------------------------------
  /** `projectId` null makes a chat with the personal agent. Throws NotFoundError when the user, or the project as this user's, does not exist. */
  createChat(input: { userId: string; projectId: string | null; title: string }): Chat;
  /** Null when there is no such chat or it is someone else's. */
  getChat(userId: string, chatId: string): Chat | null;
  /** Reads what a chat consists of without its texts. Null when it is not one of this user's chats with the personal agent (`projectId` null) or with that project's assistant. */
  chatOutline(userId: string, projectId: string | null, chatId: string): ChatOutline | null;
  /**
   * The chat that holds what this user said here before chats existed. Null when nothing was
   * said then; with `chatId` null when that chat was deleted, or may have been.
   */
  getEarlierChat(userId: string, projectId: string | null): { chatId: string | null } | null;
  /**
   * Whether this chat holds messages that came without a chat when the earlier conversation was
   * gone. Those can be parts of exchanges whose other parts were deleted with it.
   */
  keepsLateMessages(userId: string, chatId: string): boolean;
  /**
   * The user's chats with the personal agent (`projectId` null) or with one project's assistant,
   * the one with the newest message first. `search` keeps the chats whose title or whose
   * messages contain the text, whatever its case; `match` then names the newest such message.
   */
  listChats(userId: string, projectId: string | null, options?: { limit?: number; search?: string }): ChatSummary[];
  /** False when there is no such chat of this user. */
  renameChat(userId: string, chatId: string, title: string): boolean;
  /** Removes the chat and every message in it. False when there is no such chat of this user. */
  deleteChat(userId: string, chatId: string): boolean;

  // ---- runs on the agent host (src/hermes/client.ts) ------------------------------------
  /** Records that a run of this agent is about to be started. Returns the id of the record. */
  beginAgentRun(agentName: string): string;
  setAgentRunId(id: string, runId: string): void;
  /** Removes the record: the run is over and cleaned up. Safe to call twice. */
  endAgentRun(id: string): void;
  /** Oldest first. */
  listAgentRuns(): AgentRun[];
  /**
   * Whether no other process has the database open at this moment. A site has it open for as long
   * as it runs, so what others have recorded in it is then nobody's any more. False when that
   * cannot be told, for example while a backup reads. Never waits.
   */
  soleUser(): boolean;

  // ---- token use (src/stats) -----------------------------------------------------------
  /**
   * Records what one question cost, whether or not its reply could be shown. `counts` is null when
   * the reply came without usable counts: the call is then counted, its tokens are not. Numbers
   * only are stored.
   */
  addTokenUse(input: {
    userId: string;
    mode: Mode;
    source: TokenSource;
    /** The project of an assistant's answer; null for the personal agent. */
    projectId: string | null;
    model: string;
    counts: { inputTokens: number; outputTokens: number; totalTokens: number } | null;
  }): void;
  /** The user's recorded answers in this mode, added up per source, from `since` on (an ISO time) or over all time. */
  sumTokenUse(userId: string, mode: Mode, since?: string): Array<TokenSum & { source: TokenSource }>;
  /** When the user's first answer in this mode was recorded, or null when none has been. */
  firstTokenUseAt(userId: string, mode: Mode): string | null;
  /** What the reviews of the user's projects in this mode asked of their models, one entry per review. */
  listReviewModelUse(userId: string, mode: Mode): ReviewModelUse[];
}

/** What one review asked of its models, and what tells whether it could have asked any. */
export interface ReviewModelUse extends Pick<Run, 'state' | 'attempt' | 'checksRequested'> {
  /** The time it counts under: when it finished, else started, else was asked for. */
  at: string;
  failureCode: string | null;
  /** Whether the lab reported a start of it. */
  started: boolean;
  /** Empty when the lab reported that no model was asked. Null when it reported nothing. `unreadable` when what is stored cannot be read. */
  usage: ModelUsage[] | null | 'unreadable';
}

// =======================================================================================
// Sign-in and sessions (src/auth)
// =======================================================================================

export interface AuthenticatedRequest {
  user: User;
  session: Session;
}

export interface AuthService {
  readonly mode: Mode;
  /** Name of the session cookie. */
  readonly cookieName: string;
  /** Options to set on the session cookie (HttpOnly, SameSite=Lax, Secure when served over https). */
  cookieOptions(): { httpOnly: true; sameSite: 'lax'; secure: boolean; path: '/'; maxAge: number };

  createSession(userId: string): { cookieValue: string; session: Session };
  authenticate(cookieValue: string | undefined): AuthenticatedRequest | null;
  destroySession(cookieValue: string | undefined): void;
  /** Constant-time comparison against the session's CSRF token. */
  verifyCsrf(session: Session, token: unknown): boolean;

  // Live mode: GitHub sign-in (identity only; repository access comes from the app installation).
  /** Throws ValidationError in fixture mode. `stateCookie` must be set as a short-lived HttpOnly cookie. */
  beginGitHubLogin(): { redirectUrl: string; stateCookie: { name: string; value: string; maxAge: number } };
  /** Verifies state, exchanges the code, stores the encrypted token, returns the user. */
  completeGitHubLogin(input: { code: unknown; state: unknown; stateCookieValue: string | undefined }): Promise<User>;

  // Fixture mode only.
  listFixtureUsers(): Array<{ login: string; displayName: string }>;
  /** Throws ValidationError in live mode or for an unknown login. */
  loginFixtureUser(login: string): User;
}

// =======================================================================================
// GitHub (src/github) - read-only
// =======================================================================================

export interface RepoRef {
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  installationId: number | null;
}

export interface CommitInfo {
  sha: string; // 40 hex
  summary: string; // first line of the commit message, at most 200 characters
  authorName: string;
  committedAt: string;
}

export interface CommitDistance {
  relation: CommitRelation;
  /** Null when the relation is not known. */
  count: number | null;
}

export interface AuthorizedRepos {
  /** Number of installations of the GitHub App this user can see. 0 means "not installed yet". */
  installationCount: number;
  /** Repositories the app is installed on AND the operator has approved. */
  repos: RepoRef[];
  /** Installed but not on the operator's approved list. Shown greyed out, cannot be reviewed. */
  notApproved: RepoRef[];
  /** True when GitHub listed more installations or repositories than are walked, so the lists are incomplete. */
  partial?: boolean;
}

/** What a commit holds, as far as it tells which checks can run on it. */
export interface CommitContents {
  /** The paths of its regular files. */
  files: string[];
  /** False when GitHub cut its list of files short. */
  complete: boolean;
  /**
   * What is directly at the root, of what was asked for. `text` is there for the regular files that
   * were to be read, unless they are too large to be of use. `mayBeLeftOut`: `.gitattributes` keeps it, or may keep it, out of
   * the archive a review reads.
   */
  root: ReadonlyMap<string, { regular: boolean; size: number; text?: string; mayBeLeftOut?: true }>;
}

export interface GitHubProvider {
  readonly mode: Mode;
  /** Where to send the user to install the app on more repositories. Null in fixture mode. */
  installUrl(): string | null;
  /** Throws GitHubAuthRequiredError when there is no usable token for the user. */
  listAuthorizedRepos(userId: string): Promise<AuthorizedRepos>;
  /**
   * Fresh check, made before every job: can this user still read this repository through
   * the app, and is it approved? Returns null only when GitHub's complete answer does not
   * include it. Throws GitHubAuthRequiredError when the token is gone, RepoNotApprovedError
   * when installed but not approved, and an AppError with code `github_unavailable` when the
   * answer could not be had or was cut short by the walk's bounds ("could not tell"), which
   * must never be recorded as a revocation.
   */
  checkRepoAccess(userId: string, repoId: number): Promise<RepoRef | null>;
  /** Newest first, from the default branch. */
  listCommits(userId: string, repo: RepoRef, options?: { limit?: number }): Promise<CommitInfo[]>;
  getCommit(userId: string, repo: RepoRef, sha: string): Promise<CommitInfo | null>;
  /** How `headSha` relates to `baseSha`: "ahead" means head is a descendant of base. */
  compareCommits(userId: string, repo: RepoRef, baseSha: string, headSha: string): Promise<CommitRelation>;
  /** As compareCommits, with the number of commits that `headSha` has and `baseSha` does not. */
  commitsSince(userId: string, repo: RepoRef, baseSha: string, headSha: string): Promise<CommitDistance>;
  /**
   * Lists the files of a commit, reads those of `read` that are at its root, and looks up those of
   * `listed` there. Only for a repository whose access was just confirmed. Throws like `getCommit`, also for an unknown commit.
   */
  commitContents?(userId: string, repo: RepoRef, sha: string, read: readonly string[], listed?: readonly string[]): Promise<CommitContents>;
  /**
   * Fetches the source at exactly this commit into the snapshot directory the lab reads,
   * and returns its snapshot id (sha256). The token never leaves this module.
   */
  prepareSnapshot(userId: string, repo: RepoRef, sha: string): Promise<{ snapshotId: string }>;
  /**
   * Removes a snapshot that this website prepared. Any other one stays: another website may use the
   * same directory. Safe to call twice.
   */
  discardSnapshot(snapshotId: string): Promise<void>;
  /** The snapshots this website prepared and has not removed. Absent when none are written. */
  listSnapshots?(): string[];
  /**
   * Opens a snapshot that was written before SNAPSHOT_SHARED_GROUP was turned on to the worker's
   * group. Does nothing without the setting, or when the snapshot is shared already or gone.
   */
  shareSnapshot?(snapshotId: string): Promise<void>;
  /**
   * For files that a source review of this commit did not mention: whether the commit still has
   * them, and whether the archive the review read held them. Asked only when a finding would be
   * closed on that silence. Left out where there is nobody to ask (fixture mode).
   */
  filesInArchive?(userId: string, repo: RepoRef, sha: string, paths: string[]): Promise<Map<string, ArchiveFileState>>;
}

// =======================================================================================
// Lab adapter (src/lab) - the website's side of the job contract
// =======================================================================================

export interface LabAdapter {
  /** Never throws: an unreachable lab is `{ online: false }`. */
  health(): Promise<{ online: true; health: LabHealthV1 } | { online: false; detail: string }>;
  /** Whether the models of the lab's checks can be asked just now, and whether it installs packages. Null when the lab does not say, as one from before it could. Never throws. */
  models?(): Promise<LabModelsV1 | null>;
  /** Throws LabUnavailableError (cannot reach it) or LabRejectedError (it said no). */
  submit(request: JobRequestV1): Promise<JobAcceptedV1>;
  /** Returns null when the lab does not know the job. Throws LabUnavailableError when unreachable. */
  status(jobId: string): Promise<JobStatusV1 | null>;
  /**
   * Tells the lab to stop this job, and returns the job's status after that: still `running` until
   * it has stopped, and unchanged when it was over already. Safe to repeat. Returns null when the
   * lab does not know the job, or is from before jobs could be cancelled; `status` tells which.
   * Throws like `status`.
   */
  cancel(jobId: string): Promise<JobStatusV1 | null>;
}

// =======================================================================================
// Local model (src/model) - OpenAI-compatible chat endpoint on the operator's own hardware
// =======================================================================================

export interface ModelChatRequest {
  system: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  /** Overrides the configured output limit for this request. Left out, the configured limit (or none) applies. */
  maxOutputTokens?: number;
  temperature?: number;
  /** Ask the server for a JSON object reply. */
  json?: boolean;
  signal?: AbortSignal;
}

export interface ModelChatResponse {
  content: string;
  model: string;
  /**
   * The model server's own counts, or null when it sent none that can be used. A count it did not
   * send is left out. `cachedPromptTokens` is part of `promptTokens`, `reasoningTokens` of `completionTokens`.
   */
  usage: { promptTokens: number; completionTokens: number; totalTokens?: number; cachedPromptTokens?: number; reasoningTokens?: number } | null;
  /** True when the server reports that the reply stopped at a length limit instead of at its end. */
  truncated?: boolean;
}

export interface ModelClient {
  /**
   * `maxOutputTokens` is null when replies have no token limit. `replyReserveTokens` is the room a
   * prompt must leave free in the context window for the reply.
   */
  describe(): { configured: boolean; model: string | null; contextTokens: number; maxOutputTokens: number | null; replyReserveTokens: number };
  /** Never throws. False when not configured or not answering. */
  available(): Promise<boolean>;
  /** Throws InferenceUnavailableError on any failure. There is no fallback to another provider. */
  chat(request: ModelChatRequest): Promise<ModelChatResponse>;
  /** Rough token estimate for budgeting prompts (characters / 3.5, rounded up). */
  estimateTokens(text: string): number;
}

/** The chat client of one agent. Questions wait in line, on the whole site and per agent. */
export interface AgentClient extends ModelClient {
  /**
   * Resolves when this agent may be asked, so that the prompt is built then and not held while
   * the question waits. The turn is for a `chat` called right afterwards, without waiting for
   * anything else first; otherwise it is given back, and `chat` waits in line itself. Throws
   * AgentBusyError when the line is full, or after `longestMs` (by default the directory's own limit).
   */
  waitForTurn?(longestMs?: number): Promise<void>;
}

/** A run on the agent host that is not known to be over and cleaned up. */
export interface AgentRun {
  id: string;
  agentName: string;
  /** Hermes's name for the run and its session. Null until Hermes has said it. */
  runId: string | null;
  startedAt: string;
  /** The process that recorded it (ProcessLock.identity). Null when that was a version that did not say, or one without a lock. */
  owner: string | null;
}

/**
 * One personal agent per (user, project), each with its own home on the agent host
 * (src/hermes). The website only ever names an agent from ids it has already authorized;
 * a user never supplies or sees an agent name.
 */
export interface AgentDirectory {
  describe(): { configured: boolean; kind: 'hermes' };
  /** Never throws. False when the agent host is not configured or not answering. */
  available(): Promise<boolean>;
  /**
   * The chat client of this user's agent for this project, creating the agent's home first
   * when it does not exist yet. Throws InferenceUnavailableError when the agent cannot be
   * reached or created. The caller must already have checked that the project is the user's.
   */
  clientFor(userId: string, projectId: string): Promise<AgentClient>;
  /**
   * Whether this user's agent for this project can answer, told apart from whether the agent
   * host's gateway is reachable. Never creates anything and never throws. `agent` is "ready"
   * when it passed every check before its last question and nothing speaks against it now,
   * "pending" when it does not exist yet but the agent manager is reachable to create it on the
   * first question, "unchecked" when it exists and only a question will show whether it can
   * answer, else "unavailable".
   */
  readiness?(userId: string, projectId: string): Promise<AgentReadiness>;
  /**
   * The chat client of this user's personal agent: one agent per user, shared by all of the
   * user's projects and separate from every per-project agent. Creates the agent's home first
   * when it does not exist yet. Throws InferenceUnavailableError when the agent cannot be
   * reached or created.
   */
  personalClientFor(userId: string): Promise<AgentClient>;
  /** As `readiness`, for the user's personal agent. Never creates anything and never throws. */
  personalReadiness?(userId: string): Promise<AgentReadiness>;
  /**
   * For when the site starts, before the first question: stops and cleans up the runs that an
   * earlier process of the site left on the agent host. A run of a process that may still be
   * working on it is left alone.
   */
  recover?(): void;
  /**
   * For when the site stops: turns every waiting and later question away, gives up on the one
   * being answered, and resolves when its run is stopped and cleaned up. The caller bounds the wait.
   */
  stop?(): Promise<void>;
}

export interface AgentReadiness {
  gateway: boolean;
  agent: 'ready' | 'pending' | 'unchecked' | 'unavailable';
}

// =======================================================================================
// Review service (src/reviews)
// =======================================================================================

/** A started review, and whether this call created it (false: it replays an earlier request with the same token). */
export interface StartedReview {
  run: Run;
  created: boolean;
}

export interface StartReviewInput {
  commitSha: string;
  checks: CheckRef[];
  /**
   * Random token minted with the "start review" form. Submitting the same form twice
   * (double click, retry, back button) yields the same run instead of a second job.
   */
  requestToken: string;
}

/** What happened to one observation key between two runs of the same check. */
export type ObservationChange =
  | 'fixed' // violated in base, the check passed in head, and head's commit is newer
  | 'passed_not_newer' // violated in base, passed in head, but head is not a descendant commit: not counted as a fix
  | 'still_present' // violated/suspected in both
  | 'new' // violated/suspected in head only
  | 'no_longer_flagged' // suspected in base, head's source check completed on a newer commit without it
  | 'not_flagged_not_newer' // suspected in base, not in head, but head is not a descendant commit
  | 'unchanged_ok' // satisfied in both
  | 'not_evaluated' // one side has no verdict (not requested, skipped, unsupported, error, failed run)
  | 'passed_finding_open' // as 'fixed' between these two runs, but the project's finding is still open
  | 'not_flagged_finding_open'; // as 'no_longer_flagged' between these two runs, but the finding is still open

/**
 * Why a side of a comparison has the result it has: the run did not request the check, has
 * not finished, did not finish, finished without a result for it, or has a stored result.
 */
export type ComparisonSideState = 'not_requested' | 'pending' | 'incomplete' | 'missing' | 'result';

export interface ComparisonResult {
  outcome: CheckOutcome;
  summary: string;
  reason: string | null;
  reliability?: 'normal' | 'unreliable_legacy_pass' | 'unreliable_legacy_negative_evidence' | 'unconfirmed_session_negative_evidence';
  reliabilityWarning?: string | null;
}

export interface CheckComparison {
  check: CheckRef;
  title: string;
  base: ComparisonResult | null; // null: not part of that run
  head: ComparisonResult | null;
  /** Set by the review service; tells apart the reasons a side has no result. */
  baseState?: ComparisonSideState;
  headState?: ComparisonSideState;
  observations: Array<{
    key: string;
    title: string;
    change: ObservationChange;
    base: (ObservationWithEvidence & { reliable: boolean }) | null;
    head: (ObservationWithEvidence & { reliable: boolean }) | null;
    findingId: string | null;
    /** The stored status of that finding now, apart from what these two runs show. */
    findingStatus?: FindingStatus | null;
    /** Set while the owner has that finding marked as not a problem. */
    findingDismissal?: FindingDismissal | null;
    /** One plain sentence explaining the change, e.g. why it does not count as fixed. */
    explanation: string;
  }>;
}

export interface RunComparison {
  base: Run;
  head: Run;
  /** How head's commit relates to base's commit. */
  relation: CommitRelation;
  checks: CheckComparison[];
}

export interface CatalogEntry {
  ref: CheckRef;
  title: string;
  kind: 'assertion' | 'source_review';
  description: string;
  /** What this check does not cover, shown before a run starts. */
  notTested: string;
  supportedStacks: string;
  needsModel: boolean;
}

/**
 * The project after an access recheck, and what the recheck found. `unavailable` means GitHub
 * could not answer (an outage), `inconclusive` that its answer was cut short by the walk's bounds
 * before this repository: in both the last known state and time are kept.
 */
export interface AccessRecheck extends Project {
  recheck: 'confirmed' | 'revoked' | 'not_approved' | 'unavailable' | 'inconclusive';
  /** For `inconclusive`: why, in a sentence the person can act on. */
  recheckDetail?: string;
}

/** Whether a commit has what a check needs. `note` says what is missing or what to know, in a sentence for the user. */
export interface CommitForecast {
  state: 'ready' | 'blocked' | 'unknown';
  note: string | null;
  /** How many dependencies the app has, when it has any: the check then also needs a lab that installs packages. */
  dependencies?: number;
}
export type ModelForecast = ModelState | 'not_needed' | 'unknown';

/** What is known of one check before a review of a commit starts (see src/reviews/preview.ts). */
export interface CheckForecast {
  check: CheckRef;
  commit: CommitForecast;
  model: ModelForecast;
}

export interface ReviewPreview {
  commitSha: string;
  /** One entry per check of `listChecks`, in that order. */
  checks: CheckForecast[];
}

export interface ReviewService {
  /** Operator-approved checks, in display order. */
  listChecks(): CatalogEntry[];
  /** `checks` is what the connected lab says it accepts. Present only when it is online. */
  labStatus(): Promise<{ online: boolean; detail: string | null; checks?: CheckRef[] }>;
  /**
   * Which checks can run on this commit, and whether the models they need are there. For a
   * repository of a project of the user whose access was just confirmed. What GitHub or the lab
   * does not say in time is `unknown`. Never throws, and records nothing.
   */
  previewReview(user: User, repo: RepoRef, commitSha: string): Promise<ReviewPreview>;
  /**
   * Rechecks repository access with GitHub and records the result on the project.
   * Returns the updated project, or null if the user does not own it.
   */
  refreshAccess(user: User, projectId: string): Promise<AccessRecheck | null>;
  /**
   * Starts a review. In order: check the project is the user's (NotFoundError), validate
   * the input against the catalog (ValidationError), return the existing run for a
   * repeated requestToken with the same commit and checks (a different selection is a
   * ValidationError), check the user's limit (ReviewLimitError, nothing recorded), recheck access (AccessRevokedError), resolve the commit
   * (ValidationError if unknown), check the lab is online (LabUnavailableError, nothing
   * recorded) and offers every chosen check (ValidationError, nothing recorded), prepare the
   * snapshot, record the run with its exact job request, submit the
   * job and attach its id. A recorded run is never removed: a refusal by the lab is recorded as
   * how it ended and rethrown; an answer
   * that was lost keeps the run waiting, and syncing submits the same request again.
   * `created` is false when an earlier or concurrent request with the token made the run.
   * Throws NotFoundError when the project is not the user's.
   */
  startReview(user: User, projectId: string, input: StartReviewInput): Promise<StartedReview>;
  /**
   * Runs the check of an unresolved finding again on the newest commit of the default branch, in
   * the version that can be selected now. Throws like startReview, and a ValidationError when that
   * could not settle the finding: it is resolved already, or was seen on that very commit. A review
   * of that commit with the check that is still waiting or running is returned instead of a second one.
   */
  checkFix(user: User, findingId: string, requestToken: string): Promise<StartedReview>;
  /**
   * Takes up what an earlier process of the site left behind when it stopped: nobody hears any more
   * how the submissions it was waiting for ended, so those runs wait for the next sync. Called once,
   * when no other site can be running on the database.
   */
  recover?(): void;
  /**
   * Cancels a review. That is recorded first and then told to the lab, by every sync until the lab
   * has stopped the job, so it holds through a restart and while the lab cannot be reached. Returns
   * the run as it is after the first try: cancelled, still active, or finished if the lab was
   * faster. A review that is over is returned unchanged. Null if it is not theirs.
   */
  cancelReview(userId: string, runId: string): Promise<Run | null>;
  /** The user's reviews that wait or run, over all of their projects, oldest first, and how many they may have. */
  activeReviews(userId: string): { runs: Run[]; limit: number };
  /** Polls the lab once for this run and updates records and findings. Owner-scoped: null if not theirs. */
  syncRun(userId: string, runId: string): Promise<Run | null>;
  /** One poller tick: syncs every active run. Never throws. */
  syncActiveRuns(): Promise<void>;
  /**
   * Brings the stored findings in line with the evidence on record (every project's, or one
   * user's), where that was not done yet: after an upgrade that changed the rule, or after another
   * process stored evidence. Reads and writes the database only. Stops after `budgetMs`, between
   * two projects; what is left is done by a later call. Never throws.
   */
  settleFindings?(options?: { userId?: string; budgetMs?: number }): void;
  /** One poller tick: asks GitHub, for one project, what its findings still wait for. Never throws. */
  catchUp?(): Promise<void>;
  /** Both runs must belong to the same project and to this user, otherwise null. */
  compareRuns(userId: string, baseRunId: string, headRunId: string): RunComparison | null;
}

// =======================================================================================
// Assistant (src/assistant)
// =======================================================================================

export interface ChangeSummary {
  /** Null when the project has fewer than two finished runs to compare. */
  baseRun: Run | null;
  headRun: Run | null;
  /** Plain sentences built from the records, each with the ids it rests on. */
  lines: Array<{ text: string; citations: Citation[] }>;
}

export interface AssistantService {
  /** `backend` says who answers in the user's own words: a personal agent, the bare model, or nobody. */
  status(
    userId?: string,
    projectId?: string,
  ): Promise<{ available: boolean; configured: boolean; model: string | null; mode: Mode; backend: 'agent' | 'model' | 'none'; agent?: AgentReadiness['agent']; gateway?: boolean }>;
  /**
   * Answers from this user's records for this project only. Stores the question and the
   * answer. Never throws for a model outage: the reply then has source "outage" and says
   * the model is unavailable (plus, where it applies, a "records" summary).
   * Throws NotFoundError when the project is not the user's.
   */
  ask(user: User, projectId: string, question: string, chat?: ChatChoice): Promise<AssistantMessage[]>;
  /** The newest messages of one chat (see `page`), oldest first; without `chatId`, of the chat with the newest message. Empty for a chat that is not this user's chat of this project. */
  history(userId: string, projectId: string, chatId?: string): AssistantMessage[];
  /** The part of one chat that is shown at a time: the newest, or the one with the message `at`. Empty for a chat that is not this user's chat of this project. */
  page(userId: string, projectId: string, chatId: string, at?: string): ChatPage<AssistantMessage>;
  /** The user's chats with this project's assistant, the one with the newest message first. Throws NotFoundError when not the user's project. */
  chats(userId: string, projectId: string, options?: { search?: string; limit?: number }): ChatSummary[];
  /** Null when it is not one of this user's chats of this project. */
  chat(userId: string, projectId: string, chatId: string): Chat | null;
  /** Throws ValidationError for a title that is not 1 to 80 characters of text, NotFoundError when it is not the user's chat of this project. */
  renameChat(userId: string, projectId: string, chatId: string, title: unknown): Chat;
  /** Removes the chat and its messages. Throws NotFoundError like `renameChat`, and ValidationError while a question asked in it has no answer yet. */
  deleteChat(userId: string, projectId: string, chatId: string): void;
  /** Deterministic: compares the two most recent finished runs. Throws NotFoundError when not the user's project. */
  whatChanged(userId: string, projectId: string): ChangeSummary;
  addNote(user: User, projectId: string, body: string): ProjectNote;
  listNotes(userId: string, projectId: string): ProjectNote[];
  deleteNote(userId: string, noteId: string): boolean;
}

// =======================================================================================
// Personal agent (src/personal-agent)
// =======================================================================================

/** Who answers in the personal agent section, and whether they can answer now. */
export interface PersonalAgentStatus {
  mode: Mode;
  /** "agent": the user's own Hermes agent answers. "none": no agent host, so answers come from the records. */
  backend: 'agent' | 'none';
  /** True when an agent host is configured. Always false in fixture mode. */
  configured: boolean;
  /** True when the user's personal agent can answer now, or can be created on the first question. */
  available: boolean;
  /** For the agent backend, when the directory can tell (see AgentDirectory.personalReadiness). */
  agent?: AgentReadiness['agent'];
  gateway?: boolean;
}

/** One of the user's projects as the personal agent section lists it. */
export interface PersonalAgentProject extends ReviewStanding {
  project: Project;
  openFindings: number;
  verificationRequired: number;
}

export interface PersonalAgentWaiting {
  /** The turn of the question, as on its stored message. */
  turnId: string;
  /** The chat the question was asked in. */
  chatId: string;
  ahead: number;
}

/**
 * The user's own agent for all of their projects. Each question is answered from the records
 * of every project the user owns (in the site's current mode) and from nobody else's.
 */
export interface PersonalAgentService {
  /** Never throws for an agent outage. */
  status(userId: string): Promise<PersonalAgentStatus>;
  /**
   * Stores the question and its answer or answers, and returns the answers. Never throws for
   * an agent outage: the reply then has source "outage" plus a "records" answer. Throws
   * ValidationError when the question is not text of 1 to 2000 characters.
   */
  ask(user: User, question: unknown, chat?: ChatChoice): Promise<PersonalAgentMessage[]>;
  /**
   * Stores the question and returns it at once; the answer is stored when it is ready, as with
   * `ask`. Questions are answered in the order they came. Throws ValidationError like `ask`,
   * before anything is stored. A failure while answering is never thrown to anyone: the
   * question then gets an answer from the records that says so.
   *
   * For both: `chat` says which of the user's chats the question is asked in (see ChatChoice in
   * src/chats); left out, it is the chat with the newest message. Only that chat's earlier
   * exchanges are sent along. Throws NotFoundError, before anything is stored, for a chat that
   * is not one of this user's chats with the personal agent.
   */
  submit(user: User, question: unknown, chat?: ChatChoice): PersonalAgentMessage;
  /**
   * The user's questions that are still being answered or waiting, oldest first. `ahead` counts
   * the questions of anyone that were asked before it and are not answered yet. Kept in this
   * process only: after a restart, a question without an answer is no longer waiting.
   */
  waiting(userId: string): PersonalAgentWaiting[];
  /** Resolves when no question is being answered or waiting. Never rejects. */
  idle(): Promise<void>;
  /**
   * For when the site stops: every question without an answer, and any asked later, is answered
   * from the records at once, with the reason. Resolves when those answers are stored.
   */
  stop(): Promise<void>;
  /**
   * The newest messages of one chat as it is shown (see `page`): oldest first, each question
   * followed by its own answers. Without `chatId`, the chat with the newest message. Empty for a
   * chat that is not this user's.
   */
  history(userId: string, chatId?: string): PersonalAgentMessage[];
  /** The part of one chat that is shown at a time: the newest, or the one with the message `at`. */
  page(userId: string, chatId: string, at?: string): ChatPage<PersonalAgentMessage>;
  /** The user's chats with their personal agent, the one with the newest message first. */
  chats(userId: string, options?: { search?: string; limit?: number }): ChatSummary[];
  /** Null when it is not one of this user's chats with the personal agent. */
  chat(userId: string, chatId: string): Chat | null;
  /** Throws ValidationError for a title that is not 1 to 80 characters of text, NotFoundError when it is not the user's chat. */
  renameChat(userId: string, chatId: string, title: unknown): Chat;
  /** Removes the chat and its messages. Throws NotFoundError like `renameChat`, and ValidationError while a question asked in it has no answer yet. */
  deleteChat(userId: string, chatId: string): void;
  /** The projects whose records the agent is given, in the order the projects page lists them. */
  projects(userId: string): PersonalAgentProject[];
}

// =======================================================================================
// Stats (src/stats)
// =======================================================================================

export type StatsPeriodId = '7d' | '30d' | 'all';
/** Who used the tokens: the reviews' checks, or the answers of the personal agent or of the projects' assistants. */
export type TokenUseSource = 'reviews' | TokenSource;

/**
 * The reviews of a period whose tokens are not, or not all, in its sums. A review is counted once
 * at most, and only when it asked for a check that uses a model.
 */
export interface ReviewGaps {
  /** The lab reported no numbers: an older worker, or a review from before they were recorded. */
  notReported: number;
  /** Their stored numbers cannot be read. */
  unreadable: number;
  /** Interrupted and started again: only the numbers of the latest attempt are kept. */
  earlierAttemptsLost: number;
}

/** The user's token use, per period and per source. Every period lists every source, in the same order. */
export interface TokenUseStat {
  periods: Array<{ id: StatsPeriodId; rows: Array<TokenSum & { source: TokenUseSource }>; total: TokenSum; reviewGaps: ReviewGaps }>;
  /** When the first answer of an agent or assistant was counted. Null: none has been, so only reviews are in the numbers. */
  answersCountedSince: string | null;
}

/** One of the two files Hermes keeps an agent's memory in, as the agent wrote it. */
export interface AgentMemoryFile {
  /** `notes`: the agent's own notes. `user`: what the agent knows about its user. */
  id: 'notes' | 'user';
  /** The entries, in the file's order. Empty when nothing has been written. */
  entries: string[];
  /** How full the file is, counted the way Hermes counts it against `limit`. */
  characters: number;
  limit: number;
  /** The file is longer than what was read of it, so the entries and the count are of its start only. */
  truncated: boolean;
}

/** The memory of the user's agents: the personal agent first, then one per project. Read-only by nature: nothing here is ever written back. */
export interface AgentMemoryStat {
  agents: Array<{
    /** Null for the personal agent. */
    project: { id: string; repoFullName: string } | null;
    /** False while the agent does not exist yet: it is made with the first question. */
    setUp: boolean;
    files: AgentMemoryFile[];
  }>;
  /** Projects left out because one read covers only so many agents. */
  projectsNotShown: number;
}

/** What the user's agents hold on the agent host. */
export interface StorageStat {
  usedBytes: number;
  /** False: it is not known that everything was counted, so the user holds at least `usedBytes`. */
  complete: boolean;
  /** The most the user may hold. Null when the site sets no limit (agents kept without containers). */
  capBytes: number | null;
  measuredAt: string;
}

/** What one card of the stats page shows. A new stat is a new member here, a source for it (src/stats) and a view (src/web/views/stats.ts). */
export type StatData = { kind: 'tokens'; tokens: TokenUseStat } | { kind: 'memory'; memory: AgentMemoryStat } | { kind: 'storage'; storage: StorageStat };

/** One card. `data` is null when it could not be loaded; `unavailable` then says why, in a sentence for the user. */
export interface StatCard {
  id: string;
  title: string;
  data: StatData | null;
  unavailable: string | null;
}

export interface StatsService {
  /**
   * The user's own stats, one card per stat, in a fixed order. Every read is by this user's id.
   * Never throws: a card that cannot be loaded says so, and the others are unaffected.
   */
  cards(user: User): Promise<StatCard[]>;
}

export type { Finding, FindingEvent, FindingWithEvents, Project, Run, RunReport, User };
