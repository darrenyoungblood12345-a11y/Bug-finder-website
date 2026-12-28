import { checkRefKey } from '../../lab/contract.ts';
import { catalogTitle } from '../../checks/catalog.ts';
import type { CatalogEntry } from '../../core/ports.ts';
import type { Run } from '../../core/types.ts';
import type { SinceReviewWithDistance } from '../../reviews/since-review.ts';
import { verdictWords } from '../../reviews/verdicts.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { formatCount, formatTime, shortSha } from '../labels.ts';
import { csrfField, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';

export interface SinceReviewView {
  since: SinceReviewWithDistance;
  projectId: string;
  branch: string;
  lab: { online: boolean; checks: string[] | null };
  requestToken: string;
}

/** Those of these checks that the lab offers. While it cannot be asked, all of them (and nothing can be started). */
function offeredOf({ lab }: SinceReviewView, checks: readonly CatalogEntry[]): CatalogEntry[] {
  return checks.filter((check) => lab.checks === null || lab.checks.includes(checkRefKey(check.ref)));
}

/** A button that reviews the newest commit with these checks. Nothing when there are none. */
function reviewButton(ctx: PageContext, { since, projectId, lab, requestToken }: SinceReviewView, checks: readonly CatalogEntry[], label: string): SafeHtml {
  if (checks.length === 0) return html``;
  return html`<form method="post" action="/projects/${projectId}/reviews" data-waiting="Starting the review">
        ${csrfField(ctx)}
        <input type="hidden" name="requestToken" value="${requestToken}">
        <input type="hidden" name="commitSha" value="${since.newest.sha}">
        ${checks.map((check) => html`<input type="hidden" name="checks" value="${checkRefKey(check.ref)}">`)}
        <p>Checks: ${checks.map((check) => check.title).join(', ')}.</p>
        <button type="submit" class="button"${lab.online ? '' : html` disabled`}>${label}</button>
      </form>`;
}

/** The newest commit had every check of the last review. What all of its reviews together do not say is said here. */
function reviewedNotice(ctx: PageContext, view: SinceReviewView, newestRun: Run): SafeHtml {
  const { newest, onNewest, verdicts, pending, silent } = view.since;
  const count = verdictWords(verdicts);
  const state = pending
    ? 'is being reviewed now'
    : verdicts.given === verdicts.asked
      ? 'has been reviewed'
      : onNewest.length === 1
        ? `has been reviewed, but ${count}`
        : `has been reviewed ${onNewest.length} times, but over all of these reviews ${count}`;
  const again = pending ? [] : offeredOf(view, silent);
  return html`<p class="muted">No new commits since your last review: <a href="/runs/${newestRun.id}"><code>${shortSha(newest.sha)}</code></a>, the newest on ${view.branch}, ${state}.</p>
      ${again.length === 0
        ? ''
        : html`<p class="muted">Nothing is known about that commit from ${again.length === 1 ? 'this check' : 'these checks'} yet. Running ${again.length === 1 ? 'it' : 'them'} again helps when the reason is gone, for example when the model answers again. The report of the review names the reason.</p>
      ${reviewButton(ctx, view, again, 'Run again on the newest commit')}`}`;
}

/** The first sentence: how far the default branch has moved on since the last review. */
function headline({ since, branch }: SinceReviewView): SafeHtml {
  const { review, checks, partialSince, distance } = since;
  const which = partialSince ? `your last review with ${checks.length === 1 ? 'this check' : `these ${checks.length} checks`}` : 'your last review';
  const link = html`<a href="/runs/${review.id}"><code>${shortSha(review.commitSha)}</code> ${review.commitSummary}</a>`;
  if (distance?.relation === 'ahead' && distance.count !== null) {
    return html`<strong>${formatCount(distance.count)} ${distance.count === 1 ? 'commit' : 'commits'} since ${which}</strong>, of ${link} (${formatTime(review.createdAt)}).`;
  }
  if (distance?.relation === 'behind' || distance?.relation === 'diverged') {
    return html`<strong>The newest commit on ${branch} is not reviewed yet.</strong> The commit of ${which}, ${link}, is not on ${branch} any more.`;
  }
  return html`<strong>The newest commit on ${branch} is not reviewed yet.</strong> GitHub did not say how many commits came after ${which}, of ${link}.`;
}

/** What is new on the default branch since the last review, with a button that repeats that review on the newest commit. */
export function sinceReviewNotice(ctx: PageContext, view: SinceReviewView): SafeHtml {
  const { since, branch } = view;
  const { newest, onNewest } = since;
  const newestRun = onNewest[0];
  if (since.reviewed && newestRun) return reviewedNotice(ctx, view, newestRun);
  const ran = [...new Set(onNewest.flatMap((run) => run.checksRequested.map((ref) => ref.id)))].map(catalogTitle);
  return notice(
    'info',
    html`<p>${headline(view)}</p>
      <p>Newest: <code>${shortSha(newest.sha)}</code> ${newest.summary} (${formatTime(newest.committedAt)}).${newestRun ? html` It has only had <a href="/runs/${newestRun.id}">a review</a> with: ${ran.join(', ')}.` : ''}</p>
      ${reviewButton(ctx, view, offeredOf(view, since.checks), 'Review the newest commit')}`,
  );
}
