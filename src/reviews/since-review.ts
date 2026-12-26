import { CHECK_CATALOG } from '../checks/catalog.ts';
import type { CatalogEntry, CommitDistance, CommitInfo } from '../core/ports.ts';
import type { Run } from '../core/types.ts';
import { isCancelling } from './cancelled.ts';

/** How many of a project's newest runs are looked through for the last review. */
export const RUNS_SCANNED_FOR_LAST_REVIEW = 200;

/** How the newest commit of the default branch stands to what was reviewed before. */
export interface SinceReview {
  newest: CommitInfo;
  /** The last review (see lastReviewOf). */
  review: Run;
  /** The checks of that review, in the versions that can be selected now. */
  checks: CatalogEntry[];
  /** Whether a newer run exists that had only some of these checks, such as one made with "Check the fix". */
  partialSince: boolean;
  /** The runs of the newest commit that did not fail and are not being cancelled, newest first. */
  onNewest: Run[];
  /** Whether those runs had every one of these checks. */
  reviewed: boolean;
}

function checkIds(runs: Run[]): Set<string> {
  return new Set(runs.flatMap((run) => run.checksRequested.map((ref) => ref.id)));
}

/**
 * The run that counts as the last review: the newest one, unless an older one had all of its checks
 * and more. So a run of a single check on a new commit does not hide that the other checks have not
 * seen that commit. `runs`: newest first, without failed ones.
 */
function lastReviewOf(runs: Run[]): Run | null {
  let last: Run | null = null;
  let had = new Set<string>();
  for (const run of runs) {
    const has = checkIds([run]);
    if (last !== null && !(has.size > had.size && [...had].every((id) => has.has(id)))) continue;
    last = run;
    had = has;
  }
  return last;
}

/** Null when there is nothing to compare: no commit, or no review that did not fail. `runs`: newest first. */
export function sinceReview(runs: Run[], newest: CommitInfo | undefined): SinceReview | null {
  // A failed run looked at nothing that counts, and one that is being cancelled will not.
  const usable = runs.filter((run) => run.state !== 'failed' && !isCancelling(run));
  const review = lastReviewOf(usable);
  if (review === null || newest === undefined) return null;
  const ids = checkIds([review]);
  const onNewest = usable.filter((run) => run.commitSha === newest.sha);
  const seen = checkIds(onNewest);
  return {
    newest,
    review,
    checks: CHECK_CATALOG.filter((entry) => ids.has(entry.ref.id)),
    partialSince: review !== usable[0],
    onNewest,
    reviewed: [...ids].every((id) => seen.has(id)),
  };
}

/** As SinceReview, with what GitHub says about the commits in between. Null when that was not asked. */
export type SinceReviewWithDistance = SinceReview & { distance: CommitDistance | null };
