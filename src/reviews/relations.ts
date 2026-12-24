import type { ArchiveFileRecord, ArchiveFileState, GitHubProvider, RepoRef, Store } from '../core/ports.ts';
import type { CommitRelation, Project, Run } from '../core/types.ts';
import { evidenceReader, hasVerdict, problemFrontier, projectFinding, relationLookup, unmentionedFiles } from './ledger.ts';
import type { Projection, Relation } from './ledger.ts';

/** Questions to GitHub at most, before one run is reconciled. The rest are asked later (see catchUp). */
export const MAX_RELATION_FETCHES = 60;

/**
 * How long a pair GitHub answered as not comparable (for example a commit force-pushed away)
 * is not asked again, in this process. A failed request (network, rate limit) is not
 * remembered: it is asked again the next time it is needed, as before.
 */
export const UNANSWERED_RELATION_TTL_MS = 60 * 60 * 1000;

/** How long a project whose questions GitHub did not answer waits before they are asked again: the first time, and at most. */
export const FIRST_RETRY_MS = 5 * 60 * 1000;
export const LONGEST_RETRY_MS = 24 * 60 * 60 * 1000;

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
 *
 * A second question goes with a source finding that is about to be closed because a review did
 * not mention it: whether the archive that review read had the file at all. The repository's
 * .gitattributes can keep files out of archives, itself included, and then the review cannot
 * know. Only such a closure asks it, so a review that closes nothing costs nothing; and none is
 * made before the answer is there, whoever finds that a stored review would close a finding.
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
   * `asked` holds the questions already asked for this reconciliation: they are left out,
   * whatever GitHub said, and count towards the budget. Without a run, only the second step is
   * done, for every check. `later`: there are questions left for another time.
   */
  function missingPairs(projectId: string, run: Run | null, asked: ReadonlySet<string>): { pairs: Array<[string, string]>; later: boolean } {
    const reader = evidenceReader(store, projectId);
    const relation = relationLookup(store, projectId);
    const pairs: Array<[string, string]> = [];
    const seen = new Set<string>();
    let later = false;
    const budget = Math.max(0, MAX_RELATION_FETCHES - asked.size);
    const heldBack = (base: string, head: string): boolean => {
      const held = recentlyUnanswered(projectId, base, head);
      if (held) later = true;
      return held;
    };
    const add = (base: string, head: string): void => {
      if (base === head) return;
      const key = pairKey('', base, head);
      if (seen.has(key) || relation(base, head) !== 'unknown') return;
      seen.add(key);
      if (asked.has(key) || pairs.length >= budget) later = true;
      else if (!heldBack(base, head)) pairs.push([base, head]);
    };
    const checkIds = run ? [...new Set(run.checksRequested.map((c) => c.id))] : null;
    const findings = store.listFindingsForProject(projectId).filter((f) => checkIds === null || checkIds.includes(f.checkId));
    const full = (): boolean => pairs.length >= budget;
    // Whether `head` may still turn out to descend from `sha`: confirmed, or not asked recently.
    const mayDescend = (sha: string, head: string): boolean => {
      const r = relation(sha, head);
      return r === 'ahead' || (r === 'unknown' && !heldBack(sha, head));
    };
    // Projections and viable candidates are worked out only while there is room for more pairs.
    const projected = findings.map((f) => {
      let cached: { projection: Projection; problems: string[] } | null = null;
      let viable: string[] | null = null;
      const projection = () => {
        if (!cached) {
          const p = projectFinding(store, reader, f, relation);
          cached = { projection: p, problems: problemFrontier(p, relation).reverse() }; // newest frontier commit first
        }
        return cached;
      };
      return {
        open: f.status === 'open' || f.status === 'verification_required',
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
      if (!run || pairs.length >= firstStep) break;
      if (f.open) for (const sha of f.projection().problems) if (pairs.length < firstStep) add(sha, run.commitSha);
    }
    for (const f of projected) {
      if (full()) return { pairs, later: true };
      if (!f.open || f.projection().projection.resolved) continue;
      for (const head of f.viable()) {
        for (const sha of f.projection().problems) {
          add(sha, head);
          if (full() && later) return { pairs, later };
        }
      }
    }
    if (!run) return { pairs, later };
    for (const f of projected) {
      if (full()) return { pairs, later: true };
      for (const head of f.viable()) add(run.commitSha, head);
    }
    for (const checkId of checkIds ?? []) {
      if (full()) return { pairs, later: true };
      for (const { run: other, result } of [...reader.results(checkId)].reverse()) if (hasVerdict(result)) add(other.commitSha, run.commitSha);
    }
    return { pairs, later };
  }

  /** The run that settles each finding of a project now; null for one that is not settled. */
  function resolversOf(projectId: string): Map<string, string | null> {
    return new Map(store.listFindingsForProject(projectId).map((f) => [f.id, f.status === 'open' || f.status === 'verification_required' ? null : f.resolvedRunId]));
  }

  /**
   * The files whose absence from a review's report closes a source finding, and about which GitHub
   * was not asked yet whether the archive had them. A finding can be closed on that already, or be
   * open and wait for the answer (see settleProject). `before`: leaves out the findings that the same
   * run settled then. `every`: about every review that could close them, not only the one that does.
   * `closedOnly`: for a caller that has just closed every finding that can be, whose open ones wait for nothing.
   */
  function unaskedFiles(projectId: string, options: { before?: ReadonlyMap<string, string | null>; every?: boolean; closedOnly?: boolean } = {}): FileQuestion[] {
    if (!github.filesInArchive) return [];
    const { before } = options;
    const findings = store.listFindingsForProject(projectId).filter((f) => {
      if (f.kind !== 'source_suspicion') return false;
      if (f.status === 'open' || f.status === 'verification_required') return !options.closedOnly;
      return f.resolvedRunId === null || before?.get(f.id) !== f.resolvedRunId;
    });
    if (findings.length === 0) return [];
    const reader = evidenceReader(store, projectId);
    const relation = relationLookup(store, projectId);
    const known = new Set(store.listArchiveFiles(projectId).map((f) => fileKey(f.commitSha, f.path)));
    const files = new Map<string, FileQuestion>();
    for (const finding of findings) {
      const projection = projectFinding(store, reader, finding, relation);
      if (projection.resolver === null) continue;
      for (const by of options.every ? projection.candidates : [projection.resolver]) {
        for (const path of unmentionedFiles(projection, by)) {
          if (!known.has(fileKey(by.run.commitSha, path))) files.set(fileKey(by.run.commitSha, path), { commitSha: by.run.commitSha, path });
        }
      }
    }
    return [...files.values()];
  }

  /** What GitHub says about files. Without a repository to ask about, or an answer, a file is unknown. */
  async function fetchFiles(userId: string, repo: RepoRef | null, files: FileQuestion[]): Promise<ArchiveFileRecord[]> {
    const byCommit = new Map<string, string[]>();
    for (const { commitSha, path } of files) byCommit.set(commitSha, [...(byCommit.get(commitSha) ?? []), path]);
    const answered = await Promise.all(
      [...byCommit].map(async ([commitSha, paths]) => {
        let answers: Map<string, ArchiveFileState> | null = null;
        try {
          answers = repo && github.filesInArchive ? await github.filesInArchive(userId, repo, commitSha, paths) : null;
        } catch (err) {
          logger.warn(`reviews: the files of a commit could not be looked up: ${errorLabel(err)}`);
        }
        return paths.map((path): ArchiveFileRecord => ({ commitSha, path, state: answers?.get(path) ?? 'unknown' }));
      }),
    );
    return answered.flat();
  }

  /** The repository to ask about, once per round of questions; null when it cannot be asked about now. */
  async function accessibleRepo(owner: Owner): Promise<RepoRef | null> {
    try {
      const record = store.getProject(owner.userId, owner.id);
      return record ? await github.checkRepoAccess(record.userId, record.repoId) : null;
    } catch (err) {
      logger.warn(`reviews: could not look up commit relations: ${errorLabel(err)}`);
      return null;
    }
  }

  /** Projects with questions that wait for an answer, by id: when they are asked, and how long to wait after that. */
  const waiting = new Map<string, { owner: Owner; at: number; delay: number }>();

  /** Has the open questions of a project asked after a while, by catchUp. A project that waits already keeps its turn. */
  function catchUpLater(owner: Owner, wait = FIRST_RETRY_MS): void {
    if (!waiting.has(owner.id)) waiting.set(owner.id, { owner: { id: owner.id, userId: owner.userId }, at: now() + wait, delay: FIRST_RETRY_MS });
  }

  /** As catchUpLater, but at once, also for a project that has waited longer and longer: this question is a new one. */
  function catchUpSoon(owner: Owner): void {
    const waits = waiting.get(owner.id);
    if (waits) waits.at = Math.min(waits.at, now());
    else catchUpLater(owner, 0);
  }

  /**
   * Fetches what reconciling `run` needs to know, then calls `reconcile` (synchronous). Other runs
   * can be reconciled while GitHub is being asked, by this process or another one, and bring
   * evidence this run's result has to be compared with; they could not ask about this run either,
   * whose results were not stored yet. So one transaction finds that there is nothing left to
   * ask and reconciles: whichever of two runs is stored second has seen the other. `reconcile` is
   * undone when a finding then rests on a file nobody asked about yet (see unaskedFiles), and did
   * not before, and done again with the answer. Every question is asked at most once and the
   * budget covers all rounds, so this ends. A failed lookup never stops the reconciliation: what
   * stays unknown keeps findings open, and is asked again later.
   */
  async function reconcileWithRelations<T>(run: Run, reconcile: () => T): Promise<T> {
    const owner = { id: run.projectId, userId: run.userId };
    const asked = new Set<string>();
    // As it is now: what another process or a poll settles while GitHub is asked counts as new, too.
    const before = resolversOf(run.projectId);
    /** Undefined until it is needed for the first time. */
    let repo: RepoRef | null | undefined;
    for (;;) {
      const step = attempt(run, asked, before, repo !== null, reconcile);
      if ('done' in step) {
        if (step.later) catchUpLater(owner);
        return step.done;
      }
      if (repo === undefined) {
        repo = await accessibleRepo(owner);
        if (repo && step.pairs.length > 0) continue; // the access check took time: read again what to ask
      }
      for (const [base, head] of step.pairs) asked.add(pairKey('', base, head));
      for (const { commitSha, path } of step.files) asked.add(fileKey(commitSha, path));
      const known = repo;
      if (known) await Promise.all(step.pairs.map(([base, head]) => fetchRelation(run.userId, run.projectId, known, base, head)));
      for (const file of await fetchFiles(run.userId, step.giveUp ? null : known, step.files)) store.putArchiveFile(run.projectId, file);
    }
  }

  /**
   * Does `work`, which works findings out again. Throws MoreToAsk, which undoes it with the
   * caller's transaction, when it settles a finding by another run than `before`, and by a review
   * nobody asked GitHub about yet: the history would name runs that settled nothing. Without
   * `closedOnly`, also when a finding waits for that answer. `giveUp`: nothing more can be asked, so
   * the questions are about every review that could take the place.
   */
  function withoutMoreToAsk<T>(projectId: string, before: ReadonlyMap<string, string | null>, options: { giveUp: boolean; closedOnly: boolean }, work: () => T): T {
    const { giveUp, closedOnly } = options;
    const done = work();
    const files = unaskedFiles(projectId, { before, every: giveUp, closedOnly });
    if (files.length > 0) throw new MoreToAsk(files, giveUp);
    return done;
  }

  /** One transaction of reconcileWithRelations: what is left to ask, or, when that is nothing, what `reconcile` returned. */
  function attempt<T>(run: Run, asked: ReadonlySet<string>, before: ReadonlyMap<string, string | null>, canAsk: boolean, reconcile: () => T): { pairs: Array<[string, string]>; files: FileQuestion[]; giveUp: boolean } | { done: T; later: boolean } {
    try {
      return store.transaction(
        () => {
          let missing: ReturnType<typeof missingPairs> = { pairs: [], later: !canAsk };
          try {
            if (canAsk) missing = missingPairs(run.projectId, run, asked);
          } catch (err) {
            logger.warn(`reviews: could not look up commit relations before reconciling: ${errorLabel(err)}`);
          }
          if (missing.pairs.length > 0) return { pairs: missing.pairs, files: [], giveUp: false };
          const giveUp = !canAsk || asked.size >= MAX_RELATION_FETCHES;
          const done = withoutMoreToAsk(run.projectId, before, { giveUp, closedOnly: true }, reconcile);
          return { done, later: missing.later || store.listArchiveFiles(run.projectId).some((f) => f.state === 'unknown') };
        },
        { immediate: true },
      );
    } catch (err) {
      if (err instanceof MoreToAsk) return { pairs: [], files: err.files, giveUp: err.giveUp };
      throw err;
    }
  }

  /** The lookups alone, for a caller that reconciles later. */
  const resolveForRun = (run: Run): Promise<void> => reconcileWithRelations(run, () => undefined);

  /**
   * Asks GitHub, for one project whose turn it is, what its stored findings still wait for: how
   * the commits of an open finding relate to those of a result that could resolve it, and whether
   * the archives held the files that closed findings rest on. A question can be open because
   * GitHub did not answer when a run was reconciled, because there were too many at once, or
   * because an earlier version of the site did not ask. `settle` then works the project's findings
   * out again. Questions without an answer are asked again after longer and longer waits; those
   * that were only too many at once do not wait longer.
   */
  async function catchUp(settle: (owner: Owner) => void): Promise<void> {
    const next = [...waiting.values()].filter(({ at }) => at <= now()).sort((a, b) => a.at - b.at)[0];
    if (!next) return;
    const { owner, delay } = next;
    const projectId = owner.id;
    if (!store.getProject(owner.userId, projectId)) {
      waiting.delete(projectId);
      return;
    }
    // Whatever goes wrong from here on, the project has had its turn.
    waiting.set(projectId, { owner, at: now() + delay, delay: Math.min(delay * 2, LONGEST_RETRY_MS) });
    const asked = new Set<string>();
    const before = resolversOf(projectId);
    let repo: RepoRef | null | undefined;
    let open = false;
    let answered = false;
    while (asked.size < MAX_RELATION_FETCHES) {
      const { pairs, later } = missingPairs(projectId, null, asked);
      const files = [...unaskedFiles(projectId), ...store.listArchiveFiles(projectId).filter((f) => f.state === 'unknown')]
        .filter((f) => !asked.has(fileKey(f.commitSha, f.path)))
        .slice(0, MAX_RELATION_FETCHES - asked.size - pairs.length);
      open = later;
      if (pairs.length === 0 && files.length === 0) break;
      repo ??= await accessibleRepo(owner);
      if (!repo) return;
      const known = repo;
      for (const [base, head] of pairs) asked.add(pairKey('', base, head));
      for (const { commitSha, path } of files) asked.add(fileKey(commitSha, path));
      const relations = await Promise.all(pairs.map(([base, head]) => fetchRelation(owner.userId, projectId, known, base, head)));
      const answers = github.filesInArchive ? await fetchFiles(owner.userId, known, files) : [];
      for (;;) {
        const more = settleWith(owner, answers, before, asked.size >= MAX_RELATION_FETCHES, settle);
        if (more === null) break;
        const next = more.giveUp ? more.files : more.files.slice(0, MAX_RELATION_FETCHES - asked.size);
        for (const { commitSha, path } of next) asked.add(fileKey(commitSha, path));
        answers.push(...(await fetchFiles(owner.userId, more.giveUp ? null : known, next)));
      }
      answered ||= relations.some((relation) => relation !== 'unknown') || answers.some((file) => file.state !== 'unknown');
    }
    if (answered && asked.size >= MAX_RELATION_FETCHES) waiting.set(projectId, { owner, at: now() + FIRST_RETRY_MS, delay: FIRST_RETRY_MS });
    if (!open && asked.size < MAX_RELATION_FETCHES && !store.listArchiveFiles(projectId).some((f) => f.state === 'unknown')) waiting.delete(projectId);
  }

  /** One transaction of catchUp: stores the answers and settles, unless there is something to ask before that. */
  function settleWith(owner: Owner, answers: ArchiveFileRecord[], before: ReadonlyMap<string, string | null>, giveUp: boolean, settle: (owner: Owner) => void): MoreToAsk | null {
    try {
      store.transaction(
        () => {
          for (const file of answers) store.putArchiveFile(owner.id, file);
          withoutMoreToAsk(owner.id, before, { giveUp, closedOnly: false }, () => settle(owner));
        },
        { immediate: true },
      );
      return null;
    } catch (err) {
      if (err instanceof MoreToAsk) return err;
      throw err;
    }
  }

  return { relationsFor, resolveForRun, reconcileWithRelations, catchUpLater, catchUpSoon, catchUp };
}

type Owner = Pick<Project, 'id' | 'userId'>;

/** Whether the archive of a commit held a file is asked per commit and path. */
interface FileQuestion {
  commitSha: string;
  path: string;
}

function fileKey(commitSha: string, path: string): string {
  return `${commitSha} ${path}`;
}

/** Undoes what rests on files nobody asked about yet. */
class MoreToAsk extends Error {
  readonly files: FileQuestion[];
  readonly giveUp: boolean;

  constructor(files: FileQuestion[], giveUp: boolean) {
    super('more to ask before findings can be settled');
    this.files = files;
    this.giveUp = giveUp;
  }
}
