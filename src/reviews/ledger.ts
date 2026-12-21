import { NON_VERDICT_OUTCOMES, checkRefKey } from '../lab/contract.ts';
import type { SourceCoverageV1 } from '../lab/contract.ts';
import type { Store } from '../core/ports.ts';
import type { CheckResultWithObservations, CommitRelation, Finding, ObservationWithEvidence, Run } from '../core/types.ts';

/**
 * The evidence behind a finding, read from the stored runs rather than from the order in
 * which their results arrived. Runs and observations are never rewritten; a finding's status
 * is projected from them and from commit relations confirmed by GitHub, so importing the
 * same runs in any order gives the same status.
 *
 * The rule: every commit where the problem was observed must have a descendant commit on
 * which the same check gave a verdict that speaks for this item (a pass, a satisfied
 * observation, or a source review that read the file and did not flag it). A failure on the
 * same commit as a pass, or on a commit no pass descends from, keeps the finding open.
 */

/** Runs scanned for evidence, newest first. Matches the limit the review service uses. */
export const RUNS_SCANNED_FOR_EVIDENCE = 200;

/** One stored result of a requested check, with the run it belongs to. */
export interface Sample {
  run: Run;
  result: CheckResultWithObservations;
}

/** An observation of the problem: violated or suspected. */
export interface Problem {
  sample: Sample;
  observation: ObservationWithEvidence;
}

export function isProblemObservation(o: ObservationWithEvidence | null | undefined): o is ObservationWithEvidence {
  return !!o && (o.status === 'violated' || o.status === 'suspected');
}

export function hasVerdict(result: CheckResultWithObservations): boolean {
  return !NON_VERDICT_OUTCOMES.includes(result.outcome);
}

