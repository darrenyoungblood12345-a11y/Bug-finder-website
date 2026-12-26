import type { CheckKind, CheckOutcome, CommitRelation, FindingEvent, FindingEventType, FindingKind, FindingStatus, Location, Run, RunState } from '../core/types.ts';
import type { ComparisonSideState, ObservationChange } from '../core/ports.ts';
import { isCancelling, wasCancelled } from '../reviews/cancelled.ts';
import { eventInvalidated } from '../reviews/history.ts';
import { DISMISSED_LABEL } from '../reviews/dismissal.ts';
import { verdictWords } from '../reviews/verdicts.ts';
import type { VerdictCount } from '../reviews/verdicts.ts';
import { html } from './html.ts';
import type { SafeHtml } from './html.ts';

export const OUTCOME_LABELS: Record<CheckOutcome, string> = {
  pass: 'Passed',
  fail: 'Failed',
  flagged: 'Flagged (suspicion from source)',
  nothing_flagged: 'Nothing flagged (not proof of absence)',
  skipped: 'Skipped (did not run)',
  unsupported: 'Unsupported (did not run)',
  error: 'Error (no verdict)',
};

/** Only a pass is styled as a success. Everything that is not a verdict is neutral or a warning. */
const OUTCOME_CLASSES: Record<CheckOutcome, string> = {
  pass: 'badge--pass',
  fail: 'badge--fail',
  flagged: 'badge--flagged',
  nothing_flagged: 'badge--neutral',
  skipped: 'badge--noverdict',
  unsupported: 'badge--noverdict',
  error: 'badge--error',
};

export function outcomeBadge(outcome: CheckOutcome): SafeHtml {
  return html`<span class="badge ${OUTCOME_CLASSES[outcome]}">${OUTCOME_LABELS[outcome]}</span>`;
}

export const INCOMPLETE_LABEL = 'Incomplete: the lab did not finish this run';
export const CANCELLED_LABEL = 'Cancelled before it finished';
export const NO_RESULT_LABEL = 'No result (the run did not finish)';

export function noResultBadge(): SafeHtml {
  return html`<span class="badge badge--noverdict">${NO_RESULT_LABEL}</span>`;
}

export const RUN_STATE_LABELS: Record<RunState, string> = {
  queued: 'Queued',
  running: 'Running',
  complete: 'Finished',
  failed: 'Incomplete',
};

type RunWithState = Pick<Run, 'state' | 'failure' | 'cancelRequestedAt'>;

export function runStateLabel(run: RunWithState): string {
  if (wasCancelled(run)) return 'Cancelled';
  return isCancelling(run) ? 'Cancelling' : RUN_STATE_LABELS[run.state];
}

export function runStateBadge(run: RunWithState): SafeHtml {
  const cls = wasCancelled(run) || run.state === 'complete' ? 'badge--neutral' : run.state === 'failed' ? 'badge--error' : 'badge--active';
  return html`<span class="badge ${cls}">${runStateLabel(run)}</span>`;
}

/** Where a waiting review stands in the lab's line, or null when it is not waiting or the lab has not said. */
export function placeInLine(run: Pick<Run, 'state' | 'jobsAhead' | 'cancelRequestedAt'>): string | null {
  const ahead = run.jobsAhead ?? null;
  if (run.state !== 'queued' || isCancelling(run) || ahead === null) return null;
  if (ahead === 0) return 'Next to start';
  return ahead === 1 ? '1 review is ahead of this one' : `${formatCount(ahead)} reviews are ahead of this one`;
}

export const NO_VERDICT_LABEL = 'Finished, no verdict';

/** The state of a run and, once it has finished, how many of its checks gave a verdict: "Finished" alone reads as if all did. */
export function runResultBadge(run: RunWithState, verdicts: VerdictCount | null | undefined): SafeHtml {
  if (run.state !== 'complete' || !verdicts) return runStateBadge(run);
  const badge = verdicts.given === 0 ? html`<span class="badge badge--noverdict">${NO_VERDICT_LABEL}</span>` : runStateBadge(run);
  return html`${badge} <span class="muted">${verdictWords(verdicts)}</span>`;
}

export const CHECK_KIND_LABELS: Record<CheckKind, string> = {
  assertion: 'Assertion (runs the app)',
  source_review: 'Source review (reads the code)',
};

export const FINDING_KIND_LABELS: Record<FindingKind, string> = {
  failed_assertion: 'Failed assertion (observed by running the app)',
  source_suspicion: 'Source suspicion (from reading the code)',
};

export const FINDING_STATUS_LABELS: Record<FindingStatus, string> = {
  open: 'Open',
  verification_required: 'Verification required',
  verified_fixed: 'Verified fixed',
  no_longer_flagged: 'No longer flagged',
};

export function findingStatusBadge(status: FindingStatus): SafeHtml {
  const cls = status === 'open' ? 'badge--fail' : status === 'verification_required' ? 'badge--noverdict' : status === 'verified_fixed' ? 'badge--pass' : 'badge--neutral';
  return html`<span class="badge ${cls}">${FINDING_STATUS_LABELS[status]}</span>`;
}

