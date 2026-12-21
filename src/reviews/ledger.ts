import { NON_VERDICT_OUTCOMES, checkRefKey } from '../lab/contract.ts';
import type { SourceCoverageV1 } from '../lab/contract.ts';
import type { ItemObservation, StoredCheckResult, Store } from '../core/ports.ts';
import type { CheckResultRecord, CheckResultWithObservations, CommitRelation, Finding, ObservationRecord, Run } from '../core/types.ts';

/**
 * The evidence behind a finding, read from the stored results rather than from the order in
 * which they arrived. Runs and observations are never rewritten; a finding's status is
 * projected from them and from commit relations confirmed by GitHub, so importing the same
 * runs in any order gives the same status.
 *
 * The rule: a finding is resolved if and only if ONE stored result speaks for the item (a
 * pass or a satisfied observation for an assertion; for a source review, satisfied, or not
 * flagged with coverage showing the flagged file was reviewed) on a commit that is a proven
 * descendant of every commit on which the problem was observed. A result on one of those
 * commits, or on a commit whose relation to any of them is not confirmed, resolves nothing.
 * When several results qualify, the earliest run (by creation time, then id) resolves it.
 *
 * Evidence is read with targeted queries for one check and one item of a project, with no
 * window: however many other runs the project has, a finding's own evidence stays in reach.
 */

/** One stored result of a requested check, with its observation of one item (if any). */
export interface Sample {
  run: StoredCheckResult['run'];
  result: CheckResultRecord;
  observation: ItemObservation | null;
}

type Relation = (baseSha: string, headSha: string) => CommitRelation;

export function isProblemObservation<T extends { status: string }>(o: T | null | undefined): o is T {
  return !!o && (o.status === 'violated' || o.status === 'suspected');
}

export function hasVerdict(result: Pick<CheckResultRecord, 'outcome'>): boolean {
  return !NON_VERDICT_OUTCOMES.includes(result.outcome);
}

