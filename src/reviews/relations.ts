import type { GitHubProvider, RepoRef, Store } from '../core/ports.ts';
import type { CommitRelation, Run } from '../core/types.ts';
import { evidenceReader, hasVerdict, problemFrontier, project, relationLookup } from './ledger.ts';
import type { Projection, Relation } from './ledger.ts';

/** GitHub comparisons asked for at most, before one run is reconciled. The rest wait for a later run. */
export const MAX_RELATION_FETCHES = 60;

/**
 * How long a pair GitHub answered as not comparable (for example a commit force-pushed away)
 * is not asked again, in this process. A failed request (network, rate limit) is not
 * remembered: it is asked again the next time it is needed, as before.
 */
export const UNANSWERED_RELATION_TTL_MS = 60 * 60 * 1000;

interface Logger {
  warn(msg: string): void;
}

function errorLabel(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? `${err.name} (${code})` : err.name;
  }
  return 'unknown error';
}

/**
 * Commit relations, stored per project and commit pair once GitHub confirms them. An answer
 * GitHub could not give is never stored, so it never settles a question for good: a failed
 * request is asked again the next time it is needed, and commits GitHub cannot compare (such
 * as ones force-pushed away) are remembered in memory for a while so the same pair is not
 * asked on every run. A confirmed relation in the store always wins over a remembered unknown.
 */