/** The owner's own mark on a finding. Never styled as a success: it is no result. */
export function dismissedBadge(): SafeHtml {
  return html`<span class="badge badge--neutral">${DISMISSED_LABEL}</span>`;
}

export const FINDING_EVENT_LABELS: Record<FindingEventType, string> = {
  opened: 'Opened',
  observed_again: 'Seen again',
  verified_fixed: 'Verified fixed',
  no_longer_flagged: 'No longer flagged',
  reopened: 'Reopened',
  verification_withdrawn: 'Verification withdrawn (not a new failure)',
  not_evaluated: 'Not evaluated (status unchanged)',
  passed_same_commit: 'Check passed on the same commit (not counted as a fix)',
  passed_unrelated_commit: 'Check passed on a commit that is not newer (not counted as a fix)',
};

export { eventInvalidated };

export function findingEventLabel(event: FindingEvent, events: readonly FindingEvent[]): string {
  return `${FINDING_EVENT_LABELS[event.type]}${eventInvalidated(event, events) ? ' (invalidated)' : ''}`;
}

export const CHANGE_LABELS: Record<ObservationChange, string> = {
  fixed: 'Verified fixed',
  passed_not_newer: 'Passed, but not counted as a fix',
  still_present: 'Still present',
  new: 'New',
  no_longer_flagged: 'No longer flagged',
  not_flagged_not_newer: 'Not flagged, but not counted as resolved',
  unchanged_ok: 'Unchanged (satisfied)',
  not_evaluated: 'Not evaluated (not a pass, not a fix)',
  passed_finding_open: 'Passed on a newer commit, but the finding is still open',
  not_flagged_finding_open: 'Not flagged on a newer commit, but the finding is still open',
};

const CHANGE_CLASSES: Record<ObservationChange, string> = {
  fixed: 'badge--pass',
  passed_not_newer: 'badge--noverdict',
  still_present: 'badge--fail',
  new: 'badge--fail',
  no_longer_flagged: 'badge--neutral',
  not_flagged_not_newer: 'badge--noverdict',
  unchanged_ok: 'badge--neutral',
  not_evaluated: 'badge--noverdict',
  passed_finding_open: 'badge--noverdict',
  not_flagged_finding_open: 'badge--noverdict',
};

/** What a comparison side shows when it has no stored result, by why it has none. */
export const SIDE_STATE_LABELS: Record<Exclude<ComparisonSideState, 'result'>, string> = {
  not_requested: 'Not requested in this run',
  pending: 'Requested; the run has not finished yet',
  incomplete: 'Requested; the run did not finish, so there is no result',
  missing: 'Requested; the finished run has no result for this check',
};

export function changeBadge(change: ObservationChange): SafeHtml {
  return html`<span class="badge ${CHANGE_CLASSES[change]}">${CHANGE_LABELS[change]}</span>`;
}

/** How the head commit relates to the base commit, as words between the two. */
export const RELATION_WORDS: Record<CommitRelation, string> = {
  ahead: 'newer than',
  behind: 'older than',
  identical: 'the same commit as',
  diverged: 'has diverged from',
  unknown: 'relation unknown',
};

export function relationSentence(relation: CommitRelation, head: string, base: string): string {
  if (relation === 'unknown') return `Commit ${head} and commit ${base}: relation unknown.`;
  if (relation === 'diverged') return `Commit ${head} has diverged from commit ${base}.`;
  return `Commit ${head} is ${RELATION_WORDS[relation]} commit ${base}.`;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function describeLocation(location: Location): string {
  if (location.type === 'scenario') {
    return location.step ? `Scenario ${location.scenario}, step ${location.step}` : `Scenario ${location.scenario}`;
  }
  const lines = location.line_end && location.line_end !== location.line_start ? `lines ${location.line_start}-${location.line_end}` : `line ${location.line_start}`;
  return `${location.path}, ${lines}`;
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '';
  return iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC').replace(/Z$/, ' UTC');
}

/** The month, day, hour and minute of a time, for a list where the year and the seconds are in the way: 12-21 18:01 UTC. */
export function shortTime(iso: string | null | undefined): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso)) return '';
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)} UTC`;
}

/** A whole number with thousands separators: 1,048,576. */
export function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

/**
 * A share of two whole numbers as a whole percentage, rounded down: 100% is exactly full, more
 * than that is "over 100%", and a small share is never rounded to nothing. Counted in whole
 * numbers, because 29 / 100 * 100 is a little less than 29 as a fraction.
 */
export function formatShare(part: number, whole: number): string {
  if (part <= 0) return '0%';
  if (part > whole) return 'over 100%';
  const percent = (BigInt(part) * 100n) / BigInt(whole);
  return percent === 0n ? 'less than 1%' : `${percent}%`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}