/** The file an observation points at, for source locations; null for scenario steps. */
export function observationPath(o: ObservationWithEvidence): string | null {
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
 * Whether `result` counts as "not observed" for this item, as evidence against an earlier
 * problem observed at `path`. A result that reports the problem itself never does.
 */
export function speaksFor(result: CheckResultWithObservations, key: string, path: string | null): boolean {
  if (!hasVerdict(result)) return false;
  const own = result.observations.find((o) => o.key === key);
  if (own?.status === 'violated' || own?.status === 'suspected') return false;
  if (own?.status === 'satisfied') return true;
  if (result.kind === 'assertion') return result.outcome === 'pass';
  return coverageReviewed(result.coverage, path);
}

/** Relations between commits of one project, from the store, asked once each. */
export function relationLookup(store: Store, projectId: string): (baseSha: string, headSha: string) => CommitRelation {
  const cache = new Map<string, CommitRelation>();
  return (baseSha, headSha) => {
    const key = `${baseSha}>${headSha}`;
    let relation = cache.get(key);
    if (relation === undefined) {
      relation = store.getCommitRelation(projectId, baseSha, headSha);
      cache.set(key, relation);
    }
    return relation;
  };
}

/**
 * Loads the stored results of a project's runs for one check at a time. Only finished runs
 * count, plus `current` (the run being reconciled, whose results are stored but whose state
 * is not yet complete). A result for a check its run did not request is never evidence.
 */
export function evidenceReader(store: Store, owner: { userId: string; projectId: string }, current: Run | null = null) {
  let runs: Run[] | null = null;
  const reports = new Map<string, CheckResultWithObservations[]>();

  function usableRuns(): Run[] {
    if (runs) return runs;
    const listed = store.listRuns(owner.userId, owner.projectId, { limit: RUNS_SCANNED_FOR_EVIDENCE });
    runs = listed.filter((r) => r.state === 'complete' || r.id === current?.id);
    if (current && !runs.some((r) => r.id === current.id)) runs.unshift(current);
    return runs;
  }

  function resultsOf(run: Run): CheckResultWithObservations[] {
    let checks = reports.get(run.id);
    if (!checks) {
      const requested = new Set(run.checksRequested.map(checkRefKey));
      checks = (store.getRunReportUnscoped(run.id)?.checks ?? []).filter((c) => requested.has(checkRefKey({ id: c.checkId, version: c.checkVersion })));
      reports.set(run.id, checks);
    }
    return checks;
  }

  return {
    /** Every stored result of this check, newest run first. */
    samples(checkId: string): Sample[] {
      const out: Sample[] = [];
      for (const run of usableRuns()) {
        for (const result of resultsOf(run)) if (result.checkId === checkId) out.push({ run, result });
      }
      return out;
    },
  };
}

export type EvidenceReader = ReturnType<typeof evidenceReader>;

export interface Projection {
  problems: Problem[];
  /** For each problem (same order): the samples that settle it. */
  settledBy: Sample[][];
  resolved: boolean;
  /** The run that resolves the finding, when resolved. */
  resolver: Sample | null;
}

/** Projects the status of the item (check, key) from the samples. */
export function project(
  samples: Sample[],
  key: string,
  relation: (baseSha: string, headSha: string) => CommitRelation,
  preferredResolverRunId: string | null = null,
): Projection {
  const problems: Problem[] = [];
  for (const sample of samples) {
    const observation = sample.result.observations.find((o) => o.key === key);
    if (isProblemObservation(observation)) problems.push({ sample, observation });
  }
  const settledBy = problems.map((p) => {
    const path = observationPath(p.observation);
    return samples.filter((q) => speaksFor(q.result, key, path) && relation(p.sample.run.commitSha, q.run.commitSha) === 'ahead');
  });
  const resolved = problems.length > 0 && settledBy.every((list) => list.length > 0);
  if (!resolved) return { problems, settledBy, resolved, resolver: null };

  // The resolving run: the one that settles the most observations; keep the stored one on a tie.
  const counts = new Map<string, { sample: Sample; count: number }>();
  for (const list of settledBy) {
    for (const q of list) {
      const entry = counts.get(q.run.id) ?? { sample: q, count: 0 };
      entry.count += 1;
      counts.set(q.run.id, entry);
    }
  }
  const ranked = [...counts.values()].sort((a, b) => {
    if (a.count !== b.count) return b.count - a.count;
    if (relation(a.sample.run.commitSha, b.sample.run.commitSha) === 'ahead') return 1;
    if (relation(b.sample.run.commitSha, a.sample.run.commitSha) === 'ahead') return -1;
    return a.sample.run.createdAt.localeCompare(b.sample.run.createdAt) || a.sample.run.id.localeCompare(b.sample.run.id);
  });
  const best = ranked[0]!.count;
  const kept = preferredResolverRunId ? ranked.find((e) => e.sample.run.id === preferredResolverRunId && e.count === best) : undefined;
  return { problems, settledBy, resolved, resolver: (kept ?? ranked[0]!).sample };
}

/** Distinct commits where the problem was observed and is not yet settled, oldest first. */
export function unsettledCommits(p: Projection): string[] {
  const shas: string[] = [];
  for (let i = p.problems.length - 1; i >= 0; i--) {
    if ((p.settledBy[i] ?? []).length > 0) continue;
    const sha = p.problems[i]!.sample.run.commitSha;
    if (!shas.includes(sha)) shas.push(sha);
  }
  return shas;
}

/** Distinct commits where the problem was observed, oldest first. */
export function problemCommits(p: Projection): string[] {
  const shas: string[] = [];
  for (let i = p.problems.length - 1; i >= 0; i--) {
    const sha = p.problems[i]!.sample.run.commitSha;
    if (!shas.includes(sha)) shas.push(sha);
  }
  return shas;
}

/**
 * Why `head` does not settle the item: the commit and how head relates to it. `uncovered`
 * means head is newer but its result does not show that the file was reviewed.
 */
export function blockerFor(
  p: Projection,
  head: Sample,
  key: string,
  relation: (baseSha: string, headSha: string) => CommitRelation,
): { sha: string; relation: CommitRelation; uncoveredPath: string | null } | null {
  const open = p.problems.filter((_, i) => (p.settledBy[i] ?? []).length === 0).reverse();
  const candidates = open.length > 0 ? open : [];
  const identical = candidates.find((c) => c.sample.run.commitSha === head.run.commitSha);
  if (identical) return { sha: identical.sample.run.commitSha, relation: 'identical', uncoveredPath: null };
  for (const c of candidates) {
    const r = relation(c.sample.run.commitSha, head.run.commitSha);
    if (r !== 'ahead') return { sha: c.sample.run.commitSha, relation: r, uncoveredPath: null };
  }
  for (const c of candidates) {
    const path = observationPath(c.observation);
    if (!speaksFor(head.result, key, path)) return { sha: c.sample.run.commitSha, relation: 'ahead', uncoveredPath: path ?? '(not tied to a file)' };
  }
  return null;
}

/** Projects one stored finding, for comparison and the assistant. */
export function projectFinding(store: Store, reader: EvidenceReader, finding: Finding): Projection {
  return project(reader.samples(finding.checkId), finding.key, relationLookup(store, finding.projectId), finding.resolvedRunId);
}
