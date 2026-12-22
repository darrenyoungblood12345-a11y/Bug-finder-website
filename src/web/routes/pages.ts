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
  ValidationError,
} from '../../core/errors.ts';
import { isId } from '../../core/ids.ts';
import { checkRefKey } from '../../lab/contract.ts';
import type { RepoRef } from '../../core/ports.ts';
import type { CheckRef, Citation, Project, Run, User } from '../../core/types.ts';
import { GITHUB_UNAVAILABLE } from '../errors.ts';
import { collectProjectExport, collectRunExport, exportFileName, projectExportMarkdown, runExportMarkdown } from '../../reviews/export.ts';
import { formField, idParam, newRequestToken, pageContext, requireAuth, requirePost, sendHtml, textField } from '../context.ts';
import { formatTime, shortSha } from '../labels.ts';
import { renderAssistant } from '../views/assistant.ts';
import { renderCompare } from '../views/compare.ts';
import { renderExport } from '../views/export.ts';
import { renderFinding } from '../views/finding.ts';
import { NEWEST_MESSAGE_ID, renderPersonalAgent } from '../views/personal-agent.ts';
import { renderProject } from '../views/project.ts';
import type { CommitListState, ProjectView, ReviewSelection } from '../views/project.ts';
import { renderProjects } from '../views/projects.ts';
import type { ProjectsView, RepoListState } from '../views/projects.ts';
import { renderRun } from '../views/run.ts';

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

