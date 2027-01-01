import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Services } from '../../compose.ts';
import { findSelectableCheck } from '../../checks/catalog.ts';
import {
  AccessRevokedError,
  AppError,
  GitHubAccessInconclusiveError,
  GitHubAuthRequiredError,
  LabRejectedError,
  LabUnavailableError,
  NotFoundError,
  RepoNotApprovedError,
  ReviewLimitError,
  ValidationError,
} from '../../core/errors.ts';
import { CHAT_LIST_LIMIT, NEW_CHAT, chatOfOldPage, searchText } from '../../chats/index.ts';
import type { ChatChoice } from '../../chats/index.ts';
import { isId } from '../../core/ids.ts';
import { checkRefKey } from '../../lab/contract.ts';
import type { CommitInfo, RepoRef, Store } from '../../core/ports.ts';
import type { Chat, ChatSummary, CheckRef, Citation, FindingWithEvents, Project, Run, User } from '../../core/types.ts';
import { GITHUB_UNAVAILABLE } from '../errors.ts';
import { DismissalConflictError, dismissFinding, restoreFinding } from '../../reviews/dismissal.ts';
import { labWaitNotes } from '../../reviews/lab-wait.ts';
import { AMBIGUOUS_RESULT_NOTE, WEAK_RESULT_NOTE, dispositionOf, resolverOf, weakResultForEvent } from '../../reviews/disposition.ts';
import { RESOLVED_EVENTS } from '../../reviews/history.ts';
import { UNCONFIRMED_SESSION_WARNING } from '../../reviews/reliability.ts';
import { reviewStanding, verdictsOf } from '../../reviews/verdicts.ts';
import { RUNS_SCANNED_FOR_LAST_REVIEW, sinceReview } from '../../reviews/since-review.ts';
import type { SinceReviewWithDistance } from '../../reviews/since-review.ts';
import { collectProjectExport, collectRunExport, exportFileName, problemOf, projectExportMarkdown, runExportMarkdown } from '../../reviews/export.ts';
import { formField, idParam, newRequestToken, pageContext, requireAuth, requirePost, sendHtml, textField } from '../context.ts';
import { formatTime, shortSha } from '../labels.ts';
import { renderAssistant } from '../views/assistant.ts';
import { NEWEST_MESSAGE_ID, chatHref } from '../views/chats.ts';
import type { ChatChoiceView, ChatListView } from '../views/chats.ts';
import { renderCompare } from '../views/compare.ts';
import type { DismissalFailure } from '../views/dismissal.ts';
import { renderExport } from '../views/export.ts';
import { renderFinding } from '../views/finding.ts';
import { renderPersonalAgent } from '../views/personal-agent.ts';
import { renderProject } from '../views/project.ts';
import { chosenCommit } from '../views/project.ts';
import type { CommitListState, ProjectView, ReviewSelection } from '../views/project.ts';
import { renderProjects } from '../views/projects.ts';
import type { ProjectsView, RepoListState } from '../views/projects.ts';
import { renderRun } from '../views/run.ts';
import { renderStats } from '../views/stats.ts';

/** Warn only about the result and observation that actually backed each recorded fix. */
export function findingEventWarnings(store: Store, userId: string, record: FindingWithEvents): Map<string, string> {
  const warnings = new Map<string, string>();
  const reports = new Map<string, ReturnType<Store['getRunReport']>>();
  for (const event of record.events) {
    if (!RESOLVED_EVENTS.has(event.type) || event.projectId !== record.finding.projectId) continue;
    if (!reports.has(event.runId)) reports.set(event.runId, store.getRunReport(userId, event.runId));
    const report = reports.get(event.runId) ?? null;
    if (report && (report.run.projectId !== record.finding.projectId || report.project.id !== record.finding.projectId)) continue;
    const weak = weakResultForEvent(record, report, event);
    if (weak) warnings.set(event.id, weak === 'session' ? `${WEAK_RESULT_NOTE} ${UNCONFIRMED_SESSION_WARNING}` : weak === 'ambiguous' ? AMBIGUOUS_RESULT_NOTE : WEAK_RESULT_NOTE);
  }
  return warnings;
}

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const REPO_ID_PATTERN = /^[0-9]{1,15}$/;

type Message = { kind: 'info' | 'warning' | 'error'; text: string };

function params(request: FastifyRequest): Record<string, string | undefined> {
  return (request.params ?? {}) as Record<string, string | undefined>;
}

export function ownedProject(services: Services, userId: string, rawId: unknown): Project {
  const projectId = idParam(rawId, 'prj');
  const project = services.store.getProject(userId, projectId);
  if (!project || project.mode !== services.config.mode) throw new NotFoundError();
  return project;
}

export function repoRefOf(project: Project): RepoRef {
  return { id: project.repoId, fullName: project.repoFullName, private: false, defaultBranch: project.defaultBranch, installationId: project.installationId };
}

/** Parses `id@version` values from the form against the checks a new review may ask for. */
export function parseCheckRefs(value: unknown): CheckRef[] {
  const list = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (list.length === 0) throw new ValidationError('Choose at least one check');
  return list.map((item) => {
    if (typeof item !== 'string') throw new ValidationError('Unknown check');
    const match = /^([a-z][a-z0-9-]{2,48})@([0-9]{1,4})$/.exec(item);
    const ref = match ? { id: match[1] as string, version: match[2] as string } : null;
    if (!ref || !findSelectableCheck(ref)) throw new ValidationError('Unknown check');
    return ref;
  });
}