export function createRelationResolver(deps: { store: Store; github: GitHubProvider; logger: Logger; now?: () => number }) {
  const { store, github, logger } = deps;
  const now = deps.now ?? (() => Date.now());
  /** `${projectId} ${a} ${b}` (a < b) -> time until which the pair is not asked again. */
  const unanswered = new Map<string, number>();

  function pairKey(projectId: string, a: string, b: string): string {
    return a < b ? `${projectId} ${a} ${b}` : `${projectId} ${b} ${a}`;
  }

  function recentlyUnanswered(projectId: string, a: string, b: string): boolean {
    const key = pairKey(projectId, a, b);
    const until = unanswered.get(key);
    if (until === undefined) return false;
    if (until > now()) return true;
    unanswered.delete(key);
    return false;
  }

  function rememberUnanswered(projectId: string, a: string, b: string): void {
    if (unanswered.size > 10_000) {
      const t = now();
      for (const [key, until] of unanswered) if (until <= t) unanswered.delete(key);
      if (unanswered.size > 10_000) unanswered.clear();
    }
    unanswered.set(pairKey(projectId, a, b), now() + UNANSWERED_RELATION_TTL_MS);
  }

  /** Asks GitHub how `head` relates to `base`, stores a confirmed answer, and returns it. */
  async function fetchRelation(userId: string, projectId: string, repo: RepoRef, base: string, head: string): Promise<CommitRelation> {
    if (recentlyUnanswered(projectId, base, head)) return 'unknown';
    try {
      const relation = await github.compareCommits(userId, repo, base, head);
      if (relation === 'unknown') rememberUnanswered(projectId, base, head);
      else store.putCommitRelation(projectId, base, head, relation);
      return relation;
    } catch (err) {
      logger.warn(`reviews: commit comparison failed: ${errorLabel(err)}`);
      return 'unknown';
    }
  }

  /**
   * How `sha` relates to each of `others` (most useful first): stored (or chained) relations
   * first, GitHub for the rest. The first commit is asked on its own: when `sha` descends
   * from it, that proves its relation to every commit the first one is known to descend from,
   * so on one line of history a new run asks one question, not one per commit.
   */
  async function relationsFor(userId: string, projectId: string, repo: RepoRef, sha: string, others: string[]): Promise<Record<string, CommitRelation>> {
    const ask = async (relation: Relation, list: string[]) =>
      Promise.all(
        list.map(async (other): Promise<[string, CommitRelation]> => {
          const known = relation(other, sha);
          if (known !== 'unknown') return [other, known];
          return [other, await fetchRelation(userId, projectId, repo, other, sha)];
        }),
      );
    const first = await ask(relationLookup(store, projectId), others.slice(0, 1));
    const rest = others.length > 1 ? await ask(relationLookup(store, projectId), others.slice(1)) : [];
    return Object.fromEntries([...first, ...rest]);
  }

  /**
   * The commit pairs reconciling `run` needs and whose answer is not known yet, most useful
   * first, leaving out pairs GitHub recently could not answer. A pair is known when it is
   * stored or implied by a chain of stored relations (see relationLookup), and only the
   * frontier of a finding's problem commits is asked about (those not proven ancestors of
   * another problem commit): a commit descending from them descends from all. So on one line
   * of history the questions do not grow with the number of commits the problem was seen on.
   * Only relations that can change a finding's status are asked: between a frontier commit and
   * a commit whose result could resolve it (a "viable" candidate: no relation to a frontier
   * commit is known other than ahead, or recently unanswerable).
   *  1. open findings of the run's checks: each frontier commit against the run's commit (the
   *     run may resolve it), with at most half the budget;
   *  2. open findings: each frontier commit against each viable candidate, oldest first. The
   *     order is stable from run to run, so every run brings the same candidate closer to an
   *     answer, however many commits are involved;
   *  3. every finding of the run's checks: the run's commit against each viable candidate (the
   *     run may report the problem; the resolving run must then descend from it too);
   *  4. the run's commit against each other commit with a verdict of its checks (a result that
   *     arrived before the finding it would resolve exists), newest first.
   * `asked` holds the pairs already asked about for this reconciliation: they are left out,
   * whatever GitHub said, and count towards the budget.
   */
  function missingPairs(run: Run, asked: ReadonlySet<string>): Array<[string, string]> {
    const reader = evidenceReader(store, run.projectId);
    const relation = relationLookup(store, run.projectId);
    const pairs: Array<[string, string]> = [];
    const seen = new Set<string>();
    const budget = MAX_RELATION_FETCHES - asked.size;
    if (budget <= 0) return pairs;
    const add = (base: string, head: string): void => {
      if (base === head || pairs.length >= budget) return;
      const key = pairKey('', base, head);
      if (seen.has(key) || asked.has(key)) return;
      seen.add(key);
      if (relation(base, head) === 'unknown' && !recentlyUnanswered(run.projectId, base, head)) pairs.push([base, head]);
    };
    const checkIds = [...new Set(run.checksRequested.map((c) => c.id))];
    const findings = store.listFindingsForProject(run.projectId).filter((f) => checkIds.includes(f.checkId));
    const full = (): boolean => pairs.length >= budget;
    // Whether `head` may still turn out to descend from `sha`: confirmed, or not asked recently.
    const descent = new Map<string, Map<string, boolean>>();
    const mayDescend = (sha: string, head: string): boolean => {
      let byHead = descent.get(sha);
      if (!byHead) descent.set(sha, (byHead = new Map()));
      let ok = byHead.get(head);
      if (ok === undefined) {
        const r = relation(sha, head);
        ok = r === 'ahead' || (r === 'unknown' && !recentlyUnanswered(run.projectId, sha, head));
        byHead.set(head, ok);
      }
      return ok;
    };
    // Projections and viable candidates are worked out only while there is room for more pairs.
    const projected = findings.map((f) => {
      let cached: { projection: Projection; problems: string[] } | null = null;
      let viable: string[] | null = null;
      const projection = () => {
        if (!cached) {
          const p = project(reader.samples(f.checkId, f.key), relation);
          cached = { projection: p, problems: problemFrontier(p, relation).reverse() }; // newest frontier commit first
        }
        return cached;
      };
      return {
        open: f.status === 'open',
        projection,
        viable(): string[] {
          if (viable) return viable;
          const { projection: p, problems } = projection();
          viable = [];
          const checked = new Set<string>();
          for (const candidate of p.candidates) {
            const head = candidate.run.commitSha;
            if (checked.has(head)) continue;
            checked.add(head);
            if (problems.every((sha) => mayDescend(sha, head))) viable.push(head);
          }
          return viable;
        },
      };
    });

    // The run's own commit may not resolve anything; it never takes the whole budget.
    const firstStep = Math.floor(MAX_RELATION_FETCHES / 2);
    for (const f of projected) {
      if (pairs.length >= firstStep) break;
      if (f.open) for (const sha of f.projection().problems) if (pairs.length < firstStep) add(sha, run.commitSha);
    }
    for (const f of projected) {
      if (full()) return pairs;
      if (!f.open || f.projection().projection.resolved) continue;
      for (const head of f.viable()) for (const sha of f.projection().problems) add(sha, head);
    }
    for (const f of projected) {
      if (full()) return pairs;
      for (const head of f.viable()) add(run.commitSha, head);
    }
    for (const checkId of checkIds) {
      if (full()) return pairs;
      for (const { run: other, result } of [...reader.results(checkId)].reverse()) if (hasVerdict(result)) add(other.commitSha, run.commitSha);
    }
    return pairs;
  }

  /**
   * Fetches the relations reconciling `run` needs, then calls `reconcile` (synchronous). Another
   * run can be reconciled while GitHub is being asked, and bring evidence this run's result has
   * to be compared with; that run could not ask about this one either, whose results were not
   * stored yet. So the evidence is read again after every answer, and `reconcile` runs in the
   * same step as the read that found nothing left to ask. Each pair is asked at most once and
   * the budget covers all rounds, so this ends. A failed lookup never stops the reconciliation:
   * whatever stays unknown keeps findings open.
   */
  async function reconcileWithRelations<T>(run: Run, reconcile: () => T): Promise<T> {
    const asked = new Set<string>();
    let repo: RepoRef | null = null;
    try {
      for (let pairs = missingPairs(run, asked); pairs.length > 0; pairs = missingPairs(run, asked)) {
        if (!repo) {
          const projectRecord = store.getProject(run.userId, run.projectId);
          repo = projectRecord ? await github.checkRepoAccess(run.userId, projectRecord.repoId) : null;
          if (!repo) break;
          pairs = missingPairs(run, asked); // the access check took time as well
        }
        const known = repo;
        for (const [base, head] of pairs) asked.add(pairKey('', base, head));
        await Promise.all(pairs.map(([base, head]) => fetchRelation(run.userId, run.projectId, known, base, head)));
      }
    } catch (err) {
      logger.warn(`reviews: could not look up commit relations before reconciling: ${errorLabel(err)}`);
    }
    return reconcile();
  }

  /** The lookups alone, for a caller that reconciles later. */
  const resolveForRun = (run: Run): Promise<void> => reconcileWithRelations(run, () => undefined);

  return { relationsFor, resolveForRun, reconcileWithRelations };
}
