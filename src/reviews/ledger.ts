import { NON_VERDICT_OUTCOMES, checkRefKey } from '../lab/contract.ts';
import type { EarlierAnswerV1, FlaggedLineV1, JsonValue, SourceCoverageV1 } from '../lab/contract.ts';
import { CHECK_COMMITTED_SECRETS, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, CHECK_SESSION_COOKIE_HTTPONLY } from '../checks/catalog.ts';
import { entriesOf, whyInputUnproven } from '../checks/input-evidence.ts';
import { sameGroup, sameSetting } from '../checks/secret-keys.ts';
import type { ItemObservation, StoredCheckResult, Store } from '../core/ports.ts';
import type { CheckResultRecord, CheckResultWithObservations, CommitRelation, EvidenceRecord, Finding, FindingDismissal, ObservationRecord, ObservationWithEvidence, Run } from '../core/types.ts';
import { SEEN_EVENTS } from './history.ts';

/**
 * The evidence behind a finding, read from the stored results rather than from the order in
 * which they arrived. Runs and observations are never rewritten; a finding's status is
 * projected from them and from commit relations confirmed by GitHub, so importing the same
 * runs in any order gives the same status.
 *
 * The rule: a finding is resolved if and only if ONE stored result speaks for the item (its
 * own satisfied observation for an assertion: a pass that did not report the item says nothing
 * about it; for a source review, satisfied, or not
 * flagged with coverage showing the flagged file was reviewed, and for the review of a model also
 * that the flagged line is gone or what takes care of it: see settledByModelReview; and it must be
 * clear that it was this very item it did not flag: see doubtAbout) on a commit that is a proven
 * descendant of every commit on which the problem was observed, by the observations on record and
 * by the finding's own history (proven by a relation GitHub
 * confirmed, or by a chain of them: see relationLookup). A result on one of those commits, or
 * on a commit whose relation to any of them is not confirmed, resolves nothing.
 * When several results qualify, the earliest run (by creation time, then id) resolves it.
 *
 * The rule holds for every stored finding, not only for those a new run touches: one that an
 * earlier version closed on less requires verification again (see settleProject in reconcile.ts).
 *
 * Evidence is read with targeted queries for one check and one item of a project, with no
 * window: however many other runs the project has, a finding's own evidence stays in reach.
 */

/**
 * The version of this rule. Raise it whenever a change here can give a stored finding another
 * status, resolving run or resolving event: every project is then settled again when the site starts.
 */
export const FINDING_RULE = 5;

/** One stored result of a requested check, with its observation of one item (if any). */
export interface Sample {
  /** The item it is about. */
  key: string;
  run: StoredCheckResult['run'];
  result: CheckResultRecord;
  observation: ItemObservation | null;
  /** The lines of the item that a model source review was asked about, by the request of its run. */
  asked?(): readonly FlaggedLineV1[];
  /** Everything that the result reports as a problem. */
  reported?(): readonly ItemObservation[];
  /** The lines of other findings that may be the one of this item, as far as reviews had told up to this result. */
  lookalikes?(): readonly Lookalike[];
  /** The committed secrets that the result reports under findings with a mark, and that may be the one of this item. */
  setAside?(): readonly ItemObservation[];
}

/** A line that was flagged for another finding and may be the one of the finding in question: see `lookalikes` in evidenceReader. */
export interface Lookalike {
  /** The key of the finding that it was flagged for. */
  of: string;
  line: FlaggedLineV1;
}

export function isProblemObservation<T extends { status: string }>(o: T | null | undefined): o is T {
  return !!o && (o.status === 'violated' || o.status === 'suspected');
}

export function hasVerdict(result: Pick<CheckResultRecord, 'outcome'>): boolean {
  return !NON_VERDICT_OUTCOMES.includes(result.outcome);
}

/** The longest path an observation can hold. The source checks shorten a longer one, to end in "...". */
const MAX_OBSERVED_PATH = 400;

/** The file an observation points at, for source locations; null for scenario steps. */
export function observationPath(o: Pick<ObservationRecord, 'location'>): string | null {
  return o.location.type === 'source' ? wholePath(o.location.path) : null;
}

