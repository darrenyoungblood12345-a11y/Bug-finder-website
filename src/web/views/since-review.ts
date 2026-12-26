import { checkRefKey } from '../../lab/contract.ts';
import { catalogTitle } from '../../checks/catalog.ts';
import type { SinceReviewWithDistance } from '../../reviews/since-review.ts';
import { verdictWords } from '../../reviews/verdicts.ts';
import type { VerdictCount } from '../../reviews/verdicts.ts';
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
  /** Of the newest run of the newest commit, when it has finished. */
  newestVerdicts: VerdictCount | null;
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
  const { since, projectId, branch, lab } = view;
  const { newest, onNewest } = since;
  const newestRun = onNewest[0];
  if (since.reviewed && newestRun) {
    const active = onNewest.some((run) => run.state !== 'complete');
    const verdicts = view.newestVerdicts;
    const reviewed = verdicts && verdicts.given < verdicts.asked ? `has been reviewed, but ${verdictWords(verdicts)}` : 'has been reviewed';
    return html`<p class="muted">No new commits since your last review: <a href="/runs/${newestRun.id}"><code>${shortSha(newest.sha)}</code></a>, the newest on ${branch}, ${active ? 'is being reviewed now' : reviewed}.</p>`;
  }
  const offered = since.checks.filter((check) => lab.checks === null || lab.checks.includes(checkRefKey(check.ref)));
  const ran = [...new Set(onNewest.flatMap((run) => run.checksRequested.map((ref) => ref.id)))].map(catalogTitle);
  return notice(
    'info',
    html`<p>${headline(view)}</p>
      <p>Newest: <code>${shortSha(newest.sha)}</code> ${newest.summary} (${formatTime(newest.committedAt)}).${newestRun ? html` It has only had <a href="/runs/${newestRun.id}">a review</a> with: ${ran.join(', ')}.` : ''}</p>
      ${offered.length === 0
        ? ''
        : html`<form method="post" action="/projects/${projectId}/reviews" data-waiting="Starting the review">
        ${csrfField(ctx)}
        <input type="hidden" name="requestToken" value="${view.requestToken}">
        <input type="hidden" name="commitSha" value="${newest.sha}">
        ${offered.map((check) => html`<input type="hidden" name="checks" value="${checkRefKey(check.ref)}">`)}
        <p>Checks: ${offered.map((check) => check.title).join(', ')}.</p>
        <button type="submit" class="button"${lab.online ? '' : html` disabled`}>Review the newest commit</button>
      </form>`}`,
  );
}
