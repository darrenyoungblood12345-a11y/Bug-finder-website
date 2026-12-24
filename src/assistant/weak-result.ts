import type { FindingWithEvents, RunReport } from '../core/types.ts';
import { AMBIGUOUS_RESULT_NOTE, weakResultForEvent } from '../reviews/disposition.ts';
import { RESOLVED_EVENTS } from '../reviews/reconcile.ts';
import { isUnconfirmedSession } from '../reviews/ledger.ts';

export const SESSION_WARNING = 'The session was not confirmed, so this satisfied observation does not establish a fix. Run the check again on the newest commit.';
export const WEAK_INPUT_WARNING = 'This historical input observation is unreliable: that version of the check could miss input in output, or count a test entry that the app had rejected, so it does not establish a fix. Run the check again on the newest commit.';

/** Check current and historical resolver runs against their stored observations. */
export function weakResolution(record: FindingWithEvents, report: RunReport | null, runId = report?.run.id): string | null {
  if (!runId) return null;
  const events = record.events.filter((e) => e.runId === runId && RESOLVED_EVENTS.has(e.type));
  const reasons = (events.length ? events : [null]).map((event) => weakResultForEvent(record, report, event));
  return [reasons.includes('session') ? SESSION_WARNING : null, reasons.includes('other') ? WEAK_INPUT_WARNING : null, reasons.includes('ambiguous') ? AMBIGUOUS_RESULT_NOTE : null].filter((warning): warning is string => warning !== null).join(' ') || null;
}

export function hasUnconfirmedSession(report: RunReport): boolean {
  return report.checks.some((c) => c.observations.some((o) => isUnconfirmedSession(c, o)));
}