/**
 * The path as coverage lists it, or null when it was shortened: that one is in no list of unread
 * files, whether or not the file was read.
 */
function wholePath(path: string): string | null {
  return path.length >= MAX_OBSERVED_PATH && path.endsWith('...') ? null : path.replace(/^\.\//, '');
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

/** What a model source review said of a finding that it was asked about and did not report; null when it said nothing of it. */
export function earlierAnswer(result: Pick<CheckResultRecord, 'coverage'>, key: string): EarlierAnswerV1 | null {
  return result.coverage?.earlier?.find((answer) => answer.key === key) ?? null;
}

/**
 * Whether a model source review that did not report a finding settles it. A model leaves out on one
 * run what it named on another, about the very same code, so that it did not mention the problem is
 * no answer. It is one when the flagged line is gone, or when the model was asked about it and
 * pointed to the code that takes care of the problem. Results from before the lab was asked never are.
 */
function settledByModelReview(result: Pick<CheckResultRecord, 'coverage'>, key: string): boolean {
  const state = earlierAnswer(result, key)?.state;
  return state === 'line_gone' || state === 'resolved';
}

/** An item's own observation, as the ledger's samples carry it or as a whole stored result does. */
export type OwnObservation = Pick<ItemObservation, 'key' | 'status' | 'sessionCheck' | 'testEntries'> | Pick<ObservationWithEvidence, 'key' | 'status' | 'evidence'>;

/** What the evidence of an observation says about how the sign-in was confirmed. The query of listItemObservations takes the same one. */
export function sessionCheckOf(evidence: ReadonlyArray<Pick<EvidenceRecord, 'data'>>): JsonValue {
  return evidence.map(({ data }) => data.session_check).find((check) => typeof check === 'object' && check !== null && !Array.isArray(check)) ?? null;
}

/**
 * Whether the evidence shows that the session-cookie check confirmed the sign-in: a page accepted
 * the cookies it set, and turned the request away without them and with those of a sign-in with a
 * wrong password. The check gives no verdict without that now, but its first releases, under the
 * same version, passed any response that set a cookie, also a refused sign-in's. So the recorded
 * answers count, not that something was recorded. A second sign-in with the right password was
 * added later: where it was tried, the page must have accepted it.
 */
export function sessionConfirmed(own: OwnObservation): boolean {
  const check = 'evidence' in own ? sessionCheckOf(own.evidence) : own.sessionCheck;
  if (typeof check !== 'object' || check === null || Array.isArray(check)) return false;
  const { with_cookies: inside, without_cookies: outside, after_wrong_password: refused, after_right_password_again: again } = check;
  return isLetIn(inside) && isTurnedAway(outside) && isTurnedAway(refused) && (again === undefined || isLetIn(again));
}

function isLetIn(status: JsonValue | undefined): boolean {
  return typeof status === 'number' && status >= 200 && status <= 299;
}

/** A redirect, 401 or 403: how a page answers somebody who is not signed in. */
function isTurnedAway(status: JsonValue | undefined): boolean {
  return typeof status === 'number' && ((status >= 300 && status <= 399) || status === 401 || status === 403);
}

/** Whether a satisfied observation comes from a session-cookie check that may never have seen a session. */
export function isUnconfirmedSession(result: Pick<CheckResultRecord, 'checkId' | 'checkVersion'>, own: OwnObservation | null): boolean {
  return own?.status === 'satisfied' && result.checkId === CHECK_SESSION_COOKIE_HTTPONLY.id && result.checkVersion === '1' && !sessionConfirmed(own);
}

/**
 * Why a satisfied observation does not show that its item is in order, as a clause; null when it
 * does, and for one that is not satisfied. Some results say satisfied without having shown it.
 */
export function whyUnproven(result: Pick<CheckResultRecord, 'checkId' | 'checkVersion'>, own: OwnObservation | null): string | null {
  if (own?.status !== 'satisfied') return null;
  if (isUnconfirmedSession(result, own)) return 'its result does not show that the sign-in was confirmed';
  if (result.checkId !== CHECK_INPUT_NOT_LOGGED.id) return null;
  return whyInputUnproven(result.checkVersion, own.key, 'evidence' in own ? entriesOf(own.evidence) : own.testEntries);
}

/**
 * Whether a result counts as "not observed" for the item `key`, given its own observation of that
 * item (if any), as evidence against a problem observed at `path`. A result that reports the
 * problem itself never does.
 */
export function speaksForItem(result: CheckResultRecord, own: OwnObservation | null, path: string | null, key: string | null = own?.key ?? null): boolean {
  if (!lookedWithoutReporting(result, own, path)) return false;
  if (own !== null || result.checkId !== CHECK_MODEL_SOURCE_REVIEW.id) return true;
  return key !== null && settledByModelReview(result, key);
}

/**
 * Whether a result looked at the item, or at the file at `path`, and did not report the problem. For
 * a model source review that is less than speaksForItem asks for: it says that the problem was not
 * reported then, and not that it was not there.
 */
export function lookedWithoutReporting(result: CheckResultRecord, own: OwnObservation | null, path: string | null): boolean {
  if (!hasVerdict(result)) return false;
  if (own?.status === 'violated' || own?.status === 'suspected') return false;
  // A result that says satisfied without having shown it does not count; the problems it reports do.
  if (own?.status === 'satisfied') return whyUnproven(result, own) === null;
  if (result.kind === 'assertion') return false; // it did not report on this item, whatever its outcome
  return coverageReviewed(result.coverage, path);
}

/** As speaksForItem, for a whole stored result (comparison). */
export function speaksFor(result: CheckResultWithObservations, key: string, path: string | null): boolean {
  return speaksForItem(result, result.observations.find((o) => o.key === key) ?? null, path, key);
}

/** The line that a problem of the model source review was seen on; null when that is not on record. */
export function flaggedLineOf(o: ItemObservation | null): FlaggedLineV1 | null {
  return o?.flagged && o.path !== null ? { path: o.path, ...o.flagged } : null;
}

/** Whether two reviews flagged the same line, wherever in its file it stood then. */
export function sameLine(a: FlaggedLineV1, b: FlaggedLineV1): boolean {
  if (a.path !== b.path) return false;
  const madeWith = (id: string | undefined): string | undefined => id?.split('.')[0];
  // Fingerprints that were made with different keys cannot be compared.
  return a.line_id !== undefined && madeWith(a.line_id) === madeWith(b.line_id) ? a.line_id === b.line_id : a.excerpt === b.excerpt;
}

/** Whether two lines read the same, whatever file they are in. */
function readsLike(a: FlaggedLineV1, b: FlaggedLineV1): boolean {
  return sameLine({ ...a, path: b.path }, b);
}

/** Why a result that did not report an item is no answer about one of the problems seen under its key. */
export interface Doubt {
  problem: Sample;
  /** A clause for a sentence. */
  why: string;
  /** Set when it is about a line that was flagged for another finding. */
  lookalike?: true;
}

/**
 * Whether it is clear that a source review without an observation of an item looked at that item, and
 * not at another one. Null when it is, and for every check whose keys leave no doubt.
 */
export function doubtAbout(by: Sample, problems: readonly Sample[], relation: Relation): Doubt | null {
  if (by.observation !== null) return null;
  if (by.result.checkId === CHECK_MODEL_SOURCE_REVIEW.id) return doubtAboutLine(by, problems, relation);
  if (by.result.checkId === CHECK_COMMITTED_SECRETS.id) return doubtAboutSecret(by, problems);
  return null;
}

/**
 * What a model source review says of a finding, it says of the lines that its request named. The
 * finding can have been seen on another line since, by a review that was still running then: that
 * line may be there all the same. A line that was not named is answered for only when it is an earlier
 * place of one that was: seen before it, on a commit that is behind. And its line may be the one that
 * another finding was seen on since: that it is gone counts only when it was looked for there too.
 */
function doubtAboutLine(by: Sample, problems: readonly Sample[], relation: Relation): Doubt | null {
  if (!settledByModelReview(by.result, by.key)) return null;
  const asked = by.asked?.() ?? [];
  // A problem is seen on the same line in most runs, so each line is looked up once.
  const known = new Map<string, boolean>();
  const isAsked = (problem: Sample): boolean => {
    const line = flaggedLineOf(problem.observation);
    if (line === null) return false;
    const at = JSON.stringify([line.path, line.line_id, line.excerpt]);
    let is = known.get(at);
    if (is === undefined) known.set(at, (is = asked.some((other) => sameLine(line, other))));
    return is;
  };
  const others = problems.filter((problem) => !isAsked(problem));
  if (others.length === 0) return doubtAboutLookalike(by, problems, asked);
  const named = problems.filter(isAsked);
  const isFollowedBy = (problem: Sample, later: Sample): boolean =>
    byCreation(problem, later) < 0 && ['ahead', 'identical'].includes(relation(problem.run.commitSha, later.run.commitSha));
  const problem = others.find((other) => !named.some((later) => isFollowedBy(other, later)));
  if (!problem) return doubtAboutLookalike(by, problems, asked);
  const line = flaggedLineOf(problem.observation);
  const where = line === null ? '' : ` (${line.path}, line ${line.line})`;
  return { problem, why: `it was asked about another line than the one that was flagged on commit ${problem.run.commitSha.slice(0, 7)}${where}, so it does not say whether that one is gone` };
}

function doubtAboutLookalike(by: Sample, problems: readonly Sample[], asked: readonly FlaggedLineV1[]): Doubt | null {
  const problem = problems.at(-1);
  // "Resolved" is said of a line that was found.
  if (!problem || earlierAnswer(by.result, by.key)?.state !== 'line_gone') return null;
  const missed = (by.lookalikes?.() ?? []).find(({ of, line }) => !asked.some((other) => sameLine(line, other)) && earlierAnswer(by.result, of)?.state !== 'line_gone');
  if (!missed) return null;
  return { problem, why: `a line that reads the same was flagged in ${missed.line.path} for another finding, and nothing shows whether it was moved there from ${problem.observation?.path ?? 'its file'}`, lookalike: true };
}

/** The block that the committed secret of a finding is known to stand in, as far as this observation says. */
export function blockOf(o: ItemObservation | null): string | null {
  return o?.secret && !o.secret.unsure ? o.secret.block : null;
}

/**
 * Of several secrets in a file that only their order tells apart, it is not known which one is gone.
 * And one that is reported under a finding that its owner set aside must not be the one of this
 * finding: nobody would hear of it any more.
 */
function doubtAboutSecret(by: Sample, problems: readonly Sample[]): Doubt | null {
  const problem = problems.findLast(({ observation }) => blockOf(observation) !== null) ?? problems.at(-1);
  if (!problem?.observation) return null;
  const last = { key: problem.observation.key, block: blockOf(problem.observation) };
  const left = (by.reported?.() ?? []).filter(({ key, secret }) => sameSetting(last, { key, block: secret?.block ?? null })).length;
  if (left > 0) return { problem, why: `${left === 1 ? 'another secret' : `${left} other secrets`} of this kind and name ${left === 1 ? 'is' : 'are'} still in the file, and which one was taken out cannot be told` };
  const [marked] = by.setAside?.() ?? [];
  if (!marked) return null;
  const where = marked.secret?.line ? ` (line ${marked.secret.line})` : '';
  return { problem, why: `a secret of this kind and name that is marked as not a problem is still in the file${where}, and whether it is the one of this finding cannot be told` };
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
 * for a check its run did not request is never evidence. Everything is read once per reader; the
 * samples of an item are put together when asked for and not kept, because a project has as many
 * of them as it has findings times results.
 */
export function evidenceReader(store: Store, projectId: string, current: Pick<Run, 'id'> | null = null) {
  const results = new Map<string, StoredCheckResult[]>();
  const observations = new Map<string, Map<string, Map<string, ItemObservation>>>();
  const problems = new Map<string, Map<string, ItemObservation[]>>();
  const asked = new Map<string, Map<string, FlaggedLineV1[]>>();
  const trails = new Map<string, ReturnType<typeof trailsIn>>();
  const marks = new Map<string, Map<string, FindingDismissal>>();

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
        if (!byResult.has(o.checkResultId)) byResult.set(o.checkResultId, { ...o, path: o.path === null ? null : wholePath(o.path) });
      }
      observations.set(checkId, byKey);
    }
    return byKey;
  }

  /** The problems that a result of this check reports. */
  function reportedIn(checkId: string, resultId: string): ItemObservation[] {
    let byResult = problems.get(checkId);
    if (!byResult) {
      problems.set(checkId, (byResult = new Map()));
      for (const items of observationsOf(checkId).values()) {
        for (const [id, o] of items) {
          if (!isProblemObservation(o)) continue;
          const list = byResult.get(id);
          if (list) list.push(o);
          else byResult.set(id, [o]);
        }
      }
    }
    return byResult.get(resultId) ?? [];
  }

  /** The lines that the request of a run named, by the key of their finding. */
  function askedIn(runId: string): Map<string, FlaggedLineV1[]> {
    let byFinding = asked.get(runId);
    if (!byFinding) {
      const named = store.getRunLabRequest(runId)?.earlier_findings ?? [];
      byFinding = new Map(named.map((finding) => [finding.key, [finding, ...(finding.other_lines ?? [])].map((line) => ({ ...line, path: line.path.replace(/^\.\//, '') }))]));
      asked.set(runId, byFinding);
    }
    return byFinding;
  }

  /**
   * Where reviews flagged each finding of this check, oldest first, by the place of the result among
   * all of the check; null for a result that said that its line was gone. And the findings by what
   * their lines read.
   */
  function trailsIn(checkId: string) {
    const placeOf = new Map(resultsOf(checkId).map(({ result }, at) => [result.id, at] as const));
    const byKey = new Map<string, Array<{ at: number; line: FlaggedLineV1 | null }>>();
    const byText = new Map<string, Set<string>>();
    const add = (key: string, at: number, line: FlaggedLineV1 | null): void => {
      const trail = byKey.get(key);
      if (trail) trail.push({ at, line });
      else byKey.set(key, [{ at, line }]);
      for (const text of line === null ? [] : textsOf(line)) byText.set(text, (byText.get(text) ?? new Set()).add(key));
    };
    for (const [key, items] of observationsOf(checkId)) {
      for (const [id, o] of items) {
        const at = placeOf.get(id);
        const line = isProblemObservation(o) ? flaggedLineOf(o) : null;
        if (at !== undefined && line !== null && hasVerdict(resultsOf(checkId)[at]!.result)) add(key, at, line);
      }
    }
    for (const [at, { result }] of resultsOf(checkId).entries()) {
      for (const { key, state } of result.coverage?.earlier ?? []) if (state === 'line_gone') add(key, at, null);
    }
    for (const trail of byKey.values()) trail.sort((a, b) => a.at - b.at);
    /** Whether a line of the finding reads like one of another finding: for most none does. */
    const hasTwin = (key: string): boolean => byKey.get(key)!.some(({ line }) => line !== null && textsOf(line).some((text) => byText.get(text)!.size > 1));
    const twins = new Set([...byKey.keys()].filter(hasTwin));
    return { placeOf, byKey, byText, twins };
  }

  const textsOf = ({ line_id, excerpt }: FlaggedLineV1): string[] => [`excerpt ${excerpt}`, ...(line_id === undefined ? [] : [`id ${line_id}`])];

  /**
   * The lines of other findings that may be the one of the finding `key`. When a line that reads like
   * its own is flagged for another finding, at a place where that one was not when `key` was last
   * seen, then either of the two can have been moved there: nothing but the text of the line tells
   * them apart. The file can, when it kept its name and only the other finding was in one of that
   * name. `until`: the result up to which reviews count.
   */
  function lookalikesOf(checkId: string, key: string, until: string | null = null): Lookalike[] {
    let all = trails.get(checkId);
    if (!all) trails.set(checkId, (all = trailsIn(checkId)));
    const { placeOf, byKey, byText, twins } = all;
    if (!twins.has(key)) return [];
    const end = until === null ? Infinity : (placeOf.get(until) ?? -1);
    const trailOf = (of: string) => (byKey.get(of) ?? []).filter(({ at }) => at <= end);
    const own = trailOf(key).flatMap(({ at, line }) => (line === null ? [] : [{ at, line }]));
    const last = own.at(-1);
    if (!last) return [];
    const nameOf = (path: string): string => path.split('/').at(-1)!;
    const found: Lookalike[] = [];
    for (const of of new Set(textsOf(last.line).flatMap((text) => [...(byText.get(text) ?? [])]))) {
      const trail = of === key ? [] : trailOf(of);
      const then = trail.findLast(({ at }) => at <= last.at);
      // Seen for the first time after that: nothing says that it was not there all along.
      if (!then) continue;
      for (const { line } of trail) {
        if (line === null || !readsLike(line, last.line) || (then.line !== null && sameLine(line, then.line))) continue;
        if (own.some((one) => sameLine(one.line, line)) || found.some((one) => sameLine(one.line, line))) continue;
        const name = nameOf(line.path);
        if (then.line !== null && name === nameOf(then.line.path) && name !== nameOf(last.line.path)) continue;
        found.push({ of, line });
      }
    }
    return found;
  }

  /** The marks that stand on findings of this check, by the key of the finding. */
  function marksOf(checkId: string): Map<string, FindingDismissal> {
    let byKey = marks.get(checkId);
    if (!byKey) {
      byKey = new Map(store.listFindingsForProject(projectId).flatMap((f) => (f.checkId === checkId && f.dismissal ? [[f.key, f.dismissal] as const] : [])));
      marks.set(checkId, byKey);
    }
    return byKey;
  }

  /**
   * The committed secrets that a result reports under findings with a mark, and that may be the one
   * of the finding `key`. What was marked after the result was in, was marked with it in view. "It no
   * longer applies" hides nothing: it ends when the secret is reported again.
   */
  function setAsideIn(checkId: string, key: string, { run, result }: StoredCheckResult): ItemObservation[] {
    const standing = marksOf(checkId);
    if (standing.size === 0 || standing.has(key)) return [];
    // When a run finished is what the lab says, by its own clock.
    const inSince = run.finishedAt === null ? Infinity : Math.max(Date.parse(run.finishedAt), Date.parse(run.createdAt));
    return reportedIn(checkId, result.id).filter((other) => {
      const mark = sameGroup(other.key, key) ? standing.get(other.key) : undefined;
      if (!mark || mark.reason === 'outdated' || Date.parse(mark.createdAt) > inSince) return false;
      return !isWhereItWas(checkId, other, key, result.id);
    });
  }

  /**
   * Whether a secret that is reported in the result `until` is the one that its finding had before, and
   * not the one of the finding `key`: each of the two always stood in a block of its own, and this one
   * is closer to its own place in the last result that had both than to the place of the other.
   */
  function isWhereItWas(checkId: string, secret: ItemObservation, key: string, until: string): boolean {
    const [its, others] = [secret.key, key].map((of) => observationsOf(checkId).get(of));
    const all = resultsOf(checkId).filter(({ result }) => hasVerdict(result)).map(({ result }) => result.id);
    const ids = all.slice(0, all.indexOf(until) + 1);
    const placesIn = (items: Map<string, ItemObservation> | undefined): ItemObservation[] => ids.map((id) => items?.get(id)).filter((o) => isProblemObservation(o));
    const inOneBlock = (places: ItemObservation[]): boolean => places.every((o) => blockOf(o) !== null && blockOf(o) === blockOf(places[0]!));
    const both = ids.findLast((id) => isProblemObservation(its?.get(id)) && isProblemObservation(others?.get(id)));
    if (both === undefined || !inOneBlock(placesIn(its)) || !inOneBlock(placesIn(others))) return false;
    const [now, was, other] = [secret, its!.get(both)!, others!.get(both)!].map((o) => o.secret?.line ?? NaN) as [number, number, number];
    return Math.abs(now - was) < Math.abs(now - other);
  }

  return {
    /** Every usable stored result of this check, oldest run first. */
    results: resultsOf,
    lookalikes: lookalikesOf,
    /** Every stored observation of this check, by item key and then by result. */
    observations: observationsOf,
    /** Every usable stored result of this check, with its observation of `key`, oldest run first. */
    samples(checkId: string, key: string): Sample[] {
      const byResult = observationsOf(checkId).get(key);
      return resultsOf(checkId)
        .map(({ run, result }) => ({
          key,
          run,
          result,
          observation: byResult?.get(result.id) ?? null,
          asked: () => askedIn(run.id).get(key) ?? [],
          reported: () => reportedIn(checkId, result.id),
          lookalikes: () => lookalikesOf(checkId, key, result.id),
          setAside: () => setAsideIn(checkId, key, { run, result }),
        }))
        .sort(byCreation);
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
  /**
   * The commits the problem is known to have been on: those of `problems`, oldest first, then those
   * that only the finding's own history names, because what was observed there is not on record.
   */
  commits: string[];
  /** The file of each problem; null for one that is tied to no file, or that only the history names. */
  paths: Array<string | null>;
  /** False when a run that the history names cannot be read: then no result is known to be newer than every problem. */
  commitsKnown: boolean;
  /** Results that speak for the item for every problem (see speaksForItem), oldest first. */
  candidates: Sample[];
  resolved: boolean;
  /** The resolving result: the earliest candidate that is a proven descendant of every problem commit. */
  resolver: Sample | null;
  /** Whether a result is one that could resolve the item: a candidate on such a commit. The resolver is the earliest of them. */
  qualifies(sample: Sample): boolean;
}

/** The runs a finding's own history says the problem was seen in, and their commits. */
export interface Recorded {
  runIds: string[];
  commits: string[];
  /** Whether every one of those runs could be read. */
  known: boolean;
}

/**
 * Projects the status of one item from its samples (see the rule at the top of this file).
 * What `recorded` names counts as a problem too, whether or not an observation still says so.
 */
export function project(samples: Sample[], relation: Relation, recorded: Recorded = { runIds: [], commits: [], known: true }): Projection {
  const problems = samples.filter((s) => hasVerdict(s.result) && isProblemObservation(s.observation));
  const commits = [...new Set([...problems.map((s) => s.run.commitSha), ...recorded.commits])];
  const seenIn = new Set(problems.map((s) => s.run.id));
  const paths = [...new Set(problems.map((p) => p.observation!.path))];
  if (!paths.includes(null) && (problems.length === 0 || recorded.runIds.some((id) => !seenIn.has(id)))) paths.push(null);
  const known = { problems, commits, paths, commitsKnown: recorded.known };
  if (commits.length === 0) return { ...known, candidates: [], resolved: false, resolver: null, qualifies: () => false };
  const candidates = samples.filter((s) => paths.every((path) => speaksForItem(s.result, s.observation, path, s.key)) && doubtAbout(s, problems, relation) === null);
  // Newest problem commit first: an older candidate fails on it at once.
  const shas = [...commits].reverse();
  const verdicts = new Map<string, boolean>();
  const aheadOfAll = (sha: string): boolean => {
    let ok = verdicts.get(sha);
    if (ok === undefined) {
      ok = shas.every((p) => relation(p, sha) === 'ahead');
      verdicts.set(sha, ok);
    }
    return ok;
  };
  const resolver = recorded.known ? (candidates.find((c) => aheadOfAll(c.run.commitSha)) ?? null) : null;
  const qualifies = (sample: Sample): boolean => recorded.known && candidates.some((c) => c.result.id === sample.result.id) && aheadOfAll(sample.run.commitSha);
  return { ...known, candidates, resolved: resolver !== null, resolver, qualifies };
}

/**
 * The problem commits a resolving commit must be proven to descend from for it to descend
 * from all of them: those that are not a proven ancestor of another problem commit, oldest
 * first. On one line of history that is the newest one, however many there are.
 */
export function problemFrontier(p: Pick<Projection, 'commits'>, relation: Relation): string[] {
  const shas = p.commits;
  if (relation.frontier) return relation.frontier(shas);
  return shas.filter((sha) => !shas.some((other) => other !== sha && relation(sha, other) === 'ahead'));
}

/** Distinct problem commits that `headSha` is not a proven descendant of, oldest first. */
export function commitsNotBehind(p: Projection, headSha: string, relation: Relation): string[] {
  return p.commits.filter((sha) => relation(sha, headSha) !== 'ahead');
}

/**
 * The files whose absence from the report of `by` makes it speak for the item, one per file a
 * problem was seen in; none when it mentions the item itself. A review cannot report on a file that
 * its archive was made without, so it counts only once GitHub said that the archive had them.
 */
export function unmentionedFiles(p: Pick<Projection, 'problems'>, by: Sample): string[] {
  if (by.observation !== null) return [];
  return [...new Set(p.problems.map((problem) => problem.observation?.path).filter((path) => typeof path === 'string'))];
}

/**
 * Why `head` does not resolve the item: the first problem commit it is not a proven
 * descendant of (and how it relates), or, when it descends from all of them, a problem in a
 * file (`uncoveredPath`) about which its result settles nothing (see whyUnsettled), or that it
 * may not have been about (`doubt`).
 */
export function blockerFor(p: Projection, head: Sample, relation: Relation): { sha: string; relation: CommitRelation; uncoveredPath: string | null; doubt?: Doubt } | null {
  const headSha = head.run.commitSha;
  if (p.commits.includes(headSha)) return { sha: headSha, relation: 'identical', uncoveredPath: null };
  for (const sha of p.commits) {
    const r = relation(sha, headSha);
    if (r !== 'ahead') return { sha, relation: r, uncoveredPath: null };
  }
  for (const path of p.paths) {
    if (speaksForItem(head.result, head.observation, path, head.key)) continue;
    const seen = p.problems.find((problem) => problem.observation!.path === path);
    return { sha: seen?.run.commitSha ?? p.commits[0]!, relation: 'ahead', uncoveredPath: path ?? '(not tied to a file)' };
  }
  const doubt = doubtAbout(head, p.problems, relation);
  if (doubt) return { sha: doubt.problem.run.commitSha, relation: 'ahead', uncoveredPath: doubt.problem.observation?.path ?? '(not tied to a file)', doubt };
  return null;
}

/**
 * Why a source review that read `path` in full and did not flag the item settles nothing about it,
 * as a clause; null when the reason is that it did not read the file.
 */
export function whyUnsettled(result: CheckResultRecord, key: string, path: string | null): string | null {
  if (result.checkId !== CHECK_MODEL_SOURCE_REVIEW.id || !lookedWithoutReporting(result, null, path)) return null;
  return earlierAnswer(result, key)?.state === 'line_present'
    ? 'the flagged line is still in the source, and a model that does not mention a problem has not shown that it is gone'
    : 'its result does not say whether the flagged line is still in the source, and a model that does not mention a problem has not shown that it is gone';
}

/**
 * Projects one stored finding. The commits that its own history names count as well as those of the
 * observations on record: an observation that is gone does not make a result newer than the
 * problem, and something that is not known to be newer than every one of them is not a fix.
 */
export function projectFinding(store: Store, reader: EvidenceReader, finding: Finding, relation: Relation = relationLookup(store, finding.projectId)): Projection {
  return projectSamples(store, reader.samples(finding.checkId, finding.key), finding, relation);
}

/** As projectFinding, for a caller that has the samples of the finding already. */
export function projectSamples(store: Store, samples: Sample[], finding: Finding, relation: Relation): Projection {
  return project(samples, relation, recordedRuns(store, samples, finding));
}

function recordedRuns(store: Store, samples: Sample[], finding: Finding): Recorded {
  // Nearly every run is among the samples, so few are read one by one.
  const commitOf = new Map<string, string>(samples.map((s) => [s.run.id, s.run.commitSha]));
  const owner = (store.getRunUnscoped(finding.firstRunId) ?? store.getRunUnscoped(finding.lastSeenRunId))?.userId;
  const events = (owner === undefined ? null : store.getFinding(owner, finding.id))?.events ?? null;
  const runIds = [...new Set([finding.firstRunId, ...(events ?? []).filter((e) => SEEN_EVENTS.has(e.type)).map((e) => e.runId), finding.lastSeenRunId])];
  const commits = new Set<string>();
  let known = events !== null;
  for (const id of runIds) {
    let sha = commitOf.get(id);
    if (sha === undefined) {
      const run = store.getRunUnscoped(id);
      if (run?.projectId === finding.projectId) sha = run.commitSha;
    }
    if (sha === undefined) known = false;
    else commits.add(sha);
  }
  return { runIds, commits: [...commits.add(finding.lastSeenCommitSha)], known };
}
