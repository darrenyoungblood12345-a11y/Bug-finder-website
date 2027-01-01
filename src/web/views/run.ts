import { CHECK_INPUT_NOT_LOGGED, catalogTitle, findCatalogEntry, isLegacyInputResult } from '../../checks/catalog.ts';
import { entryNotFoundWords, whyVersionUnproven } from '../../checks/input-evidence.ts';
import { shownEvidence } from '../../reviews/shown-evidence.ts';
import type { CheckResultWithObservations, EvidenceRecord, FindingWithEvents, ModelUsage, ObservationWithEvidence, Run, RunReport } from '../../core/types.ts';
import { AMBIGUOUS_RESULT_NOTE, WEAK_RESULT_NOTE, dispositionOf, weakResultForEvent } from '../../reviews/disposition.ts';
import { isCancelling, wasCancelled } from '../../reviews/cancelled.ts';
import { RESOLVED_EVENTS } from '../../reviews/history.ts';
import { labWaitNotes } from '../../reviews/lab-wait.ts';
import { isProblemObservation, whyUnproven } from '../../reviews/ledger.ts';
import { observationReliability, resultReliability, UNCONFIRMED_SESSION_WARNING } from '../../reviews/reliability.ts';
import { clause, outcomeWords } from '../../reviews/text.ts';
import { countVerdicts, givesVerdict, verdictWords } from '../../reviews/verdicts.ts';
import { countedCalls, modelTotalsLine, modelUsageNotes, noAnswerLine, noModelUsageLine } from '../../reviews/model-use.ts';
import { html, jsonBlock } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import {
  CANCELLED_LABEL,
  CHECK_KIND_LABELS,
  FINDING_STATUS_LABELS,
  findingEventLabel,
  INCOMPLETE_LABEL,
  describeLocation,
  dismissedBadge,
  formatCount,
  formatDuration,
  formatShare,
  formatTime,
  noResultBadge,
  outcomeBadge,
  placeInLine,
  runResultBadge,
} from '../labels.ts';
import { cancelReviewForm, layout, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';

export interface RunView {
  report: RunReport;
  syncFailed: boolean;
  /** The findings this run has events on, or is named by as the run that settled them, each with its whole history. */
  events: FindingWithEvents[];
  previousRunId: string | null;
}

function textField(e: EvidenceRecord, key: string): string | null {
  const value = e.data[key];
  return typeof value === 'string' ? value : null;
}

/** Text a local model wrote for the input-logging check, shown as the text itself. */
function writingBlock(e: EvidenceRecord, checkVersion: string): SafeHtml | null {
  const model = textField(e, 'model');
  const userType = textField(e, 'user_type');
  const field = textField(e, 'field');
  const text = textField(e, 'text');
  if (e.type !== 'note' || model === null || userType === null || field === null || text === null) return null;
  const input = textField(e, 'input');
  // Words an earlier lab put after a text that was too short to look for: not the model's.
  const added = textField(e, 'text_added_by_lab');
  const inLogs = e.data.in_logs;
  return html`<div class="evidence evidence--writing">
    <p>
      <strong>Written by ${model} as ${userType}</strong>
      <span class="muted">for ${input ? `${input} \u203a ` : ''}${field}</span>
      ${inLogs === true
        ? html`<span class="badge badge--fail">Found in the captured output</span>`
        : inLogs === false
          ? html`<span class="badge badge--neutral">${entryNotFoundWords(e.data, checkVersion)}</span>`
          : html`<span class="badge badge--noverdict">Not evaluated</span>`}
    </p>
    <blockquote class="writing" dir="auto">${text}</blockquote>
    ${added === null ? '' : html`<p class="muted">The lab added the words at its end, "${added}", and looked for the text only together with them.</p>`}
    <p><strong>Evidence (${e.type}):</strong> ${e.summary}</p>
    ${e.redactions.length
      ? html`<p class="muted">Removed before storing:</p><ul class="redactions">${e.redactions.map((r) => html`<li>${r}</li>`)}</ul>`
      : html`<p class="muted">Nothing was removed from this evidence.</p>`}
    <details class="evidence-disclosure"><summary>Show evidence details</summary>
      ${jsonBlock(shownEvidence(e).data)}
    </details>
  </div>`;
}

/** Lines of app output, already masked by the lab. */
function logLinesBlock(e: EvidenceRecord): SafeHtml | null {
  const lines = e.data.lines;
  if (e.type !== 'process_log' || !Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) return null;
  return html`<div class="evidence">
    <p><strong>Evidence (${e.type}):</strong> ${e.summary}</p>
    ${e.redactions.length ? html`<ul class="redactions">${e.redactions.map((r) => html`<li>${r}</li>`)}</ul>` : ''}
    <details class="evidence-disclosure"><summary>Show captured output</summary>
      <pre class="json log-lines">${lines.join('\n')}</pre>
    </details>
  </div>`;
}

/** `checkVersion`: of the check that stored it, which can say what the evidence itself does not. */
export function evidenceBlock(e: EvidenceRecord, checkVersion: string): SafeHtml {
  const special = writingBlock(e, checkVersion) ?? logLinesBlock(e);
  if (special) return special;
  return html`<div class="evidence">
    <p><strong>Evidence (${e.type}):</strong> ${e.summary}</p>
    ${e.redactions.length
      ? html`<p class="muted">Removed before storing:</p><ul class="redactions">${e.redactions.map((r) => html`<li>${r}</li>`)}</ul>`
      : html`<p class="muted">Nothing was removed from this evidence.</p>`}
    <details class="evidence-disclosure"><summary>Show evidence details</summary>
      ${jsonBlock(shownEvidence(e).data)}
    </details>
  </div>`;
}

/** `unproven`: why a satisfied item is not counted as evidence (see whyUnproven); null when it is. */
export function observationBlock(o: ObservationWithEvidence, checkVersion: string, legacyInput = false, unconfirmedSession = false, unproven: string | null = null, marked: SafeHtml | null = null): SafeHtml {
  return html`<div class="observation observation--${o.status}">
    <h4>${o.title}</h4>
    ${marked}
    ${legacyInput && o.status === 'satisfied' ? html`<p class="notice notice--warning">Unreliable negative evidence: this historical satisfied observation cannot establish that input ${checkVersion === '3' ? 'the app processes stays out of the captured output' : 'was absent from captured output'}.</p>` : ''}
    ${unconfirmedSession ? html`<p class="notice notice--warning">${UNCONFIRMED_SESSION_WARNING}</p>` : ''}
    <dl class="facts">
      <dt>Status</dt><dd>${o.status}${unproven === null ? '' : ` (not counted as evidence: ${unproven})`}</dd>
      <dt>Severity</dt><dd>${o.severity}</dd>
      <dt>Expected</dt><dd>${o.expected}</dd>
      <dt>Observed</dt><dd>${o.observed}</dd>
      <dt>Where</dt><dd>${describeLocation(o.location)}</dd>
      ${o.remediation ? html`<dt>Suggested fix</dt><dd>${o.remediation}</dd>` : ''}
    </dl>
    ${o.evidence.map((e) => evidenceBlock(e, checkVersion))}
  </div>`;
}

/** Interpret current input-logging results independently of their stored wording. */
const INPUT_MARKER_NOTE =
  'This check submits generated test entries and looks for them, and for the synthetic password, in the output the lab captured. Not finding them is evidence about those entries, not proof about all user input.';

/** What of a result of a retired version cannot be relied on: everything it found absent, or only that of the form fields. */
const LEGACY_INPUT_NOTE = {
  all: 'Input-logging check versions 1 and 2 have unreliable negative evidence. Their passes and satisfied observations cannot establish that generated input or the synthetic password was absent from captured output.',
  fields:
    'Input-logging check version 3 has unreliable negative evidence for form fields: it could count a test entry that the app had rejected, for example with the form shown again. Its passes and satisfied form fields cannot establish that input the app processes stays out of the captured output. What it says of the synthetic password does not depend on that.',
};

/** Said with a problem the run reported when its owner has the finding marked as not a problem. */
function markedNote(findings: FindingWithEvents[], result: CheckResultWithObservations, o: ObservationWithEvidence): SafeHtml {
  const marked = findings.find(({ finding }) => finding.checkId === result.checkId && finding.key === o.key && finding.dismissal)?.finding;
  if (!marked || !isProblemObservation(o)) return html``;
  return html`<p>${dismissedBadge()} <a href="/findings/${marked.id}">You marked this finding as not a problem</a></p>`;
}

function checkBlock(title: string, kindLabel: string, ref: { id: string; version: string }, result: CheckResultWithObservations | null, state: Run['state'], findings: FindingWithEvents[]): SafeHtml {
  if (!result) {
    return html`<article class="card check">
      <h3>${title}</h3>
      <p class="muted">${kindLabel}</p>
      <p class="muted">Check <code>${ref.id}@${ref.version}</code></p>
      <p>${state === 'complete' ? html`<span class="badge badge--noverdict">No result (the run finished)</span>` : state === 'failed' ? noResultBadge() : html`<span class="badge badge--active">Waiting for the lab</span>`}</p>
    </article>`;
  }
  return html`<article class="card check">
    <h3>${title}</h3>
    <p class="muted">${kindLabel} &middot; ${formatDuration(result.durationMs)}</p>
    <p class="muted">Check <code>${ref.id}@${ref.version}</code></p>
    <p>${outcomeBadge(result.outcome)}</p>
    <p>${result.summary}</p>
    ${resultReliability(result).reliability === 'unconfirmed_session_negative_evidence' ? html`<p class="notice notice--warning">${UNCONFIRMED_SESSION_WARNING}</p>` : ''}
    ${result.checkId === CHECK_INPUT_NOT_LOGGED.id
      ? isLegacyInputResult(result)
        ? html`<p class="notice notice--warning"><strong>Historical warning:</strong> ${LEGACY_INPUT_NOTE[result.checkVersion === '3' ? 'fields' : 'all']} Observed violations remain valid. The original result is shown above unchanged; run the current check to verify.</p>`
        : html`<p class="muted">${INPUT_MARKER_NOTE}</p>`
      : ''}
    ${result.reason ? html`<p><strong>Reason:</strong> ${result.reason}</p>` : ''}
    ${result.observations.map((o) => observationBlock(o, result.checkVersion, isLegacyInputResult(result) && whyVersionUnproven(result.checkVersion, o.key) !== null, result.checkId !== CHECK_INPUT_NOT_LOGGED.id && !observationReliability(result, o).reliable, whyUnproven(result, o), markedNote(findings, result, o)))}
  </article>`;
}

/** `stale`: the lab could not be asked just now, so what is shown is what it said last. */
function modelUsageBlock(usage: ModelUsage, run: Run, stale: boolean): SafeHtml {
  const active = run.state === 'queued' || run.state === 'running';
  const { contextTokens: window, inFlight } = usage;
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
            Prompt: about ${formatCount(inFlight.promptTokensEstimate)} tokens${window === null ? '' : `, ${formatShare(inFlight.promptTokensEstimate, window)} of the configured context window`} (estimate).</dd>`
        : active
          ? html`<dt>${stale ? 'When last reported' : 'Right now'}</dt><dd>Not working on a request</dd>`
          : ''}
      <dt>Answered calls</dt><dd>${formatCount(usage.calls)}</dd>
      ${countedCalls(usage) > 0
        ? html`<dt>Configured context window</dt><dd>${context}</dd>
          <dt>Input tokens</dt><dd>${formatCount(usage.inputTokens)}${usage.cachedInputTokens === null ? '' : `, of which ${formatCount(usage.cachedInputTokens)} reported as cached`}</dd>
          <dt>Output tokens</dt><dd>${formatCount(usage.outputTokens)}${usage.reasoningTokens === null ? '' : `, of which ${formatCount(usage.reasoningTokens)} reported as reasoning`}</dd>
          <dt>Total tokens</dt><dd>${formatCount(usage.totalTokens)}</dd>`
        : ''}
      ${usage.callsWithoutUsage > 0
        ? html`<dt>Not counted</dt><dd>${formatCount(usage.callsWithoutUsage)} of ${formatCount(usage.calls)} answered calls: the model server sent no token counts with ${usage.callsWithoutUsage === 1 ? 'that reply' : 'those replies'}.</dd>`
        : ''}
    </dl>
    ${usage.calls === 0 ? html`<p class="muted">${noAnswerLine(run)}</p>` : ''}
  </div>`;
}

function modelSection(run: Run, stale: boolean): SafeHtml {
  const usage = run.modelUsage ?? [];
  if (usage.length === 0) {
    return html`<section class="card">
        <h2>Model</h2>
        <p class="muted">${noModelUsageLine(run)}</p>
      </section>`;
  }
  const totals = modelTotalsLine(usage);
  return html`<section class="card">
        <h2>Model</h2>
        ${usage.map((entry) => modelUsageBlock(entry, run, stale))}
        ${totals ? html`<p>${totals}</p>` : ''}
        <p class="muted">${modelUsageNotes(run)}</p>
      </section>`;
}

/**
 * What the run means for one finding. A run can have several events on it, of which a later one
 * replaced the earlier: only the one that counts is told in full, and what was so when it was
 * recorded stands next to what is so now.
 */
function changeItem(record: FindingWithEvents, report: RunReport): SafeHtml {
  const runId = report.run.id;
  const { finding } = record;
  const disposition = dispositionOf(record, runId);
  if (!disposition) return html``;
  const { event, earlier } = disposition;
  const warning = (e: typeof event) => {
    const reason = weakResultForEvent(record, report, e);
    return reason === 'ambiguous' ? AMBIGUOUS_RESULT_NOTE : reason ? WEAK_RESULT_NOTE : '';
  };
  const by = finding.resolvedRunId !== null && finding.resolvedRunId !== runId ? html`, by <a href="/runs/${finding.resolvedRunId}">another run</a>` : '';
  return html`<li><a href="/findings/${finding.id}">${finding.title}</a>: ${
    event ? `${findingEventLabel(event, record.events)}. ${event.detail}` : `${FINDING_STATUS_LABELS[finding.status]}. The records name this run as the one that settled it, but not when.`
  } ${(disposition.kind === 'settled' || disposition.kind === 'settled_before') ? warning(event) : ''}<span class="muted">${event ? `Recorded ${formatTime(event.createdAt)}. ` : ''}State now: ${FINDING_STATUS_LABELS[finding.status]}${by}${finding.dismissal ? ', marked by you as not a problem' : ''}.</span>${
    earlier.length ? html` <span class="muted">Recorded before that: ${earlier.map((e) => `${formatTime(e.createdAt)}, ${findingEventLabel(e, record.events)}${RESOLVED_EVENTS.has(e.type) && warning(e) ? `. ${warning(e)}` : ''}`).join('; ')}.</span>` : ''
  }</li>`;
}

/** Why a check of a finished run says nothing about the commit, to follow its title. */
function whyNoVerdict(result: CheckResultWithObservations | null): string {
  if (!result) return 'has no result, although the run finished.';
  // A pass that does not count: its warning stands with the check.
  if (result.outcome === 'pass') return 'passed, but this version of the check could pass without proving it.';
  return `${outcomeWords(result.outcome)}${result.reason ? `: ${clause(result.reason)}` : ''}.`;
}

/**
 * What a finished run found out, before anything else on its page: a run finishes just the same
 * when every check was skipped or could not run.
 */
function resultNotice({ run, checks }: RunReport): SafeHtml {
  const verdicts = countVerdicts(run, checks);
  const rows = run.checksRequested.map((ref) => ({ ref, result: checks.find((c) => c.checkId === ref.id && c.checkVersion === ref.version) ?? null }));
  const silent = rows.filter(({ result }) => !result || !givesVerdict(result));
  const problems = rows.flatMap(({ result }) => (result && givesVerdict(result) ? result.observations.filter(isProblemObservation) : [])).length;
  const found =
    verdicts.given === 0
      ? 'This review says nothing about whether the commit has bugs.'
      : problems > 0
        ? `${verdicts.given === 1 ? 'It' : 'They'} reported ${problems} ${problems === 1 ? 'problem' : 'problems'} on this commit.`
        : `${verdicts.given === 1 ? 'It' : 'They'} reported no problem on this commit. That is not proof that there are none.`;
  return notice(
    silent.length > 0 ? 'warning' : 'info',
    html`<p><strong>${verdictWords(verdicts)}.</strong> ${found}</p>
      ${silent.length > 0
        ? html`<p>${verdicts.given === 0 ? 'Why:' : 'Nothing is known from the others:'}</p>
          <ul>${silent.map(({ ref, result }) => html`<li><strong>${findCatalogEntry(ref)?.title ?? catalogTitle(ref.id)}</strong> ${whyNoVerdict(result)}</li>`)}</ul>`
        : ''}`,
  );
}

export function renderRun(ctx: PageContext, view: RunView): string {
  const { run, project, checks } = view.report;
  const active = run.state === 'queued' || run.state === 'running';
  const finished = !active;
  const cancelled = wasCancelled(run);
  const place = placeInLine(run);
  const verdicts = countVerdicts(run, checks);

  const status = html`<dl class="facts">
    <dt>Repository</dt><dd><a href="/projects/${project.id}">${project.repoFullName}</a></dd>
    <dt>Commit</dt><dd><code>${run.commitSha}</code> ${run.commitSummary}</dd>
    <dt>Mode</dt><dd>${run.mode}</dd>
    <dt>Lab runner</dt><dd>${run.labRunner ?? 'not reported yet'}</dd>
    <dt>State</dt><dd>${runResultBadge(run, verdicts)}${run.progress && active ? html` ${run.progress.phase} (${run.progress.checks_done} of ${run.progress.checks_total} checks done)` : ''}</dd>
    ${place === null ? '' : html`<dt>Place in line</dt><dd>${place}. <span class="muted">The lab runs one review at a time, for everyone on this site.</span></dd>`}
    ${run.attempt > 1 ? html`<dt>Attempt</dt><dd>${run.attempt}</dd>` : ''}
    <dt>Requested</dt><dd>${formatTime(run.createdAt)}</dd>
    ${run.finishedAt ? html`<dt>Finished</dt><dd>${formatTime(run.finishedAt)}</dd>` : ''}
  </dl>`;

  const failure =
    run.state === 'failed'
      ? html`<div class="notice notice--${cancelled ? 'info' : 'error'}" role="${cancelled ? 'status' : 'alert'}">
          <p><strong>${cancelled ? CANCELLED_LABEL : INCOMPLETE_LABEL}</strong></p>
          ${run.failure && !cancelled ? html`<p>${run.failure.code}: ${run.failure.message}</p>` : ''}
          <p>Nothing in this run counts as a pass, and nothing here is evidence of a fix.</p>
        </div>`
      : '';

  const checkBlocks = run.checksRequested.map((ref) => {
    const result = checks.find((c) => c.checkId === ref.id && c.checkVersion === ref.version) ?? null;
    const entry = findCatalogEntry(ref);
    // A retired version keeps the title of its check: the bare id (`input-not-logged`) says more than the check shows.
    const title = entry?.title ?? catalogTitle(ref.id);
    const kind = result?.kind ?? entry?.kind ?? 'assertion';
    return checkBlock(title, CHECK_KIND_LABELS[kind], ref, result, run.state, view.events);
  });

  const events = view.events.length
    ? html`<ul class="events">${view.events.map((record) => changeItem(record, view.report))}</ul>`
    : html`<p class="muted">${finished ? 'This run did not change any findings.' : 'Findings are updated when the run finishes.'}</p>`;

  return layout(ctx, {
    section: 'projects',
    title: `Run on ${run.commitSha.slice(0, 7)}`,
    refreshSeconds: active ? 3 : undefined,
    body: html`<header class="page-intro"><h1 class="page-intro__title">Review of ${project.repoFullName}</h1>
      <p><a class="button" href="/runs/${run.id}/export">Export report</a>${active && !isCancelling(run) ? html` ${cancelReviewForm(ctx, run.id)}` : ''}</p>
      </header>
      ${isCancelling(run) ? notice('info', 'This review is being cancelled. It ends as soon as the lab has stopped it.') : ''}
      ${run.state === 'complete' && run.cancelRequestedAt ? notice('info', 'This review was finished before it could be cancelled, so its results are here.') : ''}
      ${view.syncFailed ? notice('warning', 'The latest status could not be fetched from the lab. Showing the stored run.') : ''}
      ${labWaitNotes(run, formatTime).map((note) => notice('warning', note))}
      ${failure}
      ${run.state === 'complete' ? resultNotice(view.report) : ''}
      <section class="card">${status}</section>
      <h2 class="section-heading">Checks</h2>
      ${checkBlocks}
      ${modelSection(run, view.syncFailed || Boolean(run.labUnreachableSince ?? run.labJobMissingSince))}
      <section class="card">
        <h2>What this run changed in findings</h2>
        ${events}
      </section>
      <p class="links"><a href="/projects/${project.id}">Back to the project</a>
        ${view.previousRunId ? html` &middot; <a href="/projects/${project.id}/compare?base=${view.previousRunId}&amp;head=${run.id}">Compare with the previous run</a>` : ''}</p>`,
  });
}
