import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Services } from '../../compose.ts';
import { findCatalogEntry } from '../../checks/catalog.ts';
import {
  AccessRevokedError,
  AppError,
  GitHubAuthRequiredError,
  LabRejectedError,
  LabUnavailableError,
  NotFoundError,
  RepoNotApprovedError,
  ValidationError,
} from '../../core/errors.ts';
import { isId } from '../../core/ids.ts';
import type { RepoRef } from '../../core/ports.ts';
import type { CheckRef, Project, User } from '../../core/types.ts';
import { GITHUB_UNAVAILABLE } from '../errors.ts';
import { formField, idParam, newRequestToken, pageContext, requireAuth, requirePost, sendHtml, textField } from '../context.ts';
import { renderAssistant } from '../views/assistant.ts';
import { renderCompare } from '../views/compare.ts';
import { renderFinding } from '../views/finding.ts';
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

/** Parses `id@version` values from the form against the catalog. */
export function parseCheckRefs(value: unknown): CheckRef[] {
  const list = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (list.length === 0) throw new ValidationError('Choose at least one check');
  return list.map((item) => {
    if (typeof item !== 'string') throw new ValidationError('Unknown check');
    const match = /^([a-z][a-z0-9-]{2,48})@([0-9]{1,4})$/.exec(item);
    const ref = match ? { id: match[1] as string, version: match[2] as string } : null;
    if (!ref || !findCatalogEntry(ref)) throw new ValidationError('Unknown check');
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
  if (err instanceof AppError && err.code === GITHUB_UNAVAILABLE) return { status: 502, text: 'GitHub could not be reached, so the review was not started and nothing was recorded. Try again shortly.' };
  return null;
}

async function projectsView(services: Services, user: User, message: Message | null): Promise<ProjectsView> {
  const projects = services.store.listProjects(user.id, services.config.mode).map((project) => ({
    project,
    lastRun: services.store.listRuns(user.id, project.id, { limit: 1 })[0] ?? null,
    openFindings: services.store.listFindings(user.id, project.id, { status: 'open' }).length,
  }));
  let repos: RepoListState;
  try {
    const authorized = await services.github.listAuthorizedRepos(user.id);
    repos = authorized.installationCount === 0 ? { state: 'no_installation', installUrl: services.github.installUrl() } : { state: 'ok', repos: authorized, installUrl: services.github.installUrl() };
  } catch (err) {
    if (err instanceof GitHubAuthRequiredError) repos = { state: 'github_auth' };
    else {
      services.logger.warn(`web: listing repositories failed: ${err instanceof Error ? err.name : 'unknown error'}`);
      repos = { state: 'unavailable' };
    }
  }
  return { projects, repos, message };
}

async function projectView(services: Services, user: User, project: Project, message: Message | null, selection: ReviewSelection | null = null): Promise<ProjectView> {
  let lab: ProjectView['lab'];
  try {
    lab = await services.reviews.labStatus();
  } catch {
    lab = { online: false, detail: null };
  }
  let commits: CommitListState = { state: 'not_loaded' };
  if (project.accessState !== 'revoked') {
    try {
      commits = { state: 'ok', commits: await services.github.listCommits(user.id, repoRefOf(project), { limit: 30 }) };
    } catch (err) {
      commits = err instanceof GitHubAuthRequiredError ? { state: 'github_auth' } : { state: 'unavailable' };
    }
  }
  return {
    project,
    lab,
    runs: services.store.listRuns(user.id, project.id),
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
  selection: ReviewSelection | null = null,
) {
  const project = ownedProject(services, user.id, projectId);
  return sendHtml(reply, renderProject(pageContext(services, request), await projectView(services, user, project, message, selection)), status);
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
    return sendProjectPage(services, request, reply, user, params(request)['projectId'] ?? '', null);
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
      return sendProjectPage(services, request, reply, user, project.id, { kind: 'error', text: known.text }, known.status, selection);
    }
  });

  app.post('/projects/:projectId/access/refresh', async (request, reply) => {
    const { user } = requirePost(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const updated = await services.reviews.refreshAccess(user, project.id);
    if (!updated) throw new NotFoundError();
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
    const runs = store.listRuns(user.id, report.project.id);
    const index = runs.findIndex((r) => r.id === runId);
    const previousRunId = index >= 0 ? (runs[index + 1]?.id ?? null) : null;
    return sendHtml(reply, renderRun(pageContext(services, request), { report, syncFailed, events, previousRunId }));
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
        status: await assistant.status(),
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
}