/** Errors from starting a review that are shown on the page it was started from, with their status code. `listed`: where that page's reader finds a refused one. */
export function reviewErrorMessage(err: unknown, listed = 'below'): { status: number; text: string } | null {
  if (err instanceof ValidationError) return { status: 400, text: err.message };
  if (err instanceof AccessRevokedError) return { status: 409, text: 'Access to this repository was revoked, so the review was not started. Recheck access once the GitHub App can read the repository again.' };
  if (err instanceof RepoNotApprovedError) return { status: 403, text: "This repository is not on the operator's approved list, so the review was not started." };
  if (err instanceof ReviewLimitError) return { status: 429, text: err.message };
  if (err instanceof LabUnavailableError) return { status: 503, text: 'The lab is offline, so the review was not started and nothing was recorded. Reports stay readable.' };
  // Only a review that is already recorded reaches the lab.
  if (err instanceof LabRejectedError) return { status: 502, text: `The lab refused this review (${err.labCode}), so it did not run. It is listed ${listed} as incomplete.` };
  if (err instanceof GitHubAuthRequiredError) return { status: 401, text: 'Your GitHub sign-in has expired. Sign in with GitHub again to start a review.' };
  if (err instanceof GitHubAccessInconclusiveError) return { status: 502, text: `The review was not started and nothing was recorded. ${err.message}` };
  if (err instanceof AppError && err.code === GITHUB_UNAVAILABLE) return { status: 502, text: 'GitHub could not be reached, so the review was not started and nothing was recorded. Try again shortly.' };
  return null;
}

/** Records a repository's current name, default branch and installation when they changed. Same project id and history. */
function refreshProjectRepo(services: Services, user: User, project: Project, repo: RepoRef): Project {
  if (repo.id !== project.repoId) return project;
  if (repo.fullName === project.repoFullName && repo.defaultBranch === project.defaultBranch && repo.installationId === project.installationId) return project;
  services.store.updateProjectRepo(project.id, { repoFullName: repo.fullName, defaultBranch: repo.defaultBranch, installationId: repo.installationId });
  return services.store.getProject(user.id, project.id) ?? project;
}

async function projectsView(services: Services, user: User, message: Message | null): Promise<ProjectsView> {
  let repos: RepoListState;
  let current: RepoRef[] = [];
  try {
    const authorized = await services.github.listAuthorizedRepos(user.id);
    current = [...authorized.repos, ...authorized.notApproved];
    repos = authorized.installationCount === 0 ? { state: 'no_installation', installUrl: services.github.installUrl() } : { state: 'ok', repos: authorized, installUrl: services.github.installUrl() };
  } catch (err) {
    if (err instanceof GitHubAuthRequiredError) repos = { state: 'github_auth' };
    else {
      services.logger.warn(`web: listing repositories failed: ${err instanceof Error ? err.name : 'unknown error'}`);
      repos = { state: 'unavailable' };
    }
  }
  const byId = new Map(current.map((repo) => [repo.id, repo]));
  const projects = services.store.listProjects(user.id, services.config.mode).map((stored) => {
    const repo = byId.get(stored.repoId);
    const project = repo ? refreshProjectRepo(services, user, stored, repo) : stored;
    return {
      project,
      ...reviewStanding(services.store, user.id, project.id),
      openFindings: services.store.listFindings(user.id, project.id, { status: 'open' }).length,
      verificationRequired: services.store.listFindings(user.id, project.id, { status: 'verification_required' }).length,
    };
  });
  return { projects, repos, message };
}

/** The `runs_before` cursor of a project page or the project endpoint: a run id, or absent for the newest runs. */
export function runsCursor(query: unknown): string | undefined {
  const value = ((query ?? {}) as Record<string, unknown>)['runs_before'];
  if (value === undefined || value === '') return undefined;
  if (!isId(value, 'run')) throw new ValidationError('runs_before must be a run id');
  return value;
}

/** Which part of the run history a project page shows. */
interface HistoryQuery {
  before?: string;
  /** The run chosen as comparison base, kept while the person moves between pages. */
  compareBase?: Run;
}

/** Reads `runs_before` and `compare_base`. The base must be a run of this project. */
function historyQuery(services: Services, userId: string, projectId: string, query: unknown): HistoryQuery {
  const before = runsCursor(query);
  const value = ((query ?? {}) as Record<string, unknown>)['compare_base'];
  if (value === undefined || value === '') return { before };
  if (!isId(value, 'run')) throw new ValidationError('compare_base must be a run id');
  const compareBase = services.store.getRun(userId, value);
  if (!compareBase || compareBase.projectId !== projectId) throw new NotFoundError();
  return { before, compareBase };
}

/** The commit the address of a project page asks to have chosen in the review form (`commit`), or null. */
function commitQuery(query: unknown): ReviewSelection | null {
  const value = ((query ?? {}) as Record<string, unknown>)['commit'];
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !SHA_PATTERN.test(value)) throw new ValidationError('commit must be a full 40-character commit id');
  return { commitSha: value, checks: null };
}

