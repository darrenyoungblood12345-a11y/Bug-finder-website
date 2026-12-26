import type { AuthorizedRepos } from '../../core/ports.ts';
import type { Project } from '../../core/types.ts';
import { zeroFindingsNote } from '../../reviews/verdicts.ts';
import type { ReviewStanding } from '../../reviews/verdicts.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { formatTime, runResultBadge, shortSha } from '../labels.ts';
import { csrfField, layout, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';

export interface ProjectSummary extends ReviewStanding {
  project: Project;
  openFindings: number;
  verificationRequired: number;
}

export type RepoListState =
  | { state: 'ok'; repos: AuthorizedRepos; installUrl: string | null }
  | { state: 'no_installation'; installUrl: string | null }
  | { state: 'github_auth' }
  | { state: 'unavailable' };

export interface ProjectsView {
  projects: ProjectSummary[];
  repos: RepoListState;
  message: { kind: 'info' | 'warning' | 'error'; text: string } | null;
}

function projectTable(projects: ProjectSummary[]): SafeHtml {
  if (projects.length === 0) return html`<p class="muted">No repositories added yet. Add one below to start a review.</p>`;
  return html`<div class="table-scroll" role="region" aria-label="Your projects" tabindex="0"><table class="table">
    <thead><tr><th>Repository</th><th>Last run</th><th>Open findings</th><th>Verification required</th></tr></thead>
    <tbody>
      ${projects.map(
        ({ project, latestRun, latestRunVerdicts, latestFinished, openFindings, verificationRequired }) => html`<tr>
          <td><a href="/projects/${project.id}">${project.repoFullName}</a>${project.accessState === 'revoked' ? html` <span class="badge badge--error">Access revoked</span>` : ''}</td>
          <td>${latestRun ? html`<a href="/runs/${latestRun.id}">${shortSha(latestRun.commitSha)}</a> ${runResultBadge(latestRun, latestRunVerdicts)} <span class="muted">&middot; ${formatTime(latestRun.createdAt)}</span>` : html`<span class="muted">No runs yet</span>`}</td>
          <td>${openFindings}${openFindings === 0 && zeroFindingsNote(latestFinished) ? html` <span class="muted">(${zeroFindingsNote(latestFinished)})</span>` : ''}</td>
          <td>${verificationRequired}</td>
        </tr>`,
      )}
    </tbody>
  </table></div>`;
}

function repoSection(ctx: PageContext, view: ProjectsView): SafeHtml {
  const repos = view.repos;
  if (repos.state === 'github_auth') {
    return notice('warning', html`Your GitHub sign-in has expired, so the repository list cannot be loaded. <a href="/auth/github">Sign in with GitHub again</a>.`);
  }
  if (repos.state === 'unavailable') {
    return notice('warning', 'GitHub is unavailable right now, so the repository list cannot be loaded. Your existing projects are listed above. Try again in a few minutes.');
  }
  if (repos.state === 'no_installation') {
    return notice(
      'info',
      html`The GitHub App is not installed on any of your repositories yet. Installing it is how you grant access to the repositories you choose.
        ${repos.installUrl ? html` <a href="${repos.installUrl}">Install the GitHub App</a>, then reload this page.` : ''}`,
    );
  }
  const added = new Map(view.projects.map((p) => [p.project.repoId, p.project.id]));
  const approved = repos.repos.repos;
  const notApproved = repos.repos.notApproved;
  return html`<ul class="repo-list">
      ${approved.map((repo) =>
        added.has(repo.id)
          ? html`<li class="repo-list__item"><span>${repo.fullName}</span> <a href="/projects/${added.get(repo.id) as string}" class="muted">already added</a></li>`
          : html`<li class="repo-list__item"><span>${repo.fullName}</span>
              <form method="post" action="/projects" class="inline-form">${csrfField(ctx)}<input type="hidden" name="repoId" value="${repo.id}"><button type="submit" class="button button--small">Add</button></form></li>`,
      )}
      ${notApproved.map((repo) => html`<li class="repo-list__item repo-list__item--disabled"><span>${repo.fullName}</span> <span class="muted">not on the operator's approved list</span></li>`)}
    </ul>
    ${repos.repos.partial ? notice('info', 'GitHub lists more installations or repositories than this page shows, so some are missing from this list.') : ''}
    ${approved.length === 0 && notApproved.length === 0 && !repos.repos.partial ? html`<p class="muted">The app is installed, but no repositories are visible to it.</p>` : ''}
    ${repos.installUrl ? html`<p class="muted"><a href="${repos.installUrl}">Install the GitHub App on more repositories</a></p>` : ''}`;
}

export function renderProjects(ctx: PageContext, view: ProjectsView): string {
  return layout(ctx, {
    section: 'projects',
    title: 'Projects',
    body: html`<h1>Your projects</h1>
      ${view.message ? notice(view.message.kind, view.message.text) : ''}
      <section class="card">${projectTable(view.projects)}</section>
      <p class="muted">Each project has an assistant for questions about that project. To ask about all of your projects together, open the <a href="/agent">Personal agent</a> page.</p>
      <section class="card"><h2>Add a repository</h2>${repoSection(ctx, view)}</section>`,
  });
}
