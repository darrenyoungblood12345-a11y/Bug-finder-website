import type { RunComparison } from '../../core/ports.ts';
import type { ObservationWithEvidence, Run } from '../../core/types.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { changeBadge, outcomeBadge, relationSentence, shortSha } from '../labels.ts';
import { layout } from '../layout.ts';
import type { PageContext } from '../layout.ts';

function runHeader(label: string, run: Run): SafeHtml {
  return html`<div class="compare__side">
    <h3>${label}</h3>
    <p><a href="/runs/${run.id}">${run.id}</a></p>
    <p><code>${run.commitSha}</code></p>
    <p>${run.commitSummary}</p>
  </div>`;
}

function side(label: string, o: ObservationWithEvidence | null): SafeHtml {
  if (!o) return html`<div class="compare__side"><h5>${label}</h5><p class="muted">Not observed in this run.</p></div>`;
  return html`<div class="compare__side">
    <h5>${label}: ${o.status}</h5>
    <p><strong>Expected:</strong> ${o.expected}</p>
    <p><strong>Observed:</strong> ${o.observed}</p>
    ${o.evidence.length ? html`<ul class="plain-list">${o.evidence.map((e) => html`<li>Evidence (${e.type}): ${e.summary}</li>`)}</ul>` : ''}
  </div>`;
}

function outcomeCell(entry: RunComparison['checks'][number]['base']): SafeHtml {
  if (!entry) return html`<span class="muted">not part of this run</span>`;
  return html`${outcomeBadge(entry.outcome)} ${entry.summary}${entry.reason ? html` <span class="muted">(${entry.reason})</span>` : ''}`;
}

export function renderCompare(ctx: PageContext, projectId: string, repoFullName: string, cmp: RunComparison): string {
  return layout(ctx, {
    title: 'Compare runs',
    body: html`<h1>Compare runs of ${repoFullName}</h1>
      <section class="card">
        <div class="compare">${runHeader('Base run', cmp.base)}${runHeader('Head run', cmp.head)}</div>
        <p>${relationSentence(cmp.relation, shortSha(cmp.head.commitSha), shortSha(cmp.base.commitSha))}</p>
        <p class="muted">A finding counts as fixed only when the same check passes on a newer commit.</p>
      </section>
      ${cmp.checks.map(
        (c) => html`<section class="card">
          <h2>${c.title}</h2>
          <table class="table">
            <thead><tr><th>Base</th><th>Head</th></tr></thead>
            <tbody><tr><td>${outcomeCell(c.base)}</td><td>${outcomeCell(c.head)}</td></tr></tbody>
          </table>
          ${c.observations.map(
            (o) => html`<div class="observation">
              <h4>${o.title} ${changeBadge(o.change)}</h4>
              <p>${o.explanation}</p>
              <div class="compare">${side('Base', o.base)}${side('Head', o.head)}</div>
              ${o.findingId ? html`<p><a href="/findings/${o.findingId}">View the finding</a></p>` : ''}
            </div>`,
          )}
        </section>`,
      )}
      <p class="links"><a href="/projects/${projectId}">Back to the project</a></p>`,
  });
}