/** What the newest commit has over the last review. A count that cannot be had is left out: the page is not worth less for it. */
async function sinceLastReview(services: Services, user: User, project: Project, repo: RepoRef, newest: CommitInfo | undefined): Promise<SinceReviewWithDistance | null> {
  const since = sinceReview(services.store.listRuns(user.id, project.id, { limit: RUNS_SCANNED_FOR_LAST_REVIEW }), newest, (runIds) => services.store.listRunOutcomes(user.id, runIds));
  if (since === null) return null;
  if (since.reviewed) return { ...since, distance: null };
  try {
    return { ...since, distance: await services.github.commitsSince(user.id, repo, since.review.commitSha, since.newest.sha) };
  } catch (err) {
    services.logger.warn(`web: counting the commits since the last review failed: ${err instanceof Error ? err.name : 'unknown error'}`);
    return { ...since, distance: null };
  }
}

async function projectView(services: Services, user: User, stored: Project, message: Message | null, history: HistoryQuery = {}, selection: ReviewSelection | null = null): Promise<ProjectView> {
  let lab: ProjectView['lab'];
  try {
    const status = await services.reviews.labStatus();
    lab = { online: status.online, detail: status.detail, checks: status.checks?.map(checkRefKey) ?? null };
  } catch {
    lab = { online: false, detail: null, checks: null };
  }
  let project = stored;
  let commits: CommitListState = { state: 'not_loaded' };
  let preview: ProjectView['preview'] = null;
  let since: SinceReviewWithDistance | null = null;
  if (project.accessState !== 'revoked') {
    // The picker uses the repository as GitHub has it now (resolved by id), not the name and default
    // branch saved when it was added, and the saved ones are brought up to date.
    try {
      const repo = await services.github.checkRepoAccess(user.id, project.repoId);
      if (repo === null) {
        commits = { state: 'no_access' };
      } else {
        project = refreshProjectRepo(services, user, project, repo);
        const listed = await services.github.listCommits(user.id, repo, { limit: 30 });
        commits = { state: 'ok', commits: listed };
        const chosen = chosenCommit(commits, selection);
        [since, preview] = await Promise.all([
          sinceLastReview(services, user, project, repo, listed[0]),
          // Without the lab no review can start, so there is nothing to warn about.
          chosen && lab.online ? services.reviews.previewReview(user, repo, chosen.sha) : null,
        ]);
      }
    } catch (err) {
      if (err instanceof GitHubAuthRequiredError) commits = { state: 'github_auth' };
      else if (err instanceof RepoNotApprovedError) commits = { state: 'not_approved' };
      else if (err instanceof GitHubAccessInconclusiveError) commits = { state: 'inconclusive', reason: err.message };
      else commits = { state: 'unavailable' };
    }
  }
  const runsBefore = history.before;
  const page = services.store.listRunsPage(user.id, project.id, { before: runsBefore });
  const active = services.reviews.activeReviews(user.id);
  const { latestRun, latestFinished } = reviewStanding(services.store, user.id, project.id);
  const shown = [...page.runs, latestRun].filter((run) => run !== null);
  return {
    project,
    lab,
    runs: page.runs,
    runsBefore: runsBefore ?? null,
    nextRunsBefore: page.nextBefore,
    compareBase: history.compareBase ?? null,
    latestRun,
    verdicts: verdictsOf(services.store, user.id, shown),
    latestFinished,
    active: { reviews: active.runs.map((run) => ({ run, repoFullName: services.store.getProject(user.id, run.projectId)?.repoFullName ?? '' })), limit: active.limit },
    findings: services.store.listFindings(user.id, project.id),
    commits,
    since,
    checks: services.reviews.listChecks(),
    preview,
    requestToken: newRequestToken(),
    repeatToken: newRequestToken(),
    message,
    selection,
  };
}

async function sendProjectPage(
  services: Services,
  request: FastifyRequest,
  reply: FastifyReply,
  user: User,
  projectId: string,
  message: Message | null,
  status = 200,
  history: HistoryQuery = {},
  selection: ReviewSelection | null = null,
) {
  const project = ownedProject(services, user.id, projectId);
  return sendHtml(reply, renderProject(pageContext(services, request), await projectView(services, user, project, message, history, selection)), status);
}

/**
 * The repository a cited run or finding belongs to, from the user's own records in the current
 * mode. Null for anything else, such as another user's id. A conversation often cites the same
 * record again, so each is looked up once per page.
 */
function citationProjects(services: Services, userId: string): (citation: Citation) => string | null {
  const { store, config } = services;
  const known = new Map<string, string | null>();
  return ({ type, id }) => {
    const seen = known.get(id);
    if (seen !== undefined) return seen;
    const projectId = type === 'run' ? store.getRun(userId, id)?.projectId : store.getFinding(userId, id)?.finding.projectId;
    const project = projectId ? store.getProject(userId, projectId) : null;
    const name = project && project.mode === config.mode ? project.repoFullName : null;
    known.set(id, name);
    return name;
  };
}

/** What was asked of a chat and not done: a question that was not accepted (what the person typed is kept), or a title or a delete. */
interface ChatFailure {
  refused?: { reason: string; question: string };
  /** The question was refused because nothing says which chat it is for: the page asks. */
  whichChat?: true;
  problem?: string;
}

/** A question from a page that was open before chats existed, for which no chat can be named (see chatOfOldPage). */
const whichChat = (question: string): ChatFailure => ({
  refused: { reason: 'It came from a page that was opened before the site kept separate chats, and the site cannot tell which chat it belongs to. Choose the chat below.', question },
  whichChat: true,
});
/** 409: nothing is wrong with a question that only lacks its chat. */
const failureStatus = (failure: ChatFailure | null): number => (failure === null ? 200 : failure.whichChat ? 409 : 400);

