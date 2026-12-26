import { CHECK_MODEL_SOURCE_REVIEW } from '../../checks/catalog.ts';
import type { EvidenceRecord, Finding, Location } from '../../core/types.ts';
import type { ProblemInRun } from '../../reviews/export.ts';
import { observationPath } from '../../reviews/ledger.ts';
import { showHidden } from '../../reviews/markdown.ts';
import { commitUrl, linesUrl } from '../github-links.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { describeLocation, formatTime, shortSha } from '../labels.ts';
import { evidenceBlock } from './run.ts';

/** The cited line as code, with its number. Null for evidence that is not one line of a file. */
function codeBlock(e: EvidenceRecord, location: Location): SafeHtml | null {
  const { path, line, text } = e.data;
  if (e.type !== 'source_excerpt' || typeof path !== 'string' || typeof line !== 'number' || typeof text !== 'string') return null;
  const samePlace = location.type === 'source' && location.path === path && location.line_start === line;
  return html`<figure class="code">
    ${samePlace ? '' : html`<figcaption>${showHidden(e.summary)}</figcaption>`}
    <pre class="code__line" dir="ltr"><span class="code__number" aria-hidden="true">${line}</span><code>${showHidden(text)}</code></pre>
    ${e.redactions.length ? html`<p class="muted">Removed before storing: ${e.redactions.join('; ')}.</p>` : ''}
  </figure>`;
}

/** What the review that saw the finding last stored about it: the place, the code, what is wrong and how to fix it. */
export function problemSection(finding: Finding, problem: ProblemInRun | null, webBaseUrl: string): SafeHtml {
  if (problem === null) {
    return html`<section class="card">
        <h2>What was found</h2>
        <p class="muted">The records no longer hold what was observed for this finding, so there is no code and no suggested fix to show.</p>
      </section>`;
  }
  const { run, project, result, observation: o } = problem;
  const { location } = o;
  const path = observationPath(o);
  const lines = location.type === 'source' && path !== null ? linesUrl(webBaseUrl, project, run.commitSha, path, location.line_start, location.line_end) : null;
  const commit = commitUrl(webBaseUrl, project, run.commitSha);
  const link = lines !== null ? html`<a class="button" href="${lines}">View this line on GitHub</a>` : commit !== null ? html`<a class="button" href="${commit}">View the commit on GitHub</a>` : null;
  const code: SafeHtml[] = [];
  const evidence: SafeHtml[] = [];
  for (const e of o.evidence) {
    const line = codeBlock(e, location);
    if (line) code.push(line);
    else evidence.push(evidenceBlock(e, result.checkVersion));
  }
  const byModel = result.checkId === CHECK_MODEL_SOURCE_REVIEW.id;
  const settled = finding.status === 'verified_fixed' || finding.status === 'no_longer_flagged';

  return html`<section class="card">
        <h2>What was found</h2>
        <p class="muted">As the <a href="/runs/${run.id}">review of ${formatTime(run.createdAt)}</a> saw it on commit <code>${shortSha(run.commitSha)}</code>.${settled ? ' The status above comes from another review.' : ''}</p>
        <dl class="facts">
          <dt>Where</dt><dd>${showHidden(describeLocation(location))}</dd>
          <dt>Problem</dt><dd class="prewrap">${o.observed}</dd>
          <dt>Expected</dt><dd class="prewrap">${o.expected}</dd>
        </dl>
        ${location.type === 'source' ? '' : html`<p class="muted">This check runs the app, so it points to a step of the test and not to a line of code.</p>`}
        ${code}
        ${link ? html`<p>${link}</p>` : ''}
      </section>
      <section class="card">
        <h2>Suggested fix</h2>
        ${o.remediation ? html`<p class="prewrap">${o.remediation}</p>` : html`<p class="muted">The check did not suggest a fix.</p>`}
        ${byModel ? html`<p class="muted">A local model wrote the problem${o.remediation ? ' and the fix' : ''}. Read the code before you act on it.</p>` : ''}
      </section>
      ${evidence.length ? html`<section class="card">
        <h2>Evidence</h2>
        ${evidence}
      </section>` : ''}`;
}
