/**
 * How many of a review's checks said anything about its commit. A review finishes when the lab is
 * done with it, also when every check was skipped or could not run, so "Finished" next to no open
 * findings can mean that nothing was looked at. Every place that shows a review takes the count,
 * and the words for it, from here.
 */
import type { Store } from '../core/ports.ts';
import type { CheckOutcome, Run } from '../core/types.ts';
import { hasVerdict } from './ledger.ts';
import type { OwnObservation } from './ledger.ts';
import { resultReliability } from './reliability.ts';

type Outcome = { checkId: string; checkVersion: string; outcome: CheckOutcome; observations: readonly OwnObservation[] };

export interface VerdictCount {
  /** Checks the review was asked to run. */
  asked: number;
  /** Those that gave a verdict that can be relied on. */
  given: number;
  /** Those whose stored pass does not count, because that version of the check could pass without proving it. */
  unreliable: number;
}

/** A stored pass that is not evidence of anything. What such a check reported as violated still is. */
function isUnreliablePass(result: Outcome): boolean {
  return result.outcome === 'pass' && resultReliability(result).reliability !== 'normal';
}

export function givesVerdict(result: Outcome): boolean {
  return hasVerdict(result) && !isUnreliablePass(result);
}

/** Counts over the checks that were asked for: a result of any other check is never evidence. */
export function countVerdicts(run: Pick<Run, 'checksRequested'>, results: readonly Outcome[]): VerdictCount {
  const asked = run.checksRequested.map((ref) => results.find((r) => r.checkId === ref.id && r.checkVersion === ref.version));
  return {
    asked: asked.length,
    given: asked.filter((r) => r !== undefined && givesVerdict(r)).length,
    unreliable: asked.filter((r) => r !== undefined && isUnreliablePass(r)).length,
  };
}

/** "1 of 4 checks gave a verdict" */
export function verdictWords({ asked, given, unreliable }: VerdictCount): string {
  return `${given} of ${asked} ${asked === 1 ? 'check' : 'checks'} gave a ${unreliable > 0 ? 'reliable ' : ''}verdict`;
}

/** The counts of the finished ones among these runs, by run id. A run that is active or did not finish has none. */
export function verdictsOf(store: Pick<Store, 'listRunOutcomes'>, userId: string, runs: readonly Run[]): Map<string, VerdictCount> {
  const finished = runs.filter((run) => run.state === 'complete');
  const outcomes = store.listRunOutcomes(userId, finished.map((run) => run.id));
  return new Map(finished.map((run) => [run.id, countVerdicts(run, outcomes.get(run.id) ?? [])]));
}

/**
 * How a check that was asked for on a commit stands there, by all reviews of that commit together:
 *  - `verdict`: one of them gave a verdict that can be relied on. A later one that could not tell
 *    does not take that back.
 *  - `pending`: none has yet, and one that was asked for it is not finished.
 *  - `unreliable`: all there is, is a stored pass that does not count.
 *  - `none`: no review gave a verdict.
 */
export type CheckStanding = 'verdict' | 'pending' | 'unreliable' | 'none';

const STANDING_ORDER: readonly CheckStanding[] = ['verdict', 'pending', 'unreliable', 'none'];

/**
 * By check id, for every check that these runs were asked for. `runs`: those of one commit, without
 * failed ones. `outcomes`: of the finished ones among them.
 */
export function standingsOf(runs: readonly Run[], outcomes: ReadonlyMap<string, readonly Outcome[]>): Map<string, CheckStanding> {
  const seen = new Map<string, CheckStanding>();
  for (const run of runs) {
    for (const ref of run.checksRequested) {
      const result = outcomes.get(run.id)?.find((r) => r.checkId === ref.id && r.checkVersion === ref.version);
      let standing: CheckStanding = 'none';
      if (run.state !== 'complete') standing = 'pending';
      else if (result !== undefined && givesVerdict(result)) standing = 'verdict';
      else if (result !== undefined && isUnreliablePass(result)) standing = 'unreliable';
      const before = seen.get(ref.id);
      if (before === undefined || STANDING_ORDER.indexOf(standing) < STANDING_ORDER.indexOf(before)) seen.set(ref.id, standing);
    }
  }
  return seen;
}

export function countStandings(standings: ReadonlyMap<string, CheckStanding>): VerdictCount {
  const all = [...standings.values()];
  return { asked: all.length, given: all.filter((s) => s === 'verdict').length, unreliable: all.filter((s) => s === 'unreliable').length };
}

/** The count over every check that the finished reviews of one commit were asked for, and how many reviews those are. */
export interface CommitVerdicts extends VerdictCount {
  reviews: number;
}

/** What a project's newest reviews can say, to show beside its number of open findings. */
export interface ReviewStanding {
  latestRun: Run | null;
  /** Null while the latest run has not finished, and when it did not. */
  latestRunVerdicts: VerdictCount | null;
  /**
   * Of the commit of the newest run that finished, which an active or incomplete one can follow. All
   * finished runs of that commit count: one with a single check says nothing about the others. Null
   * when none has finished.
   */
  latestFinished: CommitVerdicts | null;
}

export function reviewStanding(store: Store, userId: string, projectId: string): ReviewStanding {
  const latestRun = store.listRuns(userId, projectId, { limit: 1 })[0] ?? null;
  const finished = latestRun?.state === 'complete' ? latestRun : store.getLatestFinishedRun(userId, projectId);
  if (!finished) return { latestRun, latestRunVerdicts: null, latestFinished: null };
  const ofCommit = store.listFinishedRunsOf(userId, projectId, finished.commitSha);
  const outcomes = store.listRunOutcomes(userId, ofCommit.map((run) => run.id));
  return {
    latestRun,
    latestRunVerdicts: latestRun?.id === finished.id ? countVerdicts(finished, outcomes.get(finished.id) ?? []) : null,
    latestFinished: { ...countStandings(standingsOf(ofCommit, outcomes)), reviews: ofCommit.length },
  };
}

/**
 * What to say with "no open findings", so that it is not read as "no bugs": null when every check
 * that was asked for on the commit of the newest finished review gave a verdict there.
 */
export function noFindingsCaveat(latestFinished: CommitVerdicts | null): string | null {
  if (latestFinished === null) return 'No review has finished yet, so this says nothing about whether there are bugs.';
  if (latestFinished.given === latestFinished.asked) return null;
  const several = latestFinished.reviews > 1;
  const words = `In the ${several ? `${latestFinished.reviews} finished reviews of the commit reviewed last` : 'latest finished review'}, ${verdictWords(latestFinished)}`;
  if (latestFinished.given > 0) return `${words}. The others say nothing about ${several ? 'that' : 'its'} commit.`;
  return `${words}, so ${several ? 'they say nothing about whether that' : 'it says nothing about whether its'} commit has bugs.`;
}

/** The same beside a bare number, where there is no room for a sentence. Only for what makes a 0 mean nothing. */
export function zeroFindingsNote(latestFinished: CommitVerdicts | null): string | null {
  if (latestFinished === null) return 'no finished review';
  return latestFinished.given === 0 ? `no verdict in the latest finished review${latestFinished.reviews > 1 ? 's' : ''}` : null;
}