/** The most chats a list shows when it is asked for in full. */
const ALL_CHATS_LIMIT = 500;
const PERSONAL_CHATS = '/agent';
const assistantChats = (project: Project): string => `/projects/${project.id}/assistant`;

/** The list of chats beside a chat, searched and cut as the address asks (`q`, `all`). */
function chatList(
  base: string,
  list: (options: { search?: string; limit: number }) => ChatSummary[],
  current: Chat | null,
  request: FastifyRequest,
  answering: ReadonlySet<string>,
): ChatListView {
  const query = (request.query ?? {}) as Record<string, unknown>;
  const search = searchText(query['q']);
  const all = query['all'] === '1';
  const limit = all ? ALL_CHATS_LIMIT : CHAT_LIST_LIMIT;
  const listed = list({ ...(search ? { search } : {}), limit: limit + 1 });
  return { base, chats: listed.slice(0, limit), current, search: search ?? '', more: listed.length > limit, all, answering };
}

/** The message whose part of the chat the address asks for (`at`), or undefined for the newest part. */
function askedMessage(request: FastifyRequest): string | undefined {
  const at = ((request.query ?? {}) as Record<string, unknown>)['at'];
  return typeof at === 'string' ? at : undefined;
}

/** Every chat a question can be put into, to choose from. */
function chatsToChoose(list: (options: { limit: number }) => ChatSummary[]): ChatChoiceView {
  const listed = list({ limit: ALL_CHATS_LIMIT + 1 });
  return { chats: listed.slice(0, ALL_CHATS_LIMIT), more: listed.length > ALL_CHATS_LIMIT };
}

/** What a person typed into a form field, to show it again when it was not accepted. */
function typedField(body: unknown, name: string): string {
  const typed = formField(body, name);
  return typeof typed === 'string' ? typed : '';
}

/** A question as the form sent it. A browser sends each line break as two characters but counts it as one against the form's limit. */
const questionField = (body: unknown): string => textField(body, 'question', 'The question').replace(/\r\n/g, '\n');

/** The personal agent page with one chat open; `chat` null is the page of a new chat. */
async function sendPersonalAgentPage(services: Services, request: FastifyRequest, reply: FastifyReply, user: User, chat: Chat | null, failure: ChatFailure | null = null) {
  const { personalAgent } = services;
  const waiting = personalAgent.waiting(user.id);
  const page = chat ? personalAgent.page(user.id, chat.id, askedMessage(request)) : undefined;
  return sendHtml(
    reply,
    renderPersonalAgent(pageContext(services, request), {
      status: await personalAgent.status(user.id),
      projects: personalAgent.projects(user.id),
      chats: chatList(PERSONAL_CHATS, (options) => personalAgent.chats(user.id, options), chat, request, new Set(waiting.map((w) => w.chatId))),
      messages: page?.messages ?? [],
      part: page,
      waiting,
      projectOf: citationProjects(services, user.id),
      refused: failure?.refused ?? null,
      whichChat: failure?.whichChat ? chatsToChoose((options) => personalAgent.chats(user.id, options)) : null,
      problem: failure?.problem ?? null,
    }),
    failureStatus(failure),
  );
}

/** A project's assistant page with one chat open; `chat` null is the page of a new chat. */
async function sendAssistantPage(services: Services, request: FastifyRequest, reply: FastifyReply, user: User, project: Project, chat: Chat | null, failure: ChatFailure | null = null) {
  const { assistant } = services;
  const page = chat ? assistant.page(user.id, project.id, chat.id, askedMessage(request)) : undefined;
  return sendHtml(
    reply,
    renderAssistant(pageContext(services, request), {
      project,
      status: await assistant.status(user.id, project.id),
      changes: assistant.whatChanged(user.id, project.id),
      chats: chatList(assistantChats(project), (options) => assistant.chats(user.id, project.id, options), chat, request, new Set()),
      messages: page?.messages ?? [],
      part: page,
      notes: assistant.listNotes(user.id, project.id),
      refused: failure?.refused ?? null,
      whichChat: failure?.whichChat ? chatsToChoose((options) => assistant.chats(user.id, project.id, options)) : null,
      problem: failure?.problem ?? null,
    }),
    failureStatus(failure),
  );
}

/** A finding of the user in the current mode. Anything else does not exist for them. */
function ownedFinding(services: Services, userId: string, findingId: string): FindingWithEvents {
  const finding = services.store.getFinding(userId, findingId);
  if (!finding) throw new NotFoundError();
  ownedProject(services, userId, finding.finding.projectId);
  return finding;
}

/** Why a form on a finding's page did nothing, shown next to that form. */
interface FindingPageFailure {
  status: number;
  checkFix?: string;
  dismissal?: DismissalFailure;
}

function sendFindingPage(services: Services, request: FastifyRequest, reply: FastifyReply, user: User, findingId: string, failure: FindingPageFailure | null = null): FastifyReply {
  const { store } = services;
  const finding = ownedFinding(services, user.id, findingId);
  const project = ownedProject(services, user.id, finding.finding.projectId);
  const resolver = resolverOf(finding);
  const report = resolver !== null ? store.getRunReport(user.id, resolver) : null;
  const weak = resolver !== null ? weakResultForEvent(finding, report, dispositionOf(finding, resolver)?.event ?? null) : null;
  const warning = weak === 'ambiguous' ? AMBIGUOUS_RESULT_NOTE : weak ? WEAK_RESULT_NOTE : false;
  const seen = { problem: problemOf(finding.finding, store.getRunReport(user.id, finding.finding.lastSeenRunId)), githubWebUrl: services.config.github.webBaseUrl };
  const checkFix = { project, requestToken: newRequestToken(), problem: failure?.checkFix ?? null };
  return sendHtml(reply, renderFinding(pageContext(services, request), finding, warning, findingEventWarnings(store, user.id, finding), seen, checkFix, failure?.dismissal ?? null), failure?.status);
}

