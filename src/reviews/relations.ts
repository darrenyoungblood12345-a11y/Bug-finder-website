import type { GitHubProvider, RepoRef, Store } from '../core/ports.ts';
import type { CommitRelation, Run } from '../core/types.ts';
import { evidenceReader, observationPath, project, relationLookup, speaksFor } from './ledger.ts';

/** GitHub comparisons asked for at most, before one run is reconciled. The rest wait for a later run. */
export const MAX_RELATION_FETCHES = 60;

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
 * GitHub could not give stays unknown and is asked again the next time it is needed, so a
 * transient failure never settles a question for good.
 */
export function createRelationResolver(deps: { store: Store; github: GitHubProvider; logger: Logger }) {
  const { store, github, logger } = deps;

  /** Asks GitHub how `head` relates to `base`, stores a confirmed answer, and returns it. */
  async function fetchRelation(userId: string, projectId: string, repo: RepoRef, base: string, head: string): Promise<CommitRelation> {
    try {
      const relation = await github.compareCommits(userId, repo, base, head);
      store.putCommitRelation(projectId, base, head, relation);
      return relation;
    } catch (err) {
      logger.warn(`reviews: commit comparison failed: ${errorLabel(err)}`);
      return 'unknown';
    }
  }

  /** How `sha` relates to each of `others`: stored relations first, GitHub for the rest. */
  async function relationsFor(userId: string, projectId: string, repo: RepoRef, sha: string, others: string[]): Promise<Record<string, CommitRelation>> {
    const entries = await Promise.all(
      others.map(async (other): Promise<[string, CommitRelation]> => {
        const known = store.getCommitRelation(projectId, other, sha);
        if (known !== 'unknown') return [other, known];
        return [other, await fetchRelation(userId, projectId, repo, other, sha)];
      }),
    );
    return Object.fromEntries(entries);
  }

  /**
   * The commit pairs reconciling `run` needs and the store does not know yet: the run's commit
   * against every commit with stored results for its checks, then, for open findings, each
   * commit where the problem was seen against each commit whose result could settle it.
   */
  function missingPairs(run: Run): Array<[string, string]> {
    const reader = evidenceReader(store, { userId: run.userId, projectId: run.projectId });
    const relation = relationLookup(store, run.projectId);
    const own: Array<[string, string]> = [];
    const others: Array<[string, string]> = [];
    const seen = new Set<string>();
    const add = (list: Array<[string, string]>, base: string, head: string) => {
      if (base === head || seen.has(`${base}>${head}`) || seen.has(`${head}>${base}`)) return;
      seen.add(`${base}>${head}`);
      if (relation(base, head) === 'unknown') list.push([base, head]);
    };
    const checkIds = [...new Set(run.checksRequested.map((c) => c.id))];
    for (const checkId of checkIds) {
      const samples = reader.samples(checkId);
      for (const s of samples) add(own, s.run.commitSha, run.commitSha);
      for (const finding of store.listFindingsForProject(run.projectId)) {
        if (finding.checkId !== checkId || finding.status !== 'open') continue;
        const projection = project(samples, finding.key, relation);
        for (const [i, problem] of projection.problems.entries()) {
          if ((projection.settledBy[i] ?? []).length > 0) continue;
          const path = observationPath(problem.observation);
          for (const q of samples) if (speaksFor(q.result, finding.key, path)) add(others, problem.sample.run.commitSha, q.run.commitSha);
        }
      }
    }
    return [...own, ...others].slice(0, MAX_RELATION_FETCHES);
  }

  /**
   * Fetches the relations reconciling `run` will need, before its results are reconciled in a
   * (synchronous) transaction. Never throws: whatever stays unknown keeps findings open.
   */
  async function resolveForRun(run: Run): Promise<void> {
    try {
      const pairs = missingPairs(run);
      if (pairs.length === 0) return;
      const projectRecord = store.getProject(run.userId, run.projectId);
      if (!projectRecord) return;
      const repo = await github.checkRepoAccess(run.userId, projectRecord.repoId);
      if (!repo) return;
      await Promise.all(pairs.map(([base, head]) => fetchRelation(run.userId, run.projectId, repo, base, head)));
    } catch (err) {
      logger.warn(`reviews: could not look up commit relations before reconciling: ${errorLabel(err)}`);
    }
  }

  return { relationsFor, resolveForRun };
}
