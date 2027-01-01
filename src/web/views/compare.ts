import type { RunComparison } from '../../core/ports.ts';
import type { ObservationWithEvidence, Run } from '../../core/types.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { SIDE_STATE_LABELS, changeBadge, formatTime, outcomeBadge, relationSentence, runStateBadge, shortSha } from '../labels.ts';
import { layout } from '../layout.ts';
import type { PageContext } from '../layout.ts';
import { findingState } from './dismissal.ts';

function runHeader(label: string, run: Run): SafeHtml {
  return html`<div class="compare__side">
    <h2>${label}</h2>
    <p><a href="/runs/${run.id}">${run.id}</a></p>
    <p><code>${run.commitSha}</code></p>
    <p>${run.commitSummary}</p>
    <p><strong>Recorded state:</strong> ${runStateBadge(run)}</p>
    <p>Requested: ${formatTime(run.createdAt)}</p>
    ${run.finishedAt ? html`<p>Finished: ${formatTime(run.finishedAt)}</p>` : ''}
    ${run.labUnreachableSince ? html`<p class="notice notice--warning">Lab unreachable as last recorded since ${formatTime(run.labUnreachableSince)}.</p>` : ''}
    ${run.labJobMissingSince ? html`<p class="notice notice--warning">Lab job missing as last recorded since ${formatTime(run.labJobMissingSince)}.</p>` : ''}
  </div>`;
}

function side(label: string, o: (ObservationWithEvidence & { reliable: boolean }) | null): SafeHtml {
  if (!o) return html`<div class="compare__side"><h4>${label}</h4><p class="muted">No observation recorded for this item in this run.</p></div>`;
  return html`<div class="compare__side">
    <h4>${label}: ${o.status}</h4>
    <p><strong>Reliability:</strong> ${o.reliable ? 'Reliable' : 'Unreliable negative evidence'}</p>
    <p><strong>Expected:</strong> ${o.expected}</p>
    <p><strong>Observed:</strong> ${o.observed}</p>
    ${o.evidence.length ? html`<ul class="plain-list">${o.evidence.map((e) => html`<li>Evidence (${e.type}): ${e.summary}</li>`)}</ul>` : ''}
  </div>`;
}

type CheckEntry = RunComparison['checks'][number];

function outcomeCell(entry: CheckEntry['base'], state: CheckEntry['baseState']): SafeHtml {
  if (!entry) {
    const why = state && state !== 'result' ? state : 'not_requested';
    return html`<span class="muted">${SIDE_STATE_LABELS[why]}</span>`;
  }
  return html`${outcomeBadge(entry.outcome)} ${entry.summary}${entry.reason ? html` <span class="muted">(${entry.reason})</span>` : ''}${entry.reliabilityWarning ? html`<p class="notice notice--warning"><strong>Historical warning:</strong> ${entry.reliabilityWarning}</p>` : ''}`;
}

export function renderCompare(ctx: PageContext, projectId: string, repoFullName: string, cmp: RunComparison): string {
  return layout(ctx, {
    section: 'projects',
    title: 'Compare runs',
    body: html`<header class="page-intro"><p><a href="/projects/${projectId}">Back to the project</a></p><h1 class="page-intro__title">Compare runs of ${repoFullName}</h1></header>
      <section class="card">
        <p class="muted">Showing stored run information; this comparison does not refresh the lab.</p>
        <div class="compare compare--map">${runHeader('Base run', cmp.base)}${runHeader('Head run', cmp.head)}</div>
        <p>${relationSentence(cmp.relation, shortSha(cmp.head.commitSha), shortSha(cmp.base.commitSha))}</p>
        <p class="muted">A finding counts as fixed only when the same check passes on a newer commit.</p>
      </section>
      ${cmp.checks.map(
        (c) => html`<section class="card">
          <h2 class="section-heading">${c.title}</h2>
          <p class="muted">Check <code>${c.check.id}@${c.check.version}</code></p>
          <div class="table-scroll" role="region" aria-label="${c.title} (${c.check.id}@${c.check.version}): base and head results" tabindex="0">
            <table class="table table--outcomes">
              <thead><tr><th scope="col">Base</th><th scope="col">Head</th></tr></thead>
              <tbody><tr><td>${outcomeCell(c.base, c.baseState)}</td><td>${outcomeCell(c.head, c.headState)}</td></tr></tbody>
            </table>
          </div>
          ${c.observations.map(
            (o) => html`<div class="observation">
              <h3>${o.title} ${changeBadge(o.change)}</h3>
              <p>${o.explanation}</p>
              <div class="compare">${side('Base', o.base)}${side('Head', o.head)}</div>
              ${o.findingId ? html`<p>${o.findingStatus ? html`Finding status now: ${findingState({ status: o.findingStatus, dismissal: o.findingDismissal })} ` : ''}<a href="/findings/${o.findingId}">View the finding</a></p>` : ''}
            </div>`,
          )}
        </section>`,
      )}
      <p class="links"><a href="/projects/${projectId}">Back to the project</a></p>`,
  });
}
