import type { CatalogEntry, CommitInfo, ReviewPreview } from '../../core/ports.ts';
import type { Finding, Project, Run } from '../../core/types.ts';
import { catalogTitle } from '../../checks/catalog.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { checkRefKey } from '../../lab/contract.ts';
import { isCancelling } from '../../reviews/cancelled.ts';
import { noFindingsCaveat } from '../../reviews/verdicts.ts';
import type { CommitVerdicts, VerdictCount } from '../../reviews/verdicts.ts';
import { FINDING_KIND_LABELS, findingStatusBadge, formatTime, placeInLine, runResultBadge, runStateBadge, shortSha } from '../labels.ts';
import { cancelReviewForm, csrfField, layout, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';
import { setAsideSection } from './dismissal.ts';
import { checkWarning, forecastBadge, forecastOf, reviewWarning, startsTicked } from './review-preview.ts';
import type { SinceReviewWithDistance } from '../../reviews/since-review.ts';
import { sinceReviewNotice } from './since-review.ts';

export type CommitListState =
  | { state: 'ok'; commits: CommitInfo[] }
  | { state: 'github_auth' }
  | { state: 'unavailable' }
  | { state: 'not_loaded' }
  /** GitHub's complete answer no longer includes the repository for this user. */
  | { state: 'no_access' }
  | { state: 'not_approved' }
  /** GitHub answered, but the walk was cut short before this repository: retrying gives the same answer. */
  | { state: 'inconclusive'; reason: string };

export interface ProjectView {
  project: Project;
  /** `checks` holds the `id@version` values the connected lab accepts; null while that is not known. */
  lab: { online: boolean; detail: string | null; checks: string[] | null };
  /** One page of runs, newest first. */
  runs: Run[];
  /** The cursor this page was opened with, or null for the newest runs. */
  runsBefore: string | null;
  /** Set when older runs exist: the cursor of the next page. */
  nextRunsBefore: string | null;
  /** The run chosen as comparison base on this or another page of runs, or null. */
  compareBase: Run | null;
  latestRun: Run | null;
  /** The user's reviews that wait or run, over all of their projects, oldest first, and how many they may have. */
  active: { reviews: Array<{ run: Run; repoFullName: string }>; limit: number };
  /** How many checks gave a verdict, for the finished ones of `runs` and `latestRun`, by run id. */
  verdicts: ReadonlyMap<string, VerdictCount>;
  /** The same over all finished runs of the commit of the newest one, which can be on another page. Null when none has finished. */
  latestFinished: CommitVerdicts | null;
  findings: Finding[];
  commits: CommitListState;
  /** What is new since the last review; null when there was none or the commits could not be loaded. */
  since: SinceReviewWithDistance | null;
  checks: CatalogEntry[];
  /** What is known before a review of the chosen commit. Null when none can be started from this page. */
  preview: ReviewPreview | null;
  requestToken: string;
  /** Of the form that repeats the last review: a token stands for one selection, so each form has its own. */
  repeatToken: string;
  message: { kind: 'info' | 'warning' | 'error'; text: string } | null;
  /** The commit and checks to show as chosen, after a submission came back with an error. */
  selection?: ReviewSelection | null;
}

/** `checks` holds `id@version` values; null means the default (every check that the lab offers and nothing stands in the way of). */
export interface ReviewSelection {
  commitSha: string | null;
  checks: string[] | null;
}

/** The commit the review form shows as chosen: the asked one if the list has it, else the newest. */
export function chosenCommit(commits: CommitListState, selection: ReviewSelection | null | undefined): CommitInfo | null {
  if (commits.state !== 'ok') return null;
  return commits.commits.find((c) => c.sha === selection?.commitSha) ?? commits.commits[0] ?? null;
}

export const LAB_OFFLINE_TEXT = 'The lab is offline. Reports stay readable; new reviews cannot start until it is back.';
export const REVOKED_TEXT = 'Access to this repository was revoked or could not be confirmed. Earlier reports stay readable. Reinstall the GitHub App on this repository or ask the operator to approve it, then recheck access.';

function findingRows(label: string, findings: Finding[]): SafeHtml {
  return html`<div class="table-scroll" role="region" aria-label="${label}" tabindex="0"><table class="table">
    <thead><tr><th scope="col">Finding</th><th scope="col">Kind</th><th scope="col">Check</th><th scope="col">Severity</th><th scope="col">Status</th></tr></thead>
    <tbody>
      ${findings.map(
        (f) => html`<tr>
          <td><a href="/findings/${f.id}">${f.title}</a></td>
          <td>${FINDING_KIND_LABELS[f.kind]}</td>
          <td>${catalogTitle(f.checkId)}</td>
          <td>${f.severity}</td>
          <td>${findingStatusBadge(f.status)}</td>
        </tr>`,
      )}
    </tbody>
  </table></div>`;
}

/** Reviews of every project count towards the limit, so they are listed here whatever project they are of. */
function activeReviews(ctx: PageContext, { active: { reviews, limit } }: ProjectView): SafeHtml {
  if (reviews.length === 0) return html``;
  return html`<section class="card">
        <h2>Your reviews in progress (${reviews.length} of at most ${limit})</h2>
        <div class="table-scroll" role="region" aria-label="Your reviews in progress" tabindex="0"><table class="table">
          <thead><tr><th scope="col">Review</th><th scope="col">State</th><th scope="col">Action</th></tr></thead>
          <tbody>${reviews.map(({ run, repoFullName }) => {
            const place = placeInLine(run);
            return html`<tr><td><a href="/runs/${run.id}">${shortSha(run.commitSha)}</a> ${run.commitSummary} <span class="muted">(${repoFullName})</span></td>
              <td>${runStateBadge(run)}${place === null ? '' : html` <span class="muted">${place}</span>`}</td>
              <td>${isCancelling(run) ? '' : cancelReviewForm(ctx, run.id, `${shortSha(run.commitSha)} in ${repoFullName}`)}</td></tr>`;
          })}</tbody>
        </table></div>
        <p class="muted">The lab runs one review at a time, for everyone on this site.</p>
      </section>`;
}

function runOption(run: Run, selected: boolean): SafeHtml {
  return html`<option value="${run.id}"${selected ? html` selected` : ''}>${shortSha(run.commitSha)} ${run.commitSummary} (${formatTime(run.createdAt)})</option>`;
}

/** True when the project has runs that are not on this page. */
function hasOtherPages(view: ProjectView): boolean {
  return view.runsBefore !== null || view.nextRunsBefore !== null;
}

/** A page of the run history, keeping the chosen comparison base. */
function historyUrl(view: ProjectView, before: string | null, base: Run | null): string {
  const query = new URLSearchParams();
  if (before !== null) query.set('runs_before', before);
  if (base !== null) query.set('compare_base', base.id);
  const text = query.toString();
  return `/projects/${view.project.id}${text ? `?${text}` : ''}`;
}

function runPager(view: ProjectView): SafeHtml {
  const links: SafeHtml[] = [];
  if (view.runsBefore !== null) links.push(html`<a href="${historyUrl(view, null, view.compareBase)}">Newest runs</a>`);
  if (view.nextRunsBefore !== null) links.push(html`<a href="${historyUrl(view, view.nextRunsBefore, view.compareBase)}">Older runs</a>`);
  if (links.length === 0) return html``;
  return html`<p class="pager">${links.map((link, i) => html`${i > 0 ? ' · ' : ''}${link}`)}</p>`;
}

function compareForm(view: ProjectView): SafeHtml {
  const { runs, latestRun: latest, compareBase: chosen } = view;
  // The runs of this page, plus the latest run and the chosen base when they are on another page.
  const options = [...runs];
  for (const extra of [latest, chosen]) {
    if (extra !== null && !options.some((r) => r.id === extra.id)) options.push(extra);
  }
  options.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  if (options.length < 2) {
    return html`<p class="muted">${view.runsBefore === null ? 'Two runs are needed to compare.' : 'There is no run on this page to compare with the latest one.'}</p>`;
  }
  // With a chosen base, the person came to this page for the other run; otherwise compare with the latest.
  const head = (chosen === null ? latest : runs.find((r) => r.id !== chosen.id)) ?? options.find((r) => r.id !== chosen?.id);
  const base = chosen ?? options.find((r) => r.id !== head?.id);
  const note = hasOtherPages(view)
    ? html`<p class="muted">These lists show runs on this page${runs.some((r) => r.id === latest?.id) ? '' : ' and the latest run'}. To compare across pages, choose "Use as base", then open the page with the other run.</p>`
    : '';
  return html`<p class="muted">Changes are shown from the base run to the head run. Choose the base as the reference and the head as the run to compare against it.</p>${note}<form method="get" action="/projects/${view.project.id}/compare" class="form-row">
    <label>Base run <select name="base">${options.map((r) => runOption(r, r.id === base?.id))}</select></label>
    <label>Head run <select name="head">${options.map((r) => runOption(r, r.id === head?.id))}</select></label>
    <button type="submit" class="button">Compare</button>
  </form>`;
}

function commitSelect(view: ProjectView): SafeHtml {
  const commits = view.commits;
  if (commits.state === 'github_auth') {
    return notice('warning', html`Your GitHub sign-in has expired, so the commit list cannot be loaded. <a href="/auth/github">Sign in with GitHub again</a>.`);
  }
  if (commits.state === 'no_access') {
    return notice('warning', 'GitHub does not list this repository for your account through the GitHub App any more, so the commit list cannot be loaded. Reinstall the app on it if needed, then recheck access below.');
  }
  if (commits.state === 'not_approved') {
    return notice('warning', "This repository is not on the operator's approved list, so the commit list cannot be loaded. Ask the operator to approve it, then recheck access below.");
  }
  if (commits.state === 'inconclusive') {
    return notice('warning', `The commit list cannot be loaded. ${commits.reason}`);
  }
  if (commits.state === 'unavailable' || commits.state === 'not_loaded') {
    return notice('warning', 'GitHub is unavailable right now, so the commit list cannot be loaded. Try again in a few minutes.');
  }
  if (commits.commits.length === 0) return html`<p class="muted">No commits were found on the default branch.</p>`;
  const chosen = chosenCommit(commits, view.selection);
  return html`<label class="field">Commit (newest first)
    <select name="commitSha" required>
      ${commits.commits.map((c) => html`<option value="${c.sha}"${c === chosen ? html` selected` : ''}>${shortSha(c.sha)} ${c.summary} (${formatTime(c.committedAt)})</option>`)}
    </select></label>
    ${view.preview === null ? '' : html`<noscript><p><button type="submit" class="button" formaction="/projects/${view.project.id}/reviews/preview">Show which checks can run on this commit</button></p></noscript>`}`;
}

function recheckForm(ctx: PageContext, project: Project): SafeHtml {
  // A revoked project asks for a recheck; an active one can still pull a new name or default branch from GitHub.
  const label = project.accessState === 'revoked' ? 'Recheck access' : 'Refresh from GitHub';
  return html`<form method="post" action="/projects/${project.id}/access/refresh" class="inline-form">${csrfField(ctx)}<button type="submit" class="button">${label}</button></form>`;
}

function checkOption(view: ProjectView, check: CatalogEntry): SafeHtml {
  const value = checkRefKey(check.ref);
  // While the lab cannot be asked, nothing is known about its checks (and nothing can be started).
  const offered = view.lab.checks === null || view.lab.checks.includes(value);
  const forecast = offered ? forecastOf(view.preview, check.ref) : null;
  const chosen = offered && (view.selection?.checks?.includes(value) ?? startsTicked(forecast));
  return html`<div class="check-option">
          <label><input type="checkbox" name="checks" value="${value}"${chosen ? html` checked` : ''}${offered ? '' : html` disabled`}> <strong>${check.title}</strong>
            <span class="muted">(${check.kind === 'assertion' ? 'assertion' : 'source review'}${check.needsModel ? ', needs the local model' : ''})</span></label>
            ${forecastBadge(forecast)}
          ${offered ? '' : html`<p><strong>Not available:</strong> the connected lab does not offer version ${check.ref.version} of this check, so it cannot be selected. The operator may need to update the lab.</p>`}
          ${checkWarning(forecast)}
          <p>${check.description}</p>
          <details class="evidence-disclosure">
            <summary>About ${check.title}: coverage and limitations</summary>
            <p class="muted">Not tested: ${check.notTested}</p>
            <p class="muted">Supported: ${check.supportedStacks}</p>
          </details>
        </div>`;
}

function reviewForm(ctx: PageContext, view: ProjectView): SafeHtml {
  const { project } = view;
  if (project.accessState === 'revoked') {
    return html`${notice('error', REVOKED_TEXT)}
      ${recheckForm(ctx, project)}`;
  }
  const canSubmit = view.lab.online && view.commits.state === 'ok' && view.commits.commits.length > 0 && view.checks.some((c) => view.lab.checks === null || view.lab.checks.includes(checkRefKey(c.ref)));
  return html`<form method="post" action="/projects/${project.id}/reviews" class="review-form">
    ${csrfField(ctx)}
    <input type="hidden" name="requestToken" value="${view.requestToken}">
    ${commitSelect(view)}
    <p id="review-preview-status" class="muted" role="status"></p>
    <fieldset class="checks" id="review-checks" data-commit="${view.preview?.commitSha ?? ''}">
      <legend>Checks</legend>
      <input type="hidden" name="checksFor" value="${view.preview?.commitSha ?? ''}">
      ${reviewWarning(view.preview, view.checks, view.lab.checks)}
      ${view.checks.map((check) => checkOption(view, check))}
    </fieldset>
    ${view.active.reviews.length >= view.active.limit
      ? html`<p class="notice notice--warning">You've reached your limit of ${view.active.limit} reviews in progress. Wait for one to finish or cancel one above before starting another.</p>`
      : ''}
    <button type="submit" class="button button--primary" id="review-start"${canSubmit ? html` data-can-start` : html` disabled`}>Start review</button>
  </form>`;
}

export function renderProject(ctx: PageContext, view: ProjectView): string {
  const { project, runs } = view;
  const open = view.findings.filter((f) => f.status === 'open' && !f.dismissal);
  const needsVerification = view.findings.filter((f) => f.status === 'verification_required' && !f.dismissal);
  const resolved = view.findings.filter((f) => f.status === 'verified_fixed' || f.status === 'no_longer_flagged');
  const last = view.latestRun;
  const caveat = noFindingsCaveat(view.latestFinished);
  const access = project.accessState === 'ok' ? 'Confirmed' : project.accessState === 'revoked' ? 'Revoked' : 'Not checked yet';
  return layout(ctx, {
    section: 'projects',
    title: project.repoFullName,
    scripts: view.preview ? ['review-preview.js'] : [],
    body: html`<div class="page-intro page-intro--project-detail"><p><a href="/projects">All projects</a></p>
      <h1 class="page-intro__title">${project.repoFullName}</h1>
      <p><a class="button" href="/projects/${project.id}/export">Export all findings</a></p>

      <nav class="project-actions" aria-label="Project shortcuts"><a class="button button--primary" href="#start-review">Start a review</a>
      <a class="button" href="#open-findings">Open findings</a>
      <a class="button" href="#runs">Runs and comparison</a></nav></div>
      ${view.message ? notice(view.message.kind, view.message.text) : ''}
      ${view.lab.online ? '' : notice('warning', LAB_OFFLINE_TEXT)}
      <section class="card" aria-labelledby="project-overview-heading">
        <h2 class="section-heading" id="project-overview-heading">Project overview</h2>
        <dl class="facts">
          <dt>Default branch</dt><dd>${project.defaultBranch}</dd>
          <dt>Last-recorded access</dt><dd>${access}${project.accessCheckedAt ? html` <span class="muted">(checked ${formatTime(project.accessCheckedAt)})</span>` : ''}</dd>
          <dt>Lab</dt><dd>${view.lab.online ? 'Online' : 'Offline'}</dd>
          <dt>Last run</dt><dd>${last ? html`<a href="/runs/${last.id}">${shortSha(last.commitSha)} ${last.commitSummary}</a> ${runResultBadge(last, view.verdicts.get(last.id))} <span class="muted">(created ${formatTime(last.createdAt)})</span>` : 'No runs yet'}</dd>
        </dl>
        ${project.accessState !== 'revoked' && view.commits.state !== 'ok' && view.commits.state !== 'not_loaded' ? commitSelect(view) : ''}
        ${project.accessState === 'revoked' ? '' : recheckForm(ctx, project)}
        <p><a href="/projects/${project.id}/assistant">Ask the assistant about this project</a></p>
      </section>
      ${activeReviews(ctx, view)}
      <section class="card" aria-labelledby="verification-heading">
        <h2 class="section-heading" id="verification-heading">Verification required (${needsVerification.length})</h2>
        <p>A prior verification was withdrawn; this does not mean a new failure was observed.</p>
        ${needsVerification.length ? findingRows('Findings that require verification', needsVerification) : html`<p class="muted">No findings require verification.</p>`}
      </section>
      <section class="card" id="open-findings" aria-label="Open findings">
        <h2>Open findings</h2>
        ${open.length ? findingRows('Open findings', open) : html`<p class="muted">No open findings.${caveat ? ` ${caveat}` : ''}</p>`}
      </section>
      ${setAsideSection(view.findings)}
      <section class="card" aria-label="Resolved findings">
        <h2>Resolved findings</h2>
        ${resolved.length ? html`<details class="evidence-disclosure"><summary>Show resolved findings (${resolved.length})</summary>${findingRows('Resolved findings', resolved)}</details>` : html`<p class="muted">No resolved findings.</p>`}
      </section>
      <section class="card" id="start-review" aria-labelledby="start-review-heading">
        <h2 class="section-heading" id="start-review-heading">Start a review</h2>
        ${view.since ? sinceReviewNotice(ctx, { since: view.since, projectId: project.id, branch: project.defaultBranch, lab: view.lab, requestToken: view.repeatToken }) : ''}
        ${reviewForm(ctx, view)}
      </section>
      <section class="card" id="runs" aria-labelledby="runs-heading">
        <h2 class="section-heading" id="runs-heading">Runs</h2>
        ${runs.length === 0
          ? last
            ? html`<p class="empty">There are no older runs.</p>`
            : html`<p class="empty">No runs yet. Pick a commit and the checks above, then start a review.</p>`
          : html`<div class="table-scroll" role="region" aria-label="Runs" tabindex="0"><table class="table">
              <thead><tr><th scope="col">Commit</th><th scope="col">State</th><th scope="col">Started</th><th scope="col">Actions</th></tr></thead>
              <tbody>${runs.map(
                (r) => html`<tr><td><a href="/runs/${r.id}">${shortSha(r.commitSha)}</a> ${r.commitSummary}</td><td>${runResultBadge(r, view.verdicts.get(r.id))}</td><td>${formatTime(r.createdAt)}</td>
                  <td>${last && r.id !== last.id ? html`<a href="/projects/${project.id}/compare?base=${r.id}&head=${last.id}">Compare with latest</a>` : ''}${hasOtherPages(view) ? html` ${r.id === view.compareBase?.id ? html`<span class="muted">Chosen as base</span>` : html`<a href="${historyUrl(view, view.runsBefore, r)}">Use as base</a>`}` : ''}</td></tr>`,
              )}</tbody>
            </table></div>`}
        ${runPager(view)}
        <h3>Compare two runs</h3>
        ${compareForm(view)}
      </section>`,
  });
}
