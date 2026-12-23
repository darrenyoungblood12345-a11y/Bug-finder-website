import type { CheckOutcome, CheckResultWithObservations, ObservationStatus } from '../core/types.ts';
import { speaksForItem } from '../reviews/ledger.ts';

/**
 * What a stored result shows, for everything the assistant says or lets through: its own
 * sentences, the records it sends to a model, and the check of what the model replied. Which
 * results are evidence is the ledger's to say (src/reviews/ledger.ts), and a pass that is not
 * evidence is not told as a pass by any of the three. Findings are brought in line before anybody
 * reads them: one that was closed on such a result requires verification again (settleProject in
 * src/reviews/reconcile.ts). What weak-result.ts says is for one that could not be.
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

/**
 * What can be said where something is one of two things and the records do not show which: only
 * what holds either way.
 */
export function eitherWay<T>(one: T, other: T, unsettled: T): T {
  return one === other ? one : unsettled;
}
