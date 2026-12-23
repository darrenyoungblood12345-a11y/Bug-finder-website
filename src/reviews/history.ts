import type { FindingEvent, FindingEventType } from '../core/types.ts';

/** What a finding's history says by now: a resolution in it can be withdrawn later, and its event stays. */

/** The events of a run that saw the problem. */
export const SEEN_EVENTS: ReadonlySet<FindingEventType> = new Set<FindingEventType>(['opened', 'observed_again', 'reopened']);
/** The events that say a run resolved the finding. */
export const RESOLVED_EVENTS: ReadonlySet<FindingEventType> = new Set<FindingEventType>(['verified_fixed', 'no_longer_flagged']);

/**
 * How the detail of a `verification_withdrawn` event starts when it withdraws whatever resolved the
 * finding until then (see withdrawResolution in reconcile.ts). The audit of old input-logging
 * results (src/db/input-resolution-audit.ts) names one event instead, because a run can have more
 * than one result, or says that the event is missing.
 */
export const WITHDRAWS_RESOLUTION = 'The recorded resolution is withdrawn: ';

/** The one event that a withdrawal names; null when it names none. */
function withdrawalTarget(detail: string): string | null {
  return /^Audit withdrawal of verification event ([^:]+):/.exec(detail)?.[1] ?? null;
}

type HistoryEvent = Pick<FindingEvent, 'type' | 'detail'>;

function withdrawsWhatStands(event: HistoryEvent): boolean {
  return event.type === 'verification_withdrawn' && event.detail.startsWith(WITHDRAWS_RESOLUTION);
}

/** Whether the event leaves the finding without a resolution, whatever is recorded before it. */
export function endsResolutions(event: HistoryEvent): boolean {
  return event.type === 'reopened' || (event.type === 'verification_withdrawn' && withdrawalTarget(event.detail) === null);
}

/** Whether a later event withdrew this one, because the evidence did not show what it says. Being reopened is not that: the fix held until then. */
export function eventInvalidated(event: FindingEvent, events: readonly FindingEvent[]): boolean {
  if (!RESOLVED_EVENTS.has(event.type)) return false;
  const own = events.filter((e) => e.findingId === event.findingId && e.projectId === event.projectId);
  if (own.some((e) => e.type === 'verification_withdrawn' && withdrawalTarget(e.detail) === event.id)) return true;
  const at = own.findIndex((e) => e.id === event.id);
  const end = at < 0 ? undefined : own.slice(at + 1).find((e) => e.type === 'reopened' || withdrawsWhatStands(e));
  return end !== undefined && withdrawsWhatStands(end);
}

/** The event that says what resolves the finding now; null when it was never resolved, or not any more. */
export function resolutionInHistory(events: readonly FindingEvent[]): FindingEvent | null {
  const last = events.findLast((e) => endsResolutions(e) || (RESOLVED_EVENTS.has(e.type) && !eventInvalidated(e, events)));
  return last && RESOLVED_EVENTS.has(last.type) ? last : null;
}

/** The run the finding's history says resolves it now; null when it was never resolved, or not any more. */
export function resolverInHistory(events: readonly FindingEvent[]): string | null {
  return resolutionInHistory(events)?.runId ?? null;
}
