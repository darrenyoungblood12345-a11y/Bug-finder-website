import { catalogTitle } from '../../checks/catalog.ts';
import type { FindingWithEvents } from '../../core/types.ts';
import { WEAK_RESULT_NOTE } from '../../reviews/disposition.ts';
import type { ProblemInRun } from '../../reviews/export.ts';
import { html } from '../html.ts';
import { findingEventLabel, FINDING_KIND_LABELS, formatTime, shortSha } from '../labels.ts';
import { layout } from '../layout.ts';
import type { PageContext } from '../layout.ts';
import { checkFixSection } from './check-fix.ts';
import type { CheckFixView } from './check-fix.ts';
import { dismissalEntries, dismissalSection, findingState } from './dismissal.ts';
import type { DismissalFailure } from './dismissal.ts';
import { problemSection } from './finding-problem.ts';

/** What the run that saw the finding last stored about it, and where GitHub's pages are. */
export interface FindingProblem {
  problem: ProblemInRun | null;
  githubWebUrl: string;
}

/**
 * `weak`: it is resolved by a result that is not evidence any more (see restsOnWeakResult).
 * `checkFix`: left out, the page only shows.
 */
export function renderFinding(ctx: PageContext, data: FindingWithEvents, weak: boolean | string = false, eventWarnings: ReadonlyMap<string, string> = new Map(), seen: FindingProblem = { problem: null, githubWebUrl: '' }, checkFix: CheckFixView | null = null, failure: DismissalFailure | null = null): string {
  const { finding, events } = data;
  const history = [
    ...events.map((e) => ({
      at: e.createdAt,
      entry: html`<li class="trace__step"><div class="trace__body"><span class="trace__label"><strong>${findingEventLabel(e, events)}</strong></span> <span class="muted">${formatTime(e.createdAt)}</span>
              <p>${e.detail}</p>
              ${eventWarnings.has(e.id) ? html`<p class="notice notice--warning">${eventWarnings.get(e.id)}</p>` : ''}
              <p><a href="/runs/${e.runId}">Run ${e.runId}</a></p></div></li>`,
    })),
    ...dismissalEntries(data),
  ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return layout(ctx, {
    section: 'projects',
    title: finding.title,
    body: html`<header class="page-intro"><p><a href="/projects/${finding.projectId}">Back to the project</a></p><h1 class="page-intro__title">${finding.title}</h1>

        <p><strong>Status:</strong> ${findingState(finding)}</p>
        ${weak ? html`<p class="notice notice--warning">${typeof weak === 'string' ? weak : WEAK_RESULT_NOTE}</p>` : ''}</header>
      <section class="card">
        <dl class="facts">
          <dt>Kind</dt><dd>${FINDING_KIND_LABELS[finding.kind]}</dd>

          <dt>Check</dt><dd>${catalogTitle(finding.checkId)}</dd>
          <dt>Severity</dt><dd>${finding.severity}</dd>
          <dt>First recorded</dt><dd><a href="/runs/${finding.firstRunId}">${finding.firstRunId}</a></dd>
          <dt>Last seen</dt><dd><a href="/runs/${finding.lastSeenRunId}">${finding.lastSeenRunId}</a> on commit <code>${shortSha(finding.lastSeenCommitSha)}</code></dd>
          ${finding.resolvedRunId ? html`<dt>Resolved by</dt><dd><a href="/runs/${finding.resolvedRunId}">${finding.resolvedRunId}</a></dd>` : ''}
        </dl>

      </section>
      <section class="card trace-panel" aria-labelledby="finding-trace-heading">
        <h2 class="section-heading" id="finding-trace-heading">Change trace</h2>
        <p class="muted">Recorded events and your decisions, in time order.</p>
        ${history.length ? html`<ol class="events trace">${history.map(({ entry }) => entry)}</ol>` : html`<p class="muted">No history is recorded for this finding.</p>`}
      </section>
      ${checkFix ? checkFixSection(ctx, finding, checkFix) : ''}
      ${problemSection(finding, seen.problem, seen.githubWebUrl)}
      ${dismissalSection(ctx, finding, failure)}`,
  });
}
