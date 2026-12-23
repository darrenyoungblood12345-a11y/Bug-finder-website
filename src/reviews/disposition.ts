import type { FindingEvent, FindingWithEvents, RunReport } from '../core/types.ts';
import { CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../checks/catalog.ts';
import { speaksForItem, isUnconfirmedSession } from './ledger.ts';
import { RESOLVED_EVENTS, resolverInHistory } from './reconcile.ts';
import { eventInvalidated } from '../web/labels.ts';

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
 * be withdrawn by a later run. So a run has one disposition per finding, not one per event:
 *  - `settled`: the finding is resolved now, and this is the run the records name for it (older
 *    records can name it without an event that says so).
 *  - `settled_before`: this run resolved it once. Since then it was opened again, or the records
 *    name another run.
 *  - `reported`: this run observed the problem.
 *  - `not_settled`: this run was asked about it and never resolved it.
 */
export type Disposition = As<'settled', FindingEvent | null> | As<'settled_before'> | As<'reported'> | As<'not_settled'>;

const REPORTED_EVENTS: ReadonlySet<FindingEvent['type']> = new Set<FindingEvent['type']>(['opened', 'observed_again', 'reopened']);

/** The run the records name for a finding that is resolved now. */
export function resolverOf({ finding, events }: FindingWithEvents): string | null {
  return finding.status === 'open' || finding.status === 'verification_required' ? null : (finding.resolvedRunId ?? resolverInHistory(events.filter((e) => !eventInvalidated(e, events))));
}

/** The one disposition of a finding for a run. Null when the run has nothing to do with its history. */
export function dispositionOf(record: FindingWithEvents, runId: string): Disposition | null {
  const { events } = record;
  const own = events.filter((e) => e.runId === runId);
  const resolvedBy = resolverOf(record);
  const without = (event: FindingEvent | null): FindingEvent[] => own.filter((e) => e !== event);

  const fix = own.findLast((e) => RESOLVED_EVENTS.has(e.type) && !eventInvalidated(e, events)) ?? null;
  if (resolvedBy === runId) return { kind: 'settled', event: fix, earlier: without(fix) };
  if (fix) return { kind: 'settled_before', event: fix, earlier: without(fix) };
  const report = own.findLast((e) => REPORTED_EVENTS.has(e.type));
  if (report) return { kind: 'reported', event: report, earlier: without(report) };
  const last = own.at(-1);
  return last ? { kind: 'not_settled', event: last, earlier: without(last) } : null;
}

/**
 * Whether a finding is resolved by a result that is not evidence any more: an earlier version of
 * the check could report the item satisfied without proving it (see speaksForItem). Such a finding
 * keeps its status, so wherever that is explained, this is said with it. `report` is the resolving
 * run's (see resolverOf).
 */
export function restsOnWeakResult(record: FindingWithEvents, report: RunReport | null): boolean {
  const resolver = resolverOf(record);
  if (resolver === null || (report !== null && report.run.id !== resolver)) return false;
  const event = dispositionOf(record, resolver)?.event ?? null;
  return weakResultForEvent(record, report, event) !== null;
}

export const AMBIGUOUS_RESULT_NOTE = 'The observation behind this recorded fix cannot be identified, so it is not reliable evidence of a fix. Run the check again on the newest commit.';

/** Attribute a fix to its exact observation; absent IDs cannot rule out a weak candidate. */
export function weakResultForEvent(record: FindingWithEvents, report: RunReport | null, event: FindingEvent | null): 'session' | 'other' | 'ambiguous' | null {
  const target = record.finding.checkId === CHECK_SESSION_COOKIE_HTTPONLY.id || record.finding.checkId === CHECK_INPUT_NOT_LOGGED.id;
  if (!report || report.run.projectId !== record.finding.projectId || report.project.id !== record.finding.projectId || (event ? event.runId !== report.run.id || event.projectId !== record.finding.projectId : resolverOf(record) !== null && resolverOf(record) !== report.run.id)) return target ? 'ambiguous' : null;
  const checks = report.checks.filter((c) => c.checkId === record.finding.checkId);
  if (target && checks.length === 0) return 'ambiguous';
  const candidates = checks.flatMap((result) => result.observations.filter((o) => o.key === record.finding.key).map((observation) => ({ result, observation })));
  if (target && candidates.length === 0) return 'ambiguous';
  const exact = event?.observationId ? candidates.filter(({ observation }) => observation.id === event.observationId) : candidates;
  if (target && ((event?.observationId && exact.length !== 1) || !exact.some(({ observation }) => observation.status === 'satisfied'))) return 'ambiguous';
  // A broken reference is ambiguous, not proof that the first result was the one used.
  const selected = exact.length ? exact : candidates;
  const weak = selected.filter(({ result, observation }) => observation.status === 'satisfied' && !speaksForItem(result, observation, null));
  if (target && weak.length > 0 && weak.length !== selected.length && exact.length !== 1) return 'ambiguous';
  if (weak.some(({ result, observation }) => isUnconfirmedSession(result, observation))) return 'session';
  if (weak.length) return 'other';
  if ((!event?.observationId && candidates.length > 1 || !!event?.observationId && exact.length !== 1) && selected.some(({ observation }) => observation.status === 'satisfied')) return 'ambiguous';
  return null;
}

/** Whether any historical resolution event in this run relied on weak evidence. */
export function weakResultForRun(record: FindingWithEvents, report: RunReport | null): boolean {
  if (!report) return false;
  const events = record.events.filter((e) => e.runId === report.run.id && RESOLVED_EVENTS.has(e.type));
  return events.length ? events.some((e) => weakResultForEvent(record, report, e) !== null) : weakResultForEvent(record, report, null) !== null;
}
export const WEAK_RESULT_NOTE =
  'The result behind this could report the item satisfied without proving it. It no longer counts as evidence of a fix: run the check again on the newest commit to be sure.';
