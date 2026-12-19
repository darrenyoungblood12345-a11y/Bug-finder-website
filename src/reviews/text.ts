import type { CheckOutcome, CommitRelation } from '../core/types.ts';

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** Drops a trailing period so a reason can sit inside a sentence. */
export function clause(text: string | null | undefined): string {
  const trimmed = (text ?? '').trim().replace(/[.\s]+$/, '');
  return trimmed.length > 300 ? `${trimmed.slice(0, 297)}...` : trimmed;
}

export function outcomeWords(outcome: CheckOutcome): string {
  switch (outcome) {
    case 'skipped':
      return 'was skipped';
    case 'unsupported':
      return 'could not run (unsupported)';
    case 'error':
      return 'ended in an error';
    case 'pass':
      return 'passed';
    case 'fail':
      return 'failed';
    case 'flagged':
      return 'flagged something';
    case 'nothing_flagged':
      return 'flagged nothing';
  }
}

/** Describes a commit, seen from a newer-or-not point of view, for "does not count" sentences. */
export function relationWords(relation: CommitRelation): string {
  switch (relation) {
    case 'identical':
      return 'it is the same commit';
    case 'behind':
      return 'it is an older commit';
    case 'diverged':
      return 'it is on unrelated history, not a descendant';
    case 'unknown':
      return 'it could not be confirmed to be a descendant';
    case 'ahead':
      return 'it is a newer commit';
  }
}