interface Export {
  markdown: string;
  fileName: string;
}

/** A run's export under the rules of the run page: synced first, and a 404 for another user's run or another mode's. */
async function runExport(services: Services, userId: string, rawId: unknown): Promise<Export & { runId: string; syncFailed: boolean; labNotes: string[] }> {
  const runId = idParam(rawId, 'run');
  let syncFailed = false;
  try {
    if ((await services.reviews.syncRun(userId, runId)) === null) throw new NotFoundError();
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    services.logger.warn(`web: syncing run ${runId} failed: ${err instanceof Error ? err.name : 'unknown error'}`);
    syncFailed = true;
  }
  const data = collectRunExport(services.store, userId, runId, services.clock.now().toISOString());
  if (!data || data.report.run.mode !== services.config.mode) throw new NotFoundError();
  const { run, project } = data.report;
  return {
    markdown: runExportMarkdown(data, { baseUrl: services.config.publicBaseUrl, syncFailed }),
    fileName: exportFileName(project.repoFullName, shortSha(run.commitSha)),
    runId,
    syncFailed,
    labNotes: labWaitNotes(run, formatTime),
  };
}

function projectExport(services: Services, userId: string, rawId: unknown): Export & { projectId: string } {
  const project = ownedProject(services, userId, rawId);
  const data = collectProjectExport(services.store, userId, project.id, services.clock.now().toISOString());
  if (!data) throw new NotFoundError();
  return { markdown: projectExportMarkdown(data, { baseUrl: services.config.publicBaseUrl }), fileName: exportFileName(project.repoFullName, 'all-findings'), projectId: project.id };
}

function sendMarkdown(reply: FastifyReply, { markdown, fileName }: Export): FastifyReply {
  return reply.type('text/markdown; charset=utf-8').header('content-disposition', `attachment; filename="${fileName}"`).send(markdown);
}

