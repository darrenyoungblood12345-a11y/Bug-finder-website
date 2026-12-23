import { catalogTitle } from '../../checks/catalog.ts';
import type { FindingWithEvents } from '../../core/types.ts';
import { WEAK_RESULT_NOTE } from '../../reviews/disposition.ts';
import { html } from '../html.ts';
import { FINDING_EVENT_LABELS, FINDING_KIND_LABELS, findingStatusBadge, formatTime, shortSha } from '../labels.ts';
import { layout } from '../layout.ts';
import type { PageContext } from '../layout.ts';

/** `weak`: it is resolved by a result that is not evidence any more (see restsOnWeakResult). */
export function renderFinding(ctx: PageContext, data: FindingWithEvents, weak = false): string {
  const { finding, events } = data;
  return layout(ctx, {
    section: 'projects',
    title: finding.title,
    body: html`<h1>${finding.title}</h1>
      <section class="card">
        <dl class="facts">
          <dt>Kind</dt><dd>${FINDING_KIND_LABELS[finding.kind]}</dd>
          <dt>Status</dt><dd>${findingStatusBadge(finding.status)}</dd>
          <dt>Check</dt><dd>${catalogTitle(finding.checkId)}</dd>
          <dt>Severity</dt><dd>${finding.severity}</dd>
          <dt>First recorded</dt><dd><a href="/runs/${finding.firstRunId}">${finding.firstRunId}</a></dd>
          <dt>Last seen</dt><dd><a href="/runs/${finding.lastSeenRunId}">${finding.lastSeenRunId}</a> on commit <code>${shortSha(finding.lastSeenCommitSha)}</code></dd>
          ${finding.resolvedRunId ? html`<dt>Resolved by</dt><dd><a href="/runs/${finding.resolvedRunId}">${finding.resolvedRunId}</a></dd>` : ''}
        </dl>
        ${weak ? html`<p>${WEAK_RESULT_NOTE}</p>` : ''}
        <p><a href="/projects/${finding.projectId}">Back to the project</a></p>
      </section>
      <section class="card">
        <h2>History</h2>
        <ol class="events">
          ${events.map(
            (e) => html`<li><strong>${FINDING_EVENT_LABELS[e.type]}</strong> <span class="muted">${formatTime(e.createdAt)}</span>
              <p>${e.detail}</p>
              <p><a href="/runs/${e.runId}">Run ${e.runId}</a></p></li>`,
          )}
        </ol>
      </section>`,
  });
}
