import { CHECK_INPUT_NOT_LOGGED, catalogTitle, findCatalogEntry } from '../../checks/catalog.ts';
import type { CheckResultWithObservations, EvidenceRecord, FindingEvent, ModelUsage, ObservationWithEvidence, Run, RunReport } from '../../core/types.ts';
import { html, jsonBlock } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import {
  CHECK_KIND_LABELS,
  FINDING_EVENT_LABELS,
  INCOMPLETE_LABEL,
  describeLocation,
  formatCount,
  formatDuration,
  formatShare,
  formatTime,
  noResultBadge,
  outcomeBadge,
  runStateBadge,
} from '../labels.ts';
import { layout, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';

export interface RunView {
  report: RunReport;
  syncFailed: boolean;
  events: Array<{ event: FindingEvent; findingTitle: string }>;
  previousRunId: string | null;
}

function textField(e: EvidenceRecord, key: string): string | null {
  const value = e.data[key];
  return typeof value === 'string' ? value : null;
}

/** Text a local model wrote for the input-logging check, shown as the text itself. */
function writingBlock(e: EvidenceRecord): SafeHtml | null {
  const model = textField(e, 'model');
  const userType = textField(e, 'user_type');
  const field = textField(e, 'field');
  const text = textField(e, 'text');
  if (e.type !== 'note' || model === null || userType === null || field === null || text === null) return null;
  const input = textField(e, 'input');
  const inLogs = e.data.in_logs;
  return html`<div class="evidence evidence--writing">
    <p>
      <strong>Written by ${model} as ${userType}</strong>
      <span class="muted">for ${input ? `${input} \u203a ` : ''}${field}</span>
      ${inLogs === true
        ? html`<span class="badge badge--fail">Found in the captured output</span>`
        : inLogs === false
          ? html`<span class="badge badge--neutral">${e.data.text_searched === true ? 'Marker and text not found in the captured output' : 'Marker not found in the captured output'}</span>`
          : html`<span class="badge badge--noverdict">Not evaluated</span>`}
    </p>
    <blockquote class="writing" dir="auto">${text}</blockquote>
  </div>`;
}

/** Lines of app output, already masked by the lab. */
function logLinesBlock(e: EvidenceRecord): SafeHtml | null {
  const lines = e.data.lines;
  if (e.type !== 'process_log' || !Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) return null;
  return html`<div class="evidence">
    <p><strong>Evidence (${e.type}):</strong> ${e.summary}</p>
    ${e.redactions.length ? html`<ul class="redactions">${e.redactions.map((r) => html`<li>${r}</li>`)}</ul>` : ''}
    <pre class="json log-lines">${lines.join('\n')}</pre>
  </div>`;
}

export function evidenceBlock(e: EvidenceRecord): SafeHtml {
  const special = writingBlock(e) ?? logLinesBlock(e);
  if (special) return special;
  return html`<div class="evidence">
    <p><strong>Evidence (${e.type}):</strong> ${e.summary}</p>
    ${e.redactions.length
      ? html`<p class="muted">Removed before storing:</p><ul class="redactions">${e.redactions.map((r) => html`<li>${r}</li>`)}</ul>`
      : html`<p class="muted">Nothing was removed from this evidence.</p>`}
    ${jsonBlock(e.data)}
  </div>`;
}

export function observationBlock(o: ObservationWithEvidence): SafeHtml {
  return html`<div class="observation observation--${o.status}">
    <h4>${o.title}</h4>
    <dl class="facts">
      <dt>Status</dt><dd>${o.status}</dd>
      <dt>Severity</dt><dd>${o.severity}</dd>
      <dt>Expected</dt><dd>${o.expected}</dd>
      <dt>Observed</dt><dd>${o.observed}</dd>
      <dt>Where</dt><dd>${describeLocation(o.location)}</dd>
      ${o.remediation ? html`<dt>Suggested fix</dt><dd>${o.remediation}</dd>` : ''}
    </dl>
    ${o.evidence.map(evidenceBlock)}
  </div>`;
}

/** Shown with every input-logging result, older stored ones included, whatever their own words say. */
const INPUT_MARKER_NOTE =
  'This check submits generated test entries and looks for them, and for the synthetic password, in the output the lab captured. Not finding them is evidence about those entries, not proof about all user input.';

function checkBlock(title: string, kindLabel: string, result: CheckResultWithObservations | null, finished: boolean): SafeHtml {
  if (!result) {
    return html`<article class="card check">
      <h3>${title}</h3>
      <p class="muted">${kindLabel}</p>
      <p>${finished ? noResultBadge() : html`<span class="badge badge--active">Waiting for the lab</span>`}</p>
    </article>`;
  }
  return html`<article class="card check">
    <h3>${title}</h3>
    <p class="muted">${kindLabel} &middot; ${formatDuration(result.durationMs)}</p>
    <p>${outcomeBadge(result.outcome)}</p>
    <p>${result.summary}</p>
    ${result.checkId === CHECK_INPUT_NOT_LOGGED.id ? html`<p class="muted">${INPUT_MARKER_NOTE}</p>` : ''}
    ${result.reason ? html`<p><strong>Reason:</strong> ${result.reason}</p>` : ''}
    ${result.observations.map(observationBlock)}
  </article>`;
}

/** Why there are no numbers, in one line. */
function noModelUsageLine(run: Run): string {
  const active = run.state === 'queued' || run.state === 'running';
  if (run.modelUsage) {
    if (active) return 'No model has been asked yet.';
    return run.state === 'complete' ? 'No model was used by the checks of this review.' : 'No model had been asked when this review ended.';
  }
  if (run.state === 'queued') return 'The checks have not started, so no model has been asked yet.';
  return active ? 'The lab has not reported any model use for this review.' : 'The lab did not report model use for this review, so there are no numbers to show.';
}

/** `stale`: the lab could not be asked just now, so what is shown is what it said last. */
function modelUsageBlock(usage: ModelUsage, active: boolean, stale: boolean): SafeHtml {
  const { contextTokens: window, inFlight } = usage;
  const counted = usage.calls - usage.callsWithoutUsage;
  const waiting = active && inFlight !== null;
  const largest = active ? 'largest prompt so far' : 'largest prompt';
  const context =
    window === null
      ? `${formatCount(usage.largestPromptTokens)} tokens (${largest}); the size of this model's context window is not configured`
      : `${formatCount(usage.largestPromptTokens)} of ${formatCount(window)} tokens, ${formatShare(usage.largestPromptTokens, window)} (${largest})`;
  return html`<div class="model-usage">
    <h3>${usage.model}</h3>
    <dl class="facts">
      ${waiting
        ? html`<dt>${stale ? 'When last reported' : 'Right now'}</dt>
          <dd><span class="badge badge--active">Waiting for the model's reply</span> since ${formatTime(inFlight.startedAt)}.
            Prompt: about ${formatCount(inFlight.promptTokensEstimate)} tokens${window === null ? '' : `, ${formatShare(inFlight.promptTokensEstimate, window)} of the context window`} (estimate).</dd>`
        : active
          ? html`<dt>${stale ? 'When last reported' : 'Right now'}</dt><dd>Not working on a request</dd>`
          : ''}
      <dt>Answered calls</dt><dd>${formatCount(usage.calls)}</dd>
      ${counted > 0
        ? html`<dt>Context window</dt><dd>${context}</dd>
          <dt>Input tokens</dt><dd>${formatCount(usage.inputTokens)}${usage.cachedInputTokens === null ? '' : `, of which ${formatCount(usage.cachedInputTokens)} reported as cached`}</dd>
          <dt>Output tokens</dt><dd>${formatCount(usage.outputTokens)}${usage.reasoningTokens === null ? '' : `, of which ${formatCount(usage.reasoningTokens)} reported as reasoning`}</dd>
          <dt>Total tokens</dt><dd>${formatCount(usage.totalTokens)}</dd>`
        : ''}
      ${usage.callsWithoutUsage > 0
        ? html`<dt>Not counted</dt><dd>${formatCount(usage.callsWithoutUsage)} of ${formatCount(usage.calls)} answered calls: the model server sent no token counts with ${usage.callsWithoutUsage === 1 ? 'that reply' : 'those replies'}.</dd>`
        : ''}
    </dl>
    ${usage.calls === 0 ? html`<p class="muted">${active ? 'No reply from this model yet, so there are no token counts.' : 'This model was asked but gave no answer, so there are no token counts.'}</p>` : ''}
  </div>`;
}

function modelSection(run: Run, stale: boolean): SafeHtml {
  const active = run.state === 'queued' || run.state === 'running';
  const usage = run.modelUsage ?? [];
  if (usage.length === 0) {
    return html`<section class="card">
        <h2>Model</h2>
        <p class="muted">${noModelUsageLine(run)}</p>
      </section>`;
  }
  return html`<section class="card">
        <h2>Model</h2>
        ${usage.map((entry) => modelUsageBlock(entry, active, stale))}
        <p class="muted">Token counts are the model server's own and arrive with each reply, not while the model writes. Calls that failed or were cancelled are not counted.${run.state === 'failed' ? ' The review did not finish, so these are the last counts the lab reported.' : ''}${run.attempt > 1 ? ` This is attempt ${run.attempt}: what earlier, interrupted attempts used is not included.` : ''}</p>
      </section>`;
}

export function renderRun(ctx: PageContext, view: RunView): string {
  const { run, project, checks } = view.report;
  const active = run.state === 'queued' || run.state === 'running';
  const finished = !active;

  const status = html`<dl class="facts">
    <dt>Repository</dt><dd><a href="/projects/${project.id}">${project.repoFullName}</a></dd>
    <dt>Commit</dt><dd><code>${run.commitSha}</code> ${run.commitSummary}</dd>
    <dt>Mode</dt><dd>${run.mode}</dd>
    <dt>Lab runner</dt><dd>${run.labRunner ?? 'not reported yet'}</dd>
    <dt>State</dt><dd>${runStateBadge(run.state)}${run.progress && active ? html` ${run.progress.phase} (${run.progress.checks_done} of ${run.progress.checks_total} checks done)` : ''}</dd>
    ${run.attempt > 1 ? html`<dt>Attempt</dt><dd>${run.attempt}</dd>` : ''}
    <dt>Requested</dt><dd>${formatTime(run.createdAt)}</dd>
    ${run.finishedAt ? html`<dt>Finished</dt><dd>${formatTime(run.finishedAt)}</dd>` : ''}
  </dl>`;

  const failure =
    run.state === 'failed'
      ? html`<div class="notice notice--error" role="alert">
          <p><strong>${INCOMPLETE_LABEL}</strong></p>
          ${run.failure ? html`<p>${run.failure.code}: ${run.failure.message}</p>` : ''}
          <p>Nothing in this run counts as a pass, and nothing here is evidence of a fix.</p>
        </div>`
      : '';

  const checkBlocks = run.checksRequested.map((ref) => {
    const result = checks.find((c) => c.checkId === ref.id && c.checkVersion === ref.version) ?? null;
    const entry = findCatalogEntry(ref);
    // A retired version keeps the title of its check: the bare id (`input-not-logged`) says more than the check shows.
    const title = entry?.title ?? catalogTitle(ref.id);
    const kind = result?.kind ?? entry?.kind ?? 'assertion';
    return checkBlock(title, CHECK_KIND_LABELS[kind], result, finished);
  });

  const events = view.events.length
    ? html`<ul class="events">${view.events.map(
        ({ event, findingTitle }) => html`<li><a href="/findings/${event.findingId}">${findingTitle}</a>: ${FINDING_EVENT_LABELS[event.type]}. ${event.detail}</li>`,
      )}</ul>`
    : html`<p class="muted">${finished ? 'This run did not change any findings.' : 'Findings are updated when the run finishes.'}</p>`;

  return layout(ctx, {
    section: 'projects',
    title: `Run on ${run.commitSha.slice(0, 7)}`,
    refreshSeconds: active ? 3 : undefined,
    body: html`<h1>Review of ${project.repoFullName}</h1>
      ${view.syncFailed ? notice('warning', 'The latest status could not be fetched from the lab. Showing the stored run.') : ''}
      ${run.labUnreachableSince ? notice('warning', `The lab has been unreachable since ${formatTime(run.labUnreachableSince)}.`) : ''}
      ${failure}
      <section class="card">${status}</section>
      ${modelSection(run, view.syncFailed || Boolean(run.labUnreachableSince))}
      <h2>Checks</h2>
      ${checkBlocks}
      <section class="card">
        <h2>What this run changed in findings</h2>
        ${events}
      </section>
      <p class="links"><a href="/projects/${project.id}">Back to the project</a> &middot; <a href="/runs/${run.id}/export">Export report</a>
        ${view.previousRunId ? html` &middot; <a href="/projects/${project.id}/compare?base=${view.previousRunId}&amp;head=${run.id}">Compare with the previous run</a>` : ''}</p>`,
  });
}