/** Errors from starting a review that are shown on the project page, with their status code. */
export function reviewErrorMessage(err: unknown): { status: number; text: string } | null {
  if (err instanceof ValidationError) return { status: 400, text: err.message };
  if (err instanceof AccessRevokedError) return { status: 409, text: 'Access to this repository was revoked, so the review was not started. Recheck access once the GitHub App can read the repository again.' };
  if (err instanceof RepoNotApprovedError) return { status: 403, text: "This repository is not on the operator's approved list, so the review was not started." };
  if (err instanceof LabUnavailableError) return { status: 503, text: 'The lab is offline, so the review was not started and nothing was recorded. Reports stay readable.' };
  if (err instanceof LabRejectedError) return { status: 502, text: `The lab refused this review (${err.labCode}). Nothing was recorded.` };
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
      lastRun: services.store.listRuns(user.id, project.id, { limit: 1 })[0] ?? null,
      openFindings: services.store.listFindings(user.id, project.id, { status: 'open' }).length,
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
  if (project.accessState !== 'revoked') {
    // The picker uses the repository as GitHub has it now (resolved by id), not the name and default
    // branch saved when it was added, and the saved ones are brought up to date.
    try {
      const repo = await services.github.checkRepoAccess(user.id, project.repoId);
      if (repo === null) {
        commits = { state: 'no_access' };
      } else {
        project = refreshProjectRepo(services, user, project, repo);
        commits = { state: 'ok', commits: await services.github.listCommits(user.id, repo, { limit: 30 }) };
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
  return {
    project,
    lab,
    runs: page.runs,
    runsBefore: runsBefore ?? null,
    nextRunsBefore: page.nextBefore,
    compareBase: history.compareBase ?? null,
    latestRun: runsBefore === undefined ? (page.runs[0] ?? null) : (services.store.listRuns(user.id, project.id, { limit: 1 })[0] ?? null),
    findings: services.store.listFindings(user.id, project.id),
    commits,
    checks: services.reviews.listChecks(),
    requestToken: newRequestToken(),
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

/** `refused` is a question that was not accepted: the reason is shown and what the person typed is kept. */
async function sendPersonalAgentPage(services: Services, request: FastifyRequest, reply: FastifyReply, user: User, refused: { reason: string; question: string } | null = null) {
  const { personalAgent } = services;
  return sendHtml(
    reply,
    renderPersonalAgent(pageContext(services, request), {
      status: await personalAgent.status(user.id),
      projects: personalAgent.projects(user.id),
      messages: personalAgent.history(user.id),
      waiting: personalAgent.waiting(user.id),
      projectOf: citationProjects(services, user.id),
      refused,
    }),
    refused ? 400 : 200,
  );
}

interface Export {
  markdown: string;
  fileName: string;
}

/** A run's export under the rules of the run page: synced first, and a 404 for another user's run or another mode's. */
async function runExport(services: Services, userId: string, rawId: unknown): Promise<Export & { runId: string; syncFailed: boolean; labUnreachableSince: string | null }> {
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
    labUnreachableSince: run.labUnreachableSince,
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
    return sendProjectPage(services, request, reply, user, project.id, null, 200, historyQuery(services, user.id, project.id, request.query));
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
    const titles = new Map<string, string>();
    const events = store.listFindingEventsForRun(user.id, runId).map((event) => {
      if (!titles.has(event.findingId)) titles.set(event.findingId, store.getFinding(user.id, event.findingId)?.finding.title ?? 'Finding');
      return { event, findingTitle: titles.get(event.findingId) as string };
    });
    const previousRunId = store.getPreviousRun(user.id, runId)?.id ?? null;
    return sendHtml(reply, renderRun(pageContext(services, request), { report, syncFailed, events, previousRunId }));
  });

  app.get('/runs/:runId/export', async (request, reply) => {
    const { user } = requireAuth(services, request);
    const { runId, markdown, syncFailed, labUnreachableSince } = await runExport(services, user.id, params(request)['runId']);
    const view = { heading: 'Export of this review', markdown, syncFailed, labUnreachableSince, downloadUrl: `/runs/${runId}/export.md`, back: { href: `/runs/${runId}`, label: 'Back to the review' } };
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
    const finding = store.getFinding(user.id, idParam(params(request)['findingId'], 'fnd'));
    if (!finding) throw new NotFoundError();
    return sendHtml(reply, renderFinding(pageContext(services, request), finding));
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

  app.get('/projects/:projectId/assistant', async (request, reply) => {
    const { user } = requireAuth(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const { assistant } = services;
    return sendHtml(
      reply,
      renderAssistant(pageContext(services, request), {
        project,
        status: await assistant.status(user.id, project.id),
        changes: assistant.whatChanged(user.id, project.id),
        messages: assistant.history(user.id, project.id),
        notes: assistant.listNotes(user.id, project.id),
      }),
    );
  });

  app.post('/projects/:projectId/assistant/ask', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    await services.assistant.ask(user, project.id, textField(request.body, 'question', 'The question'));
    return reply.redirect(`/projects/${project.id}/assistant`, 303);
  });

  app.post('/projects/:projectId/notes', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    services.assistant.addNote(user, project.id, textField(request.body, 'body', 'The note'));
    return reply.redirect(`/projects/${project.id}/assistant`, 303);
  });

  app.post('/projects/:projectId/notes/:noteId/delete', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const noteId = idParam(params(request)['noteId'], 'note');
    if (!services.assistant.listNotes(user.id, project.id).some((n) => n.id === noteId)) throw new NotFoundError();
    services.assistant.deleteNote(user.id, noteId);
    return reply.redirect(`/projects/${project.id}/assistant`, 303);
  });

  app.get('/agent', async (request, reply) => {
    const { user } = requireAuth(services, request);
    return sendPersonalAgentPage(services, request, reply, user);
  });

  app.post('/agent/ask', async (request, reply) => {
    const { user } = requirePost(services, request);
    try {
      // A browser sends each line break as two characters but counts it as one against the form's limit.
      const question = textField(request.body, 'question', 'The question').replace(/\r\n/g, '\n');
      // The answer is not waited for: the question waits in line, and the page shows it as waiting.
      services.personalAgent.submit(user, question);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      const typed = formField(request.body, 'question');
      return sendPersonalAgentPage(services, request, reply, user, { reason: err.message, question: typeof typed === 'string' ? typed : '' });
    }
    return reply.redirect(`/agent#${NEWEST_MESSAGE_ID}`, 303);
  });
}
