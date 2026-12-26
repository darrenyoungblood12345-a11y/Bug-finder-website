import { catalogTitle, findCatalogEntry } from '../checks/catalog.ts';
import type { CheckComparison } from '../core/ports.ts';
import type { CheckOutcome, CommitRelation, Run } from '../core/types.ts';
import { NON_VERDICT_OUTCOMES } from '../lab/contract.ts';
import { wasCancelled } from '../reviews/cancelled.ts';
import type { Unconfirmed } from './shown.ts';

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function cite(id: string): string {
  return `[${id}]`;
}

export function isNonVerdict(outcome: CheckOutcome): boolean {
  return NON_VERDICT_OUTCOMES.includes(outcome);
}

export function describeOutcome(outcome: CheckOutcome | Unconfirmed, reason: string | null): string {
  switch (outcome) {
    case 'pass':
      return 'passed';
    case 'fail':
      return 'failed';
    case 'flagged':
      return 'flagged suspicions';
    case 'nothing_flagged':
      return 'flagged nothing';
    case 'unconfirmed':
      return 'reported a pass that does not count, because that version of the check could report one without proving it';
    default:
      return `did not produce a verdict (${outcome}${reason ? `: ${reason}` : ''})`;
  }
}

export function relationPhrase(relation: CommitRelation): string {
  switch (relation) {
    case 'ahead':
      return "the latest run's commit is a descendant of the earlier one (it is newer)";
    case 'identical':
      return 'both runs are on the same commit';
    case 'behind':
      return "the latest run's commit is older than the earlier run's commit";
    case 'diverged':
      return 'the two commits are on diverging histories, so neither is newer';
    default:
      return 'how the two commits relate is not known';
  }
}

export function describeRunState(run: Run): string {
  switch (run.state) {
    case 'queued':
      return 'is still queued, so its results are not in yet';
    case 'running':
      return 'is still running, so its results are not in yet';
    case 'failed':
      if (wasCancelled(run)) return 'was cancelled before it finished and produced no results; a cancelled run is not a pass';
      return `failed${run.failure ? ` (${run.failure.code}: ${run.failure.message})` : ''} and produced no results; a failed run is not a pass`;
    default:
      return 'completed';
  }
}

export function isSourceReviewCheck(cc: CheckComparison): boolean {
  const entry = findCatalogEntry(cc.check);
  if (entry) return entry.kind === 'source_review';
  const outcomes = [cc.base?.outcome, cc.head?.outcome];
  if (outcomes.includes('flagged') || outcomes.includes('nothing_flagged')) return true;
  return cc.observations.some((o) => o.base?.status === 'suspected' || o.head?.status === 'suspected');
}

export function checkTitle(cc: CheckComparison): string {
  return cc.title || catalogTitle(cc.check.id);
}