export function registerPageRoutes(app: FastifyInstance, services: Services): void {
  const { store } = services;

  app.get('/projects', async (request, reply) => {
    const { user } = requireAuth(services, request);
    return sendHtml(reply, renderProjects(pageContext(services, request), await projectsView(services, user, null)));
  });

  app.post('/projects', async (request, reply) => {
    const { user } = requirePost(services, request);
    const rawRepoId = formField(request.body, 'repoId');
    const fail = async (status: number, text: string) =>
      sendHtml(reply, renderProjects(pageContext(services, request), await projectsView(services, user, { kind: 'error', text })), status);
    if (typeof rawRepoId !== 'string' || !REPO_ID_PATTERN.test(rawRepoId)) return fail(400, 'Choose a repository to add.');
    let repo: RepoRef | null;
    try {
      repo = await services.github.checkRepoAccess(user.id, Number(rawRepoId));
    } catch (err) {
      const known = reviewErrorMessage(err);
      if (known) return fail(known.status, known.text);
      services.logger.warn(`web: repository access check failed: ${err instanceof Error ? err.name : 'unknown error'}`);
      return fail(502, 'GitHub is unavailable right now, so the repository could not be added. Try again in a few minutes.');
    }
    if (!repo) return fail(403, 'That repository is not available to you through the GitHub App.');
    const project = store.createProject({
      userId: user.id,
      mode: services.config.mode,
      repoId: repo.id,
      repoFullName: repo.fullName,
      installationId: repo.installationId,
      defaultBranch: repo.defaultBranch,
    });
    return reply.redirect(`/projects/${project.id}`, 303);
  });

  app.get('/projects/:projectId', async (request, reply) => {
    const { user } = requireAuth(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    return sendProjectPage(services, request, reply, user, project.id, null, 200, historyQuery(services, user.id, project.id, request.query), commitQuery(request.query));
  });

  // For a browser without scripts: the review form shows what the chosen commit means for the checks.
  app.post('/projects/:projectId/reviews/preview', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const chosen = commitQuery({ commit: formField(request.body, 'commitSha') });
    return reply.redirect(`/projects/${project.id}${chosen ? `?commit=${chosen.commitSha}` : ''}`, 303);
  });

  app.post('/projects/:projectId/reviews', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    // What the user chose stays chosen when the page comes back with an error (with a fresh token).
    const selection: ReviewSelection = { commitSha: null, checks: null };
    try {
      const commitSha = formField(request.body, 'commitSha');
      if (typeof commitSha !== 'string' || !SHA_PATTERN.test(commitSha)) throw new ValidationError('Choose a commit from the list.');
      selection.commitSha = commitSha;
      // Which boxes start ticked depends on the commit. Those of another one are not a choice for this one.
      const shownFor = formField(request.body, 'checksFor');
      if (typeof shownFor === 'string' && SHA_PATTERN.test(shownFor) && shownFor !== commitSha) {
        const text = `No review was started: you chose commit ${shortSha(commitSha)}, and the checks you were shown were for commit ${shortSha(shownFor)}. Below are the ones for ${shortSha(commitSha)}. Look at which are ticked, then start the review.`;
        return sendProjectPage(services, request, reply, user, project.id, { kind: 'warning', text }, 409, undefined, selection);
      }
      const checks = parseCheckRefs(formField(request.body, 'checks'));
      selection.checks = checks.map((c) => `${c.id}@${c.version}`);
      const requestToken = formField(request.body, 'requestToken');
      if (typeof requestToken !== 'string') throw new ValidationError('The form is missing its request token. Reload the page and try again.');
      const run = (await services.reviews.startReview(user, project.id, { commitSha, checks, requestToken })).run;
      return reply.redirect(`/runs/${run.id}`, 303);
    } catch (err) {
      const known = reviewErrorMessage(err);
      if (!known) throw err;
      return sendProjectPage(services, request, reply, user, project.id, { kind: 'error', text: known.text }, known.status, undefined, selection);
    }
  });

  app.post('/projects/:projectId/access/refresh', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const updated = await services.reviews.refreshAccess(user, project.id);
    if (!updated) throw new NotFoundError();
    if (updated.recheck === 'inconclusive') {
      const text = `Access was not rechecked and the state shown is the old one. ${updated.recheckDetail ?? new GitHubAccessInconclusiveError().message}`;
      return sendProjectPage(services, request, reply, user, project.id, { kind: 'warning', text }, 502);
    }
    if (updated.recheck === 'unavailable') {
      // Not a redirect: the person must see that nothing was checked, and that the state shown is the old one.
      const since = updated.accessCheckedAt ? ` The access shown is from the last check, ${formatTime(updated.accessCheckedAt)}.` : '';
      const text = `GitHub could not be reached, so access was not rechecked.${since} Try again in a few minutes.`;
      return sendProjectPage(services, request, reply, user, project.id, { kind: 'warning', text }, 502);
    }
    if (updated.recheck === 'not_approved') {
      return sendProjectPage(services, request, reply, user, project.id, { kind: 'error', text: "This repository is not on the operator's approved list, so access was recorded as revoked." }, 403);
    }
    return reply.redirect(`/projects/${project.id}`, 303);
  });

  app.get('/runs/:runId', async (request, reply) => {
    const { user } = requireAuth(services, request);
    const runId = idParam(params(request)['runId'], 'run');
    let syncFailed = false;
    try {
      if ((await services.reviews.syncRun(user.id, runId)) === null) throw new NotFoundError();
    } catch (err) {
      if (err instanceof NotFoundError) throw err;
      services.logger.warn(`web: syncing run ${runId} failed: ${err instanceof Error ? err.name : 'unknown error'}`);
      syncFailed = true;
    }
    const report = store.getRunReport(user.id, runId);
    if (!report || report.run.mode !== services.config.mode) throw new NotFoundError();
    const changed = new Set(store.listFindingEventsForRun(user.id, runId).map((event) => event.findingId));
    // Older records can name the run that settled a finding without an event that says so.
    for (const finding of store.listFindings(user.id, report.project.id)) if (finding.resolvedRunId === runId) changed.add(finding.id);
    const events = [...changed].map((id) => store.getFinding(user.id, id)).filter((record) => record !== null);

    const previousRunId = store.getPreviousRun(user.id, runId)?.id ?? null;
    return sendHtml(reply, renderRun(pageContext(services, request), { report, syncFailed, events, previousRunId }));
  });

  app.post('/runs/:runId/cancel', async (request, reply) => {
    const { user } = requirePost(services, request);
    const run = await services.reviews.cancelReview(user.id, idParam(params(request)['runId'], 'run'));
    if (!run) throw new NotFoundError();
    return reply.redirect(`/runs/${run.id}`, 303);
  });

  app.get('/runs/:runId/export', async (request, reply) => {
    const { user } = requireAuth(services, request);
    const { runId, markdown, syncFailed, labNotes } = await runExport(services, user.id, params(request)['runId']);
    const view = { heading: 'Export of this review', markdown, syncFailed, labNotes, downloadUrl: `/runs/${runId}/export.md`, back: { href: `/runs/${runId}`, label: 'Back to the review' } };
    return sendHtml(reply, renderExport(pageContext(services, request), view));
  });

  app.get('/runs/:runId/export.md', async (request, reply) => {
    const { user } = requireAuth(services, request);
    return sendMarkdown(reply, await runExport(services, user.id, params(request)['runId']));
  });

  app.get('/projects/:projectId/export', async (request, reply) => {
    const { user } = requireAuth(services, request);
    const { projectId, markdown } = projectExport(services, user.id, params(request)['projectId']);
    const view = { heading: 'Export of all findings', markdown, downloadUrl: `/projects/${projectId}/export.md`, back: { href: `/projects/${projectId}`, label: 'Back to the project' } };
    return sendHtml(reply, renderExport(pageContext(services, request), view));
  });

  app.get('/projects/:projectId/export.md', async (request, reply) => {
    const { user } = requireAuth(services, request);
    return sendMarkdown(reply, projectExport(services, user.id, params(request)['projectId']));
  });

  app.get('/findings/:findingId', async (request, reply) => {
    const { user } = requireAuth(services, request);
    return sendFindingPage(services, request, reply, user, idParam(params(request)['findingId'], 'fnd'));
  });

  app.post('/findings/:findingId/dismiss', async (request, reply) => {
    const { user } = requirePost(services, request);
    const { finding } = ownedFinding(services, user.id, idParam(params(request)['findingId'], 'fnd'));
    try {
      dismissFinding(store, user.id, finding.id, { reason: formField(request.body, 'reason'), note: formField(request.body, 'note') });
    } catch (err) {
      if (!(err instanceof ValidationError || err instanceof DismissalConflictError)) throw err;
      const dismissal = { problem: err.message, reason: typedField(request.body, 'reason'), note: typedField(request.body, 'note') };
      return sendFindingPage(services, request, reply, user, finding.id, { status: err instanceof DismissalConflictError ? 409 : 400, dismissal });
    }
    return reply.redirect(`/findings/${finding.id}`, 303);
  });

  app.post('/findings/:findingId/restore', async (request, reply) => {
    const { user } = requirePost(services, request);
    const { finding } = ownedFinding(services, user.id, idParam(params(request)['findingId'], 'fnd'));
    restoreFinding(store, user.id, finding.id);
    return reply.redirect(`/findings/${finding.id}`, 303);
  });

  app.post('/findings/:findingId/check-fix', async (request, reply) => {
    const { user } = requirePost(services, request);
    const findingId = idParam(params(request)['findingId'], 'fnd');
    try {
      const { run } = await services.reviews.checkFix(user, findingId, textField(request.body, 'requestToken', 'The request token'));
      return reply.redirect(`/runs/${run.id}`, 303);
    } catch (err) {
      const known = reviewErrorMessage(err, 'on the project page');
      if (!known) throw err;
      return sendFindingPage(services, request, reply, user, findingId, { status: known.status, checkFix: known.text });
    }
  });

  app.get('/projects/:projectId/compare', async (request, reply) => {
    const { user } = requireAuth(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (!isId(query['base'], 'run') || !isId(query['head'], 'run')) throw new ValidationError('Choose two runs to compare.');
    const comparison = services.reviews.compareRuns(user.id, query['base'], query['head']);
    if (!comparison || comparison.base.projectId !== project.id) throw new NotFoundError();
    return sendHtml(reply, renderCompare(pageContext(services, request), project.id, project.repoFullName, comparison));
  });

  // ---- the assistant of one project, and its chats --------------------------------------

  /** One of the user's chats with this project's assistant, or a 404 like any other record that is not theirs. */
  const assistantChat = (userId: string, project: Project, rawId: unknown): Chat => {
    const chat = services.assistant.chat(userId, project.id, idParam(rawId, 'chat'));
    if (!chat) throw new NotFoundError();
    return chat;
  };

  /** Asks in a chat and opens it at the answer. The page waits for the answer. `choice` null: the page asks which chat is meant. */
  async function askAssistant(request: FastifyRequest, reply: FastifyReply, choice: (userId: string, project: Project) => { ask: ChatChoice; shown: Chat | null } | null) {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const chat = choice(user.id, project);
    if (chat === null) return sendAssistantPage(services, request, reply, user, project, null, whichChat(typedField(request.body, 'question')));
    try {
      const answers = await services.assistant.ask(user, project.id, questionField(request.body), chat.ask);
      return reply.redirect(`${chatHref(assistantChats(project), answers[0]?.chatId ?? '')}#${NEWEST_MESSAGE_ID}`, 303);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return sendAssistantPage(services, request, reply, user, project, chat.shown, { refused: { reason: err.message, question: typedField(request.body, 'question') } });
    }
  }

  // The chat with the newest message, as the page of the project links to it.
  app.get('/projects/:projectId/assistant', async (request, reply) => {
    const { user } = requireAuth(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    return sendAssistantPage(services, request, reply, user, project, services.assistant.chats(user.id, project.id, { limit: 1 })[0] ?? null);
  });

  app.get('/projects/:projectId/assistant/chats/new', async (request, reply) => {
    const { user } = requireAuth(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    return sendAssistantPage(services, request, reply, user, project, null);
  });

  app.get('/projects/:projectId/assistant/chats/:chatId', async (request, reply) => {
    const { user } = requireAuth(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    return sendAssistantPage(services, request, reply, user, project, assistantChat(user.id, project, params(request)['chatId']));
  });

  // No page of the site sends its question here any more, except one that has been open since
  // before chats existed.
  app.post('/projects/:projectId/assistant/ask', (request, reply) =>
    askAssistant(request, reply, (userId, project) => {
      const ask = chatOfOldPage(store, userId, project.id);
      return ask === null ? null : { ask, shown: ask === NEW_CHAT ? null : assistantChat(userId, project, ask) };
    }),
  );

  app.post('/projects/:projectId/assistant/chats/new/ask', (request, reply) => askAssistant(request, reply, () => ({ ask: NEW_CHAT, shown: null })));

  app.post('/projects/:projectId/assistant/chats/:chatId/ask', (request, reply) =>
    askAssistant(request, reply, (userId, project) => {
      const chat = assistantChat(userId, project, params(request)['chatId']);
      return { ask: chat.id, shown: chat };
    }),
  );

  app.post('/projects/:projectId/assistant/chats/:chatId/rename', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const chat = assistantChat(user.id, project, params(request)['chatId']);
    try {
      services.assistant.renameChat(user.id, project.id, chat.id, formField(request.body, 'title'));
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return sendAssistantPage(services, request, reply, user, project, chat, { problem: `The chat was not renamed. ${err.message}.` });
    }
    return reply.redirect(chatHref(assistantChats(project), chat.id), 303);
  });

  app.post('/projects/:projectId/assistant/chats/:chatId/delete', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const chat = assistantChat(user.id, project, params(request)['chatId']);
    try {
      services.assistant.deleteChat(user.id, project.id, chat.id);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return sendAssistantPage(services, request, reply, user, project, chat, { problem: `The chat was not deleted. ${err.message}` });
    }
    return reply.redirect(assistantChats(project), 303);
  });

  /** Ignore missing, stale or foreign form context rather than redirecting to an unowned chat. */
  const noteReturn = (userId: string, project: Project, body: unknown): string => {
    const base = assistantChats(project);
    const id = formField(body, 'chatId');
    if (id === 'new') return chatHref(base, 'new');
    return isId(id, 'chat') && services.assistant.chat(userId, project.id, id) ? chatHref(base, id) : base;
  };

  app.post('/projects/:projectId/notes', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    services.assistant.addNote(user, project.id, textField(request.body, 'body', 'The note'));
    return reply.redirect(noteReturn(user.id, project, request.body), 303);
  });

  app.post('/projects/:projectId/notes/:noteId/delete', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const noteId = idParam(params(request)['noteId'], 'note');
    if (!services.assistant.listNotes(user.id, project.id).some((n) => n.id === noteId)) throw new NotFoundError();
    services.assistant.deleteNote(user.id, noteId);
    return reply.redirect(noteReturn(user.id, project, request.body), 303);
  });

  // ---- the user's own stats ---------------------------------------------------------------

  // The address names nobody: whose stats these are follows from the session alone. There is no
  // other route here on purpose: the page only shows.
  app.get('/stats', async (request, reply) => {
    const { user } = requireAuth(services, request);
    return sendHtml(reply, renderStats(pageContext(services, request), { cards: await services.stats.cards(user) }));
  });

  // ---- the personal agent, and its chats -------------------------------------------------

  /** One of the user's chats with their personal agent, or a 404 like any other record that is not theirs. */
  const personalChat = (userId: string, rawId: unknown): Chat => {
    const chat = services.personalAgent.chat(userId, idParam(rawId, 'chat'));
    if (!chat) throw new NotFoundError();
    return chat;
  };

  /**
   * Puts a question in line in a chat and opens the chat at it. The answer is not waited for: the
   * page shows the question as waiting. `choice` null: the page asks which chat is meant.
   */
  async function askPersonalAgent(request: FastifyRequest, reply: FastifyReply, choice: (userId: string) => { ask: ChatChoice; shown: Chat | null } | null) {
    const { user } = requirePost(services, request);
    const chat = choice(user.id);
    if (chat === null) return sendPersonalAgentPage(services, request, reply, user, null, whichChat(typedField(request.body, 'question')));
    try {
      const asked = services.personalAgent.submit(user, questionField(request.body), chat.ask);
      return reply.redirect(`${chatHref(PERSONAL_CHATS, asked.chatId ?? '')}#${NEWEST_MESSAGE_ID}`, 303);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return sendPersonalAgentPage(services, request, reply, user, chat.shown, { refused: { reason: err.message, question: typedField(request.body, 'question') } });
    }
  }

  // The header always opens a new conversation; past chats remain in the rail.
  app.get('/agent', async (request, reply) => {
    const { user } = requireAuth(services, request);
    return sendPersonalAgentPage(services, request, reply, user, null);
  });

  app.get('/agent/chats/new', async (request, reply) => {
    const { user } = requireAuth(services, request);
    return sendPersonalAgentPage(services, request, reply, user, null);
  });

  app.get('/agent/chats/:chatId', async (request, reply) => {
    const { user } = requireAuth(services, request);
    return sendPersonalAgentPage(services, request, reply, user, personalChat(user.id, params(request)['chatId']));
  });

  // As with the assistant: only a page that has been open since before chats existed sends here.
  app.post('/agent/ask', (request, reply) =>
    askPersonalAgent(request, reply, (userId) => {
      const ask = chatOfOldPage(store, userId, null);
      return ask === null ? null : { ask, shown: ask === NEW_CHAT ? null : personalChat(userId, ask) };
    }),
  );

  app.post('/agent/chats/new/ask', (request, reply) => askPersonalAgent(request, reply, () => ({ ask: NEW_CHAT, shown: null })));

  app.post('/agent/chats/:chatId/ask', (request, reply) =>
    askPersonalAgent(request, reply, (userId) => {
      const chat = personalChat(userId, params(request)['chatId']);
      return { ask: chat.id, shown: chat };
    }),
  );

  app.post('/agent/chats/:chatId/rename', async (request, reply) => {
    const { user } = requirePost(services, request);
    const chat = personalChat(user.id, params(request)['chatId']);
    try {
      services.personalAgent.renameChat(user.id, chat.id, formField(request.body, 'title'));
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return sendPersonalAgentPage(services, request, reply, user, chat, { problem: `The chat was not renamed. ${err.message}.` });
    }
    return reply.redirect(chatHref(PERSONAL_CHATS, chat.id), 303);
  });

  app.post('/agent/chats/:chatId/delete', async (request, reply) => {
    const { user } = requirePost(services, request);
    const chat = personalChat(user.id, params(request)['chatId']);
    try {
      services.personalAgent.deleteChat(user.id, chat.id);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return sendPersonalAgentPage(services, request, reply, user, chat, { problem: `The chat was not deleted. ${err.message}` });
    }
    return reply.redirect(PERSONAL_CHATS, 303);
  });
}