/** The file an observation points at, for source locations; null for scenario steps. */
export function observationPath(o: Pick<ObservationRecord, 'location'>): string | null {
  return o.location.type === 'source' ? o.location.path.replace(/^\.\//, '') : null;
}

/**
 * True when a source review's coverage shows that `path` was reviewed, so that not flagging
 * something in it means something. Missing coverage, or coverage the lab could not tie to
 * files (indeterminate), never proves that a file was read.
 */
export function coverageReviewed(coverage: SourceCoverageV1 | null | undefined, path: string | null): boolean {
  if (!coverage) return false;
  if (coverage.complete) return true;
  if (coverage.indeterminate || path === null) return false;
  return !coverage.unreviewed_paths.some((p) => p.replace(/^\.\//, '') === path);
}

/**
 * Whether a result counts as "not observed" for an item, given its own observation of that
 * item (if any), as evidence against a problem observed at `path`. A result that reports the
 * problem itself never does.
 */
export function speaksForItem(result: CheckResultRecord, own: Pick<ObservationRecord, 'status'> | null, path: string | null): boolean {
  if (!hasVerdict(result)) return false;
  if (own?.status === 'violated' || own?.status === 'suspected') return false;
  if (own?.status === 'satisfied') return true;
  if (result.kind === 'assertion') return result.outcome === 'pass';
  return coverageReviewed(result.coverage, path);
}

/** As speaksForItem, for a whole stored result (comparison). */
export function speaksFor(result: CheckResultWithObservations, key: string, path: string | null): boolean {
  return speaksForItem(result, result.observations.find((o) => o.key === key) ?? null, path);
}

/** Relations between commits of one project, from the store, asked once each. */
export function relationLookup(store: Store, projectId: string): Relation {
  const cache = new Map<string, Map<string, CommitRelation>>();
  return (baseSha, headSha) => {
    let byHead = cache.get(baseSha);
    if (!byHead) cache.set(baseSha, (byHead = new Map()));
    let relation = byHead.get(headSha);
    if (relation === undefined) {
      relation = store.getCommitRelation(projectId, baseSha, headSha);
      byHead.set(headSha, relation);
    }
    return relation;
  };
}

function byCreation(a: Sample, b: Sample): number {
  return a.run.createdAt.localeCompare(b.run.createdAt) || a.run.id.localeCompare(b.run.id) || a.result.position - b.result.position;
}

/**
 * Reads the stored evidence of one project. Only finished runs count, plus `current` (the run
 * being reconciled, whose results are stored but whose state is not yet complete). A result
 * for a check its run did not request is never evidence. Everything is read once per reader.
 */
export function evidenceReader(store: Store, projectId: string, current: Pick<Run, 'id'> | null = null) {
  const results = new Map<string, StoredCheckResult[]>();
  const items = new Map<string, Sample[]>();
  const observations = new Map<string, Map<string, Map<string, ItemObservation>>>();

  function resultsOf(checkId: string): StoredCheckResult[] {
    let list = results.get(checkId);
    if (!list) {
      list = store.listCheckResultsForProject(projectId, checkId).filter(({ run, result }) => {
        if (run.state !== 'complete' && run.id !== current?.id) return false;
        const ref = checkRefKey({ id: result.checkId, version: result.checkVersion });
        return run.checksRequested.some((c) => checkRefKey(c) === ref);
      });
      results.set(checkId, list);
    }
    return list;
  }

  /** The check's observations by item key, then by result (the first one of a result counts). */
  function observationsOf(checkId: string): Map<string, Map<string, ItemObservation>> {
    let byKey = observations.get(checkId);
    if (!byKey) {
      byKey = new Map();
      for (const o of store.listItemObservations(projectId, checkId)) {
        let byResult = byKey.get(o.key);
        if (!byResult) byKey.set(o.key, (byResult = new Map()));
        if (!byResult.has(o.checkResultId)) byResult.set(o.checkResultId, o);
      }
      observations.set(checkId, byKey);
    }
    return byKey;
  }

  return {
    /** Every usable stored result of this check, oldest run first. */
    results: resultsOf,
    /** Every usable stored result of this check, with its observation of `key`, oldest run first. */
    samples(checkId: string, key: string): Sample[] {
      const id = `${checkId}\u0000${key}`;
      let list = items.get(id);
      if (!list) {
        const byResult = observationsOf(checkId).get(key) ?? new Map<string, ItemObservation>();
        list = resultsOf(checkId)
          .map(({ run, result }) => ({ run, result, observation: byResult.get(result.id) ?? null }))
          .sort(byCreation);
        items.set(id, list);
      }
      return list;
    },
  };
}

export type EvidenceReader = ReturnType<typeof evidenceReader>;

export interface Projection {
  /**
   * Where the problem was observed, oldest first. Only results with a verdict count: a
   * skipped or errored result never opens or reports a finding (it is "not evaluated"), so
   * its partial observations do not hold one open either, and every problem counted here is
   * one the finding's own events record.
   */
  problems: Sample[];
  /** Results that speak for the item for every problem (pass, satisfied, or reviewed and not flagged), oldest first. */
  candidates: Sample[];
  resolved: boolean;
  /** The resolving result: the earliest candidate that is a proven descendant of every problem commit. */
  resolver: Sample | null;
}

/** Projects the status of one item from its samples (see the rule at the top of this file). */
export function project(samples: Sample[], relation: Relation): Projection {
  const problems = samples.filter((s) => hasVerdict(s.result) && isProblemObservation(s.observation));
  if (problems.length === 0) return { problems, candidates: [], resolved: false, resolver: null };
  const paths = [...new Set(problems.map((p) => p.observation!.path))];
  const candidates = samples.filter((s) => paths.every((path) => speaksForItem(s.result, s.observation, path)));
  // Newest problem commit first: an older candidate fails on it at once.
  const shas = problemCommits({ problems }).reverse();
  const verdicts = new Map<string, boolean>();
  const aheadOfAll = (sha: string): boolean => {
    let ok = verdicts.get(sha);
    if (ok === undefined) {
      ok = shas.every((p) => relation(p, sha) === 'ahead');
      verdicts.set(sha, ok);
    }
    return ok;
  };
  const resolver = candidates.find((c) => aheadOfAll(c.run.commitSha)) ?? null;
  return { problems, candidates, resolved: resolver !== null, resolver };
}

/** Distinct commits where the problem was observed, oldest first. */
export function problemCommits(p: Pick<Projection, 'problems'>): string[] {
  return [...new Set(p.problems.map((s) => s.run.commitSha))];
}

/** Distinct problem commits that `headSha` is not a proven descendant of, oldest first. */
export function commitsNotBehind(p: Projection, headSha: string, relation: Relation): string[] {
  return problemCommits(p).filter((sha) => relation(sha, headSha) !== 'ahead');
}

/**
 * Why `head` does not resolve the item: the first problem commit it is not a proven
 * descendant of (and how it relates), or, when it descends from all of them, a problem whose
 * file its result does not show was reviewed (`uncoveredPath`).
 */
export function blockerFor(p: Projection, head: Sample, relation: Relation): { sha: string; relation: CommitRelation; uncoveredPath: string | null } | null {
  const identical = p.problems.find((c) => c.run.commitSha === head.run.commitSha);
  if (identical) return { sha: identical.run.commitSha, relation: 'identical', uncoveredPath: null };
  for (const c of p.problems) {
    const r = relation(c.run.commitSha, head.run.commitSha);
    if (r !== 'ahead') return { sha: c.run.commitSha, relation: r, uncoveredPath: null };
  }
  for (const c of p.problems) {
    const path = c.observation!.path;
    if (!speaksForItem(head.result, head.observation, path)) return { sha: c.run.commitSha, relation: 'ahead', uncoveredPath: path ?? '(not tied to a file)' };
  }
  return null;
}

/** Projects one stored finding, for comparison and the assistant. */
export function projectFinding(store: Store, reader: EvidenceReader, finding: Finding): Projection {
  return project(reader.samples(finding.checkId, finding.key), relationLookup(store, finding.projectId));
}
