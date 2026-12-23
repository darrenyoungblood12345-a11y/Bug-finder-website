import type { FindingEvent, FindingWithEvents } from '../core/types.ts';
import { RESOLVED_EVENTS, resolverInHistory } from './reconcile.ts';

interface As<Kind, Event = FindingEvent> {
  kind: Kind;
  /** The run's event that says so. */
  event: Event;
  /** The run's other events on the finding, oldest first: what `event` replaced, to be shown as history with its date. */
  earlier: FindingEvent[];
}

/**
 * What one run means for one finding by what the records say now. A run's events on a finding are
 * a history: a pass that did not count can count once a commit relation is learned, and a fix can
 * be withdrawn by a later run, or because the evidence on record does not show it. So a run has
 * one disposition per finding, not one per event:
 *  - `settled`: the finding is resolved now, and this is the run the records name for it (older
 *    records can name it without an event that says so).
 *  - `settled_before`: this run resolved it once. Since then it was opened again, or the records
 *    name another run. `event` is the one that withdrew that, when it is this run's own.
 *  - `reported`: this run observed the problem.
 *  - `not_settled`: this run was asked about it and never resolved it.
 */
export type Disposition = As<'settled', FindingEvent | null> | As<'settled_before'> | As<'reported'> | As<'not_settled'>;

const REPORTED_EVENTS: ReadonlySet<FindingEvent['type']> = new Set<FindingEvent['type']>(['opened', 'observed_again', 'reopened']);

/** The run the records name for a finding that is resolved now. */
function resolverOf({ finding, events }: FindingWithEvents): string | null {
  return finding.status === 'open' ? null : (finding.resolvedRunId ?? resolverInHistory(events));
}

/** The one disposition of a finding for a run. Null when the run has nothing to do with its history. */
export function dispositionOf(record: FindingWithEvents, runId: string): Disposition | null {
  const { events } = record;
  const own = events.filter((e) => e.runId === runId);
  const resolvedBy = resolverOf(record);
  const without = (event: FindingEvent | null): FindingEvent[] => own.filter((e) => e !== event);

  const fix = own.findLast((e) => RESOLVED_EVENTS.has(e.type)) ?? null;
  if (resolvedBy === runId) return { kind: 'settled', event: fix, earlier: without(fix) };
  const ended = own.findLast((e) => RESOLVED_EVENTS.has(e.type) || e.type === 'resolution_withdrawn');
  if (ended) return { kind: 'settled_before', event: ended, earlier: without(ended) };
  const report = own.findLast((e) => REPORTED_EVENTS.has(e.type));
  if (report) return { kind: 'reported', event: report, earlier: without(report) };
  const last = own.at(-1);
  return last ? { kind: 'not_settled', event: last, earlier: without(last) } : null;
}
