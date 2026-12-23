import { describe, expect, it } from 'vitest';
import { reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { createRelationResolver } from '../../src/reviews/relations.ts';
import { C1, C2, C3, COOKIE, COOKIE_KEY, cookieResult, quietLogger, token, world } from './helpers.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';

describe('relation discovery for finding history anchors', () => {
  it.each(['ahead', 'unknown', 'diverged'] as const)('uses a %s relation from a missing first observation anchor to a stored candidate', async (answer) => {
    const w = world();
    const create = (sha: string, result: CheckResultV1, reconcile: boolean) => {
      w.clock.advance(1000);
      const run = w.store.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [COOKIE], idempotencyKey: token(), snapshotId: 'e'.repeat(64), commitRelations: {} });
      w.store.saveRunResults(run.id, [result]);
      if (reconcile) reconcileCompletedRun(w.store, run);
      w.store.updateRun(run.id, { state: 'complete', reconciled: true });
      return run;
    };
    create(C1, cookieResult('fail'), true);
    const candidate = create(C3, cookieResult('pass'), false);
    const current = create(C2, cookieResult('skipped'), false);
    // Simulate a truncated imported observation history, retaining the finding and event.
    const observations = w.store.listItemObservations.bind(w.store);
    w.store.listItemObservations = (...args) => observations(...args).filter(o => o.key !== COOKIE_KEY || o.status !== 'violated');
    w.store.putCommitRelation(w.shop.id, C1, C2, 'diverged');
    w.github.relationOverrides.set(`${C3}>${C2}`, 'unknown');
    w.github.relationOverrides.set(`${C1}>${C3}`, answer);
    const asked: string[] = [];
    const compare = w.github.compareCommits.bind(w.github);
    w.github.compareCommits = async (user, repo, base, head) => {
      asked.push(`${base}>${head}`);
      return compare(user, repo, base, head);
    };
    const resolver = createRelationResolver({ store: w.store, github: w.github, logger: quietLogger });
    await resolver.reconcileWithRelations(current, () => reconcileCompletedRun(w.store, current));
    expect(asked).toContain(`${C1}>${C3}`);
    expect(w.store.findFinding(w.shop.id, COOKIE.id, COOKIE_KEY)?.resolvedRunId).toBe(answer === 'ahead' ? candidate.id : null);
  });

  it('fetches a missing observed-again event anchor even when the first observation is intact', async () => {
    const w = world();
    const create = (sha: string, result: CheckResultV1, reconcile = false) => {
      w.clock.advance(1000);
      const run = w.store.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [COOKIE], idempotencyKey: token(), snapshotId: 'e'.repeat(64), commitRelations: {} });
      w.store.saveRunResults(run.id, [result]);
      if (reconcile) reconcileCompletedRun(w.store, run);
      w.store.updateRun(run.id, { state: 'complete', reconciled: true });
      return run;
    };
    create(C1, cookieResult('fail'), true);
    const laterProblem = create(C2, cookieResult('skipped'));
    const candidate = create(C3, cookieResult('pass'));
    const finding = w.store.findFinding(w.shop.id, COOKIE.id, COOKIE_KEY)!;
    w.store.addFindingEvent({ findingId: finding.id, projectId: w.shop.id, runId: laterProblem.id, observationId: null, type: 'observed_again', detail: 'Imported observation with missing detail.' });
    w.store.putCommitRelation(w.shop.id, C1, C3, 'ahead');
    const asked: string[] = [];
    const compare = w.github.compareCommits.bind(w.github);
    w.github.compareCommits = async (user, repo, base, head) => {
      asked.push(`${base}>${head}`);
      return compare(user, repo, base, head);
    };
    const resolver = createRelationResolver({ store: w.store, github: w.github, logger: quietLogger });
    await resolver.reconcileWithRelations(laterProblem, () => reconcileCompletedRun(w.store, laterProblem));
    expect(asked).toContain(`${C2}>${C3}`);
    expect(w.store.findFinding(w.shop.id, COOKIE.id, COOKIE_KEY)?.resolvedRunId).toBe(candidate.id);
  });

  it('never uses a different project’s event run as an ancestry anchor or verifies from it', async () => {
    const w = world();
    const makeRun = (projectId: string, userId: string, sha: string) => {
      w.clock.advance(1000);
      return w.store.createRun({ projectId, userId, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [COOKIE], idempotencyKey: token(), snapshotId: 'e'.repeat(64), commitRelations: {} });
    };
    const first = makeRun(w.shop.id, w.alex.id, C1);
    w.store.saveRunResults(first.id, [cookieResult('fail')]);
    reconcileCompletedRun(w.store, first);
    w.store.updateRun(first.id, { state: 'complete', reconciled: true });
    const foreignSha = 'f'.repeat(40);
    const foreign = makeRun(w.blakeShop.id, w.blake.id, foreignSha);
    const finding = w.store.findFinding(w.shop.id, COOKIE.id, COOKIE_KEY)!;
    const getFinding = w.store.getFinding.bind(w.store);
    w.store.getFinding = (userId, id) => {
      const history = getFinding(userId, id);
      if (!history || id !== finding.id) return history;
      return { ...history, events: [...history.events, { ...history.events[0]!, runId: foreign.id, type: 'observed_again' }] };
    };
    const candidate = makeRun(w.shop.id, w.alex.id, C3);
    w.store.saveRunResults(candidate.id, [cookieResult('pass')]);
    w.store.updateRun(candidate.id, { state: 'complete', reconciled: true });
    const asked: string[] = [];
    const compare = w.github.compareCommits.bind(w.github);
    w.github.compareCommits = async (user, repo, base, head) => {
      asked.push(`${base}>${head}`);
      return compare(user, repo, base, head);
    };
    await createRelationResolver({ store: w.store, github: w.github, logger: quietLogger })
      .reconcileWithRelations(candidate, () => reconcileCompletedRun(w.store, candidate));
    expect(asked.every(pair => !pair.includes(foreignSha))).toBe(true);
    expect(w.store.findFinding(w.shop.id, COOKIE.id, COOKIE_KEY)?.resolvedRunId).toBeNull();
  });
});
