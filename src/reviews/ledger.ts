import { NON_VERDICT_OUTCOMES, checkRefKey } from '../lab/contract.ts';
import type { SourceCoverageV1 } from '../lab/contract.ts';
import { CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../checks/catalog.ts';
import type { ItemObservation, StoredCheckResult, Store } from '../core/ports.ts';
import type { CheckResultRecord, CheckResultWithObservations, CommitRelation, Finding, ObservationRecord, ObservationWithEvidence, Run } from '../core/types.ts';

/**
 * The evidence behind a finding, read from the stored results rather than from the order in
 * which they arrived. Runs and observations are never rewritten; a finding's status is
 * projected from them and from commit relations confirmed by GitHub, so importing the same
 * runs in any order gives the same status.
 *
 * The rule: a finding is resolved if and only if ONE stored result speaks for the item (its
 * own satisfied observation for an assertion: a pass that did not report the item says nothing
 * about it; for a source review, satisfied, or not
 * flagged with coverage showing the flagged file was reviewed) on a commit that is a proven
 * descendant of every commit on which the problem was observed (proven by a relation GitHub
 * confirmed, or by a chain of them: see relationLookup). A result on one of those commits, or
 * on a commit whose relation to any of them is not confirmed, resolves nothing.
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

/** An item's own observation, as the ledger's samples carry it or as a whole stored result does. */
type OwnObservation = Pick<ItemObservation, 'status' | 'sessionConfirmed'> | Pick<ObservationWithEvidence, 'status' | 'evidence'>;

/**
 * Whether the evidence shows that the session-cookie check confirmed the sign-in: a page opened
 * only with the cookies it set, and not after a wrong password. The check gives no verdict
 * without that now, but its first releases, under the same version, passed any response that set
 * a cookie, also a refused sign-in's. The database query of listItemObservations looks for the same.
 */
export function sessionConfirmed(own: OwnObservation): boolean {
  if (!('evidence' in own)) return own.sessionConfirmed;
  return own.evidence.some(({ data }) => {
    const check = data.session_check;
    return typeof check === 'object' && check !== null && !Array.isArray(check) && (check.after_wrong_password ?? null) !== null;
  });
}

/** Whether a satisfied observation comes from a session-cookie check that may never have seen a session. */
export function isUnconfirmedSession(result: Pick<CheckResultRecord, 'checkId' | 'checkVersion'>, own: OwnObservation | null): boolean {
  return own?.status === 'satisfied' && result.checkId === CHECK_SESSION_COOKIE_HTTPONLY.id && result.checkVersion === '1' && !sessionConfirmed(own);
}

/**
 * Whether a result counts as "not observed" for an item, given its own observation of that
 * item (if any), as evidence against a problem observed at `path`. A result that reports the
 * problem itself never does.
 */
export function speaksForItem(result: CheckResultRecord, own: OwnObservation | null, path: string | null): boolean {
  if (!hasVerdict(result)) return false;
  if (own?.status === 'violated' || own?.status === 'suspected') return false;
  // Versions 1 and 2 could report satisfied fields after an unprocessed sign-in redirect.
  // Unconfirmed session-cookie results also cannot establish negative evidence.
  // Retain violations; persisted statuses are not automatically repaired here.
  if (own?.status === 'satisfied') {
    return !(result.checkId === CHECK_INPUT_NOT_LOGGED.id && (result.checkVersion === '1' || result.checkVersion === '2')) && !isUnconfirmedSession(result, own);
  }
  if (result.kind === 'assertion') return false; // it did not report on this item, whatever its outcome
  return coverageReviewed(result.coverage, path);
}

/** As speaksForItem, for a whole stored result (comparison). */
export function speaksFor(result: CheckResultWithObservations, key: string, path: string | null): boolean {
  return speaksForItem(result, result.observations.find((o) => o.key === key) ?? null, path);
}

/**
 * How `headSha` relates to `baseSha`. `frontier`, when present, answers for a set of commits
 * which of them are not a proven ancestor of another one of the set.
 */
export type Relation = ((baseSha: string, headSha: string) => CommitRelation) & { frontier?(shas: string[]): string[] };

/**
 * Relations between commits of one project, read from the store in one query the first time
 * one is asked, and kept for the lookup's lifetime (one reconciliation or comparison).
 *
 * "Descends from" is transitive, so a chain of confirmed relations proves it as well as a
 * pair GitHub compared directly: if q descends from p and c from q, c descends from p. Only
 * confirmed ancestry is chained: a pair stored as diverged answers diverged; otherwise a
 * stored relation or a chain of them proving that one commit descends from the other answers
 * ahead or behind, and anything else is unknown. Diverged is never inferred.
 *
 * Cost: one read of the project's relations (R rows), then, for the commits whose ancestry is
 * asked, each commit's proven ancestors as a bit set over the C commits the relations
 * mention, built once from its parents' sets: at most R set unions of C/32 words and C*C/8
 * bytes, all in this lookup. Each answer after that is two map reads, a set read and a bit
 * test. At 3,000 commits the sets take about 1 MB; they grow with the square of the number of
 * commits, so a project with tens of thousands of reviewed commits would want a cheaper index.
 */
export function relationLookup(store: Store, projectId: string): Relation {
  let graph: ReturnType<typeof relationGraph> | null = null;
  const load = () => (graph ??= relationGraph(store.listCommitRelations(projectId)));
  const relation: Relation = (baseSha, headSha) => (baseSha === headSha ? 'identical' : load().relation(baseSha, headSha));
  relation.frontier = (shas) => load().frontier(shas);
  return relation;
}

/** The ancestry proven by a project's stored relations (see relationLookup). */
export function relationGraph(rows: ReadonlyArray<readonly [string, string, CommitRelation]>) {
  const index = new Map<string, number>();
  const id = (sha: string): number => {
    let n = index.get(sha);
    if (n === undefined) index.set(sha, (n = index.size));
    return n;
  };
  /** Pairs stored as diverged, as `base * 2^26 + head` indexes, in both directions. */
  const diverged = new Set<number>();
  const pair = (a: number, b: number): number => a * 0x4000000 + b;
  const parentLists: number[][] = [];
  const link = (ancestor: number, descendant: number): void => {
    (parentLists[descendant] ??= []).push(ancestor);
  };
  for (const [base, head, relation] of rows) {
    if (base === head) continue;
    const b = id(base);
    const h = id(head);
    if (relation === 'ahead') link(b, h);
    else if (relation === 'behind') link(h, b);
    else if (relation === 'diverged') diverged.add(pair(b, h)).add(pair(h, b));
  }
  const words = Math.ceil(index.size / 32);
  const ancestorSets: Array<Uint32Array | undefined> = [];

  /** The proven ancestors of commit `n`, built from its parents' sets without recursion. */
  function ancestorsOf(n: number): Uint32Array {
    const done = ancestorSets[n];
    if (done) return done;
    const stack: number[] = [n];
    const entered = new Uint8Array(index.size);
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (ancestorSets[top]) {
        stack.pop();
        continue;
      }
      const parents = parentLists[top] ?? [];
      if (!entered[top]) {
        entered[top] = 1;
        // A cycle (impossible for real commits) is cut where it closes: its sets only shrink.
        for (const p of parents) if (!ancestorSets[p] && !entered[p]) stack.push(p);
        continue;
      }
      stack.pop();
      const set = new Uint32Array(words);
      for (const p of parents) {
        set[p >>> 5]! |= 1 << (p & 31);
        const from = ancestorSets[p];
        if (from) for (let w = 0; w < words; w++) set[w]! |= from[w]!;
      }
      ancestorSets[top] = set;
    }
    return ancestorSets[n]!;
  }

  const has = (set: Uint32Array, n: number): boolean => (set[n >>> 5]! & (1 << (n & 31))) !== 0;

  return {
    relation(baseSha: string, headSha: string): CommitRelation {
      if (baseSha === headSha) return 'identical';
      const b = index.get(baseSha);
      const h = index.get(headSha);
      if (b === undefined || h === undefined) return 'unknown';
      // A pair GitHub answered as diverged stays diverged, whatever else is stored.
      if (diverged.has(pair(b, h))) return 'diverged';
      if (has(ancestorsOf(h), b)) return 'ahead';
      if (has(ancestorsOf(b), h)) return 'behind';
      return 'unknown';
    },
    /** The commits of `shas` that are not a proven ancestor of another one of them, in the given order. */
    frontier(shas: string[]): string[] {
      const distinct = [...new Set(shas)];
      const covered = new Uint32Array(words);
      for (const sha of distinct) {
        const n = index.get(sha);
        if (n === undefined) continue;
        const set = ancestorsOf(n);
        for (let w = 0; w < words; w++) covered[w]! |= set[w]!;
      }
      const frontier = distinct.filter((sha) => {
        const n = index.get(sha);
        return n === undefined || !has(covered, n);
      });
      // Only a cycle in the stored relations could cover every commit; then keep them all.
      return frontier.length > 0 ? frontier : distinct;
    },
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
  /** Results that speak for the item for every problem, oldest first. */
  candidates: Sample[];
  resolved: boolean;
  /** The resolving result: the earliest candidate that is a proven descendant of every problem commit. */
  resolver: Sample | null;
  /** Problem commits retained by finding history even when their observations are missing. */
  anchorShas?: string[];
  anchorsKnown?: boolean;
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
export function problemCommits(p: Pick<Projection, 'problems' | 'anchorShas'>): string[] {
  return [...new Set([...p.problems.map((s) => s.run.commitSha), ...(p.anchorShas ?? [])])];
}

/**
 * The problem commits a resolving commit must be proven to descend from for it to descend
 * from all of them: those that are not a proven ancestor of another problem commit, oldest
 * first. On one line of history that is the newest one, however many there are.
 */
export function problemFrontier(p: Pick<Projection, 'problems' | 'anchorShas'>, relation: Relation): string[] {
  const shas = problemCommits(p);
  if (relation.frontier) return relation.frontier(shas);
  return shas.filter((sha) => !shas.some((other) => other !== sha && relation(sha, other) === 'ahead'));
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
  for (const sha of problemCommits(p)) {
    const r = relation(sha, head.run.commitSha);
    if (r !== 'ahead') return { sha, relation: r, uncoveredPath: null };
  }
  for (const c of p.problems) {
    const path = c.observation!.path;
    if (!speaksForItem(head.result, head.observation, path)) return { sha: c.run.commitSha, relation: 'ahead', uncoveredPath: path ?? '(not tied to a file)' };
  }
  return null;
}

/** Projects one stored finding, for comparison and the assistant. */
export function projectFinding(store: Store, reader: EvidenceReader, finding: Finding, relation: Relation = relationLookup(store, finding.projectId)): Projection {
  const samples = reader.samples(finding.checkId, finding.key);
  const first = store.getRunUnscoped(finding.firstRunId);
  const last = store.getRunUnscoped(finding.lastSeenRunId);
  const ownerRun = [first, last].find(run => run?.projectId === finding.projectId);
  const history = ownerRun ? store.getFinding(ownerRun.userId, finding.id) : null;
  const ids = new Set([finding.firstRunId, finding.lastSeenRunId, ...(history?.events ?? [])
    .filter(e => e.type === 'opened' || e.type === 'observed_again' || e.type === 'reopened').map(e => e.runId)]);
  const runs = [...ids].map(id => store.getRunUnscoped(id));
  const anchorsKnown = !!history && runs.every(run => !!run && run.projectId === finding.projectId);
  const anchorShas = [...new Set([finding.lastSeenCommitSha, ...runs.flatMap(run => run && run.projectId === finding.projectId ? [run.commitSha] : [])])];
  return projectAnchored(samples, relation, [...ids], anchorShas, anchorsKnown);
}

/** Project evidence against explicit problem-run anchors, including missing observations. */
export function projectAnchored(samples: Sample[], relation: Relation, anchorRunIds: string[], anchorShas: string[], anchorsKnown: boolean): Projection {
  const p = project(samples, relation);
  const observedRuns = new Set(p.problems.map(s => s.run.id));
  const missingObservation = anchorRunIds.some(id => !observedRuns.has(id));
  const paths = [...new Set(p.problems.map(s => s.observation!.path))];
  if (missingObservation || paths.length === 0) paths.push(null);
  const candidates = samples.filter(s => paths.every(path => speaksForItem(s.result, s.observation, path)));
  const resolver = anchorsKnown ? candidates.find(s => [...new Set([...anchorShas, ...p.problems.map(problem => problem.run.commitSha)])]
    .every(sha => relation(sha, s.run.commitSha) === 'ahead')) ?? null : null;
  return { ...p, anchorShas, anchorsKnown, candidates, resolver, resolved: resolver !== null };
}
