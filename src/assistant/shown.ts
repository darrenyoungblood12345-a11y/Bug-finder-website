import type { CheckOutcome, CheckResultWithObservations, Finding, FindingWithEvents, ObservationStatus } from '../core/types.ts';
import type { Store } from '../core/ports.ts';
import { WEAK_RESULT_NOTE, resolverOf, restsOnWeakResult } from '../reviews/disposition.ts';
import { speaksForItem } from '../reviews/ledger.ts';

/**
 * What a stored result shows, for everything the assistant says or lets through: its own
 * sentences, the records it sends to a model, and the check of what the model replied. Which
 * results are evidence is the ledger's to say (src/reviews/ledger.ts), and a pass that is not
 * evidence is not told as a pass by any of the three.
 */

/** "unconfirmed": stored as a pass, or as satisfied, by a version of the check that could report it without proving it. */
export type Unconfirmed = 'unconfirmed';
export const UNCONFIRMED_NOTE = 'An earlier version of this check reported a pass here without proving it, so it does not count as one. Run the check again to be sure.';

type Observed = CheckResultWithObservations['observations'][number];

export function shownStatus(check: CheckResultWithObservations, o: Observed): ObservationStatus | Unconfirmed {
  return check.kind === 'assertion' && o.status === 'satisfied' && !speaksForItem(check, o, null) ? 'unconfirmed' : o.status;
}

export function shownOutcome(check: CheckResultWithObservations): CheckOutcome | Unconfirmed {
  return check.outcome === 'pass' && check.observations.some((o) => shownStatus(check, o) === 'unconfirmed') ? 'unconfirmed' : check.outcome;
}

/** The note that goes with a finding that is resolved by such a result, or null. */
export function weakResolution(store: Store, userId: string, record: FindingWithEvents): string | null {
  const resolver = resolverOf(record);
  return resolver !== null && restsOnWeakResult(record, store.getRunReport(userId, resolver)) ? WEAK_RESULT_NOTE : null;
}

/** How many of these findings are resolved by such a result. */
export function countWeaklyResolved(store: Store, userId: string, findings: Finding[]): number {
  return findings.filter((f) => {
    const record = f.status === 'open' ? null : store.getFinding(userId, f.id);
    return record !== null && weakResolution(store, userId, record) !== null;
  }).length;
}

/**
 * What can be said where something is one of two things and the records do not show which: only
 * what holds either way.
 */
export function eitherWay<T>(one: T, other: T, unsettled: T): T {
  return one === other ? one : unsettled;
}
