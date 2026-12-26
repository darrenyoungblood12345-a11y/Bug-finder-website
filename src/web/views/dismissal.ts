import type { Finding, FindingWithEvents } from '../../core/types.ts';
import { catalogTitle } from '../../checks/catalog.ts';
import { DISMISSAL_REASONS, MAX_DISMISSAL_NOTE, dismissalEndWords, isUnresolved, reasonLabel, setAside } from '../../reviews/dismissal.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { FINDING_KIND_LABELS, dismissedBadge, findingStatusBadge, formatTime } from '../labels.ts';
import { csrfField, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';

/** What was asked of a finding and not done, with what the person had filled in. */
export interface DismissalFailure {
  problem: string;
  reason: string;
  note: string;
}

/** The part of a finding's page where it is marked as not a problem, or brought back. */
export function dismissalSection(ctx: PageContext, finding: Finding, failure: DismissalFailure | null): SafeHtml {
  const problem = failure ? notice('error', failure.problem) : '';
  const { dismissal } = finding;
  if (dismissal) {
    return html`<section class="card" id="not-a-problem">
        <h2>You marked this as not a problem</h2>
        ${problem}
        <dl class="facts">
          <dt>Reason</dt><dd>${reasonLabel(dismissal.reason)}</dd>
          ${dismissal.note ? html`<dt>Your note</dt><dd class="prewrap">${dismissal.note}</dd>` : ''}
          <dt>Marked</dt><dd>${formatTime(dismissal.createdAt)}</dd>
        </dl>
        <p class="muted">${
          isUnresolved(finding)
            ? 'This is your decision, not a result: no check has shown that it is fixed. It is not counted with the open findings, and reviews still record what they see.'
            : 'A review has resolved it as well: see the status above. Your mark stays, so it is not counted with the open findings if it is reported again.'
        }${dismissal.reason === 'outdated' ? ' If a review of another commit reports it again, it comes back by itself.' : ''}</p>
        <form method="post" action="/findings/${finding.id}/restore">${csrfField(ctx)}<button type="submit" class="button">Bring it back</button></form>
      </section>`;
  }
  if (!isUnresolved(finding)) return html`${problem}`;
  return html`<section class="card" id="not-a-problem">
        <h2>Not a problem?</h2>
        ${problem}
        <details${failure ? html` open` : ''}>
          <summary>Mark this finding as not a problem</summary>
          <form method="post" action="/findings/${finding.id}/dismiss" class="dismiss-form">
            ${csrfField(ctx)}
            <fieldset class="checks">
              <legend>Why?</legend>
              ${DISMISSAL_REASONS.map(
                ({ reason, label, hint }) => html`<div class="check-option">
                <label><input type="radio" name="reason" value="${reason}" required${failure?.reason === reason ? html` checked` : ''}> <strong>${label}</strong></label>
                <p class="muted">${hint}</p>
              </div>`,
              )}
            </fieldset>
            <label class="field">Note (optional)
              <textarea name="note" rows="2" maxlength="${MAX_DISMISSAL_NOTE}">${failure?.note ?? ''}</textarea></label>
            <p class="muted">It leaves the open findings and their count. You can bring it back at any time.</p>
            <button type="submit" class="button button--primary">Mark as not a problem</button>
          </form>
        </details>
      </section>`;
}

/** The findings of a project that would be open, or ask for verification, if their owner had not marked them. Nothing when there are none. */
export function setAsideSection(findings: Finding[]): SafeHtml {
  const marked = findings.flatMap((finding) => {
    const dismissal = setAside(finding);
    return dismissal ? [{ finding, dismissal }] : [];
  });
  if (marked.length === 0) return html``;
  return html`<section class="card">
        <h2>Marked as not a problem (${marked.length})</h2>
        <p class="muted">You set these aside. No check has shown that they are fixed.</p>
        <div class="table-scroll" role="region" aria-label="Findings marked as not a problem" tabindex="0">
        <table class="table">
          <thead><tr><th>Finding</th><th>Kind</th><th>Check</th><th>Severity</th><th>Your reason</th></tr></thead>
          <tbody>
            ${marked.map(
              ({ finding: f, dismissal }) => html`<tr>
              <td><a href="/findings/${f.id}">${f.title}</a></td>
              <td>${FINDING_KIND_LABELS[f.kind]}</td>
              <td>${catalogTitle(f.checkId)}</td>
              <td>${f.severity}</td>
              <td>${reasonLabel(dismissal.reason)}${dismissal.note ? html`<br><span class="muted prewrap">${dismissal.note}</span>` : ''}</td>
            </tr>`,
            )}
          </tbody>
        </table>
        </div>
      </section>`;
}

/** The state of a finding: what the evidence says, and next to it that its owner has marked it. */
export function findingState(finding: Pick<Finding, 'status' | 'dismissal'>): SafeHtml {
  return finding.dismissal ? html`${findingStatusBadge(finding.status)} ${dismissedBadge()}` : findingStatusBadge(finding.status);
}

/** What the owner did with the finding, for its history: each with its time. */
export function dismissalEntries(record: FindingWithEvents): Array<{ at: string; entry: SafeHtml }> {
  const entry = (at: string, title: string, text: string, note = '') => ({
    at,
    entry: html`<li><strong>${title}</strong> <span class="muted">${formatTime(at)}</span>
              <p>${text}</p>${note ? html`
              <p class="prewrap">${note}</p>` : ''}</li>`,
  });
  return (record.dismissals ?? []).flatMap((d) => [
    entry(d.createdAt, 'Marked as not a problem by you', `${reasonLabel(d.reason)}.`, d.note),
    ...(d.endedAt === null ? [] : [entry(d.endedAt, 'Brought back', dismissalEndWords(d))]),
  ]);
}
