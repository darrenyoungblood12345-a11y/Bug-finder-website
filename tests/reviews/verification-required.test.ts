import { describe, expect, it } from 'vitest';
import type { Store } from '../../src/core/ports.ts';
import type { Finding } from '../../src/core/types.ts';
import { observedCommitsSinceResolved, reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { compareReports } from '../../src/reviews/compare.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { C1, C2, C3, cookieResult, eventsOf, testEntry, token, world } from './helpers.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';

const KEY = 'input:/notes:body';
function input(version: string, outcome: 'pass' | 'fail' | 'skipped'): CheckResultV1 {
  const result = cookieResult(outcome);
  result.check = { ...CHECK_INPUT_NOT_LOGGED, version };
  if (result.observations[0]) {
    result.observations[0].key = KEY;
    result.observations[0].evidence = [testEntry({ in_logs: outcome === 'fail' })];
  }
  return result;
}

function scenario() {
  const w = world();
  w.store.putCommitRelation(w.shop.id, C1, C2, 'ahead');
  w.store.putCommitRelation(w.shop.id, C2, C3, 'ahead');
  const store = w.store;
  function run(sha: string, result: CheckResultV1, reconcile = true) {
    w.clock.advance(1000);
    const r = store.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [result.check], idempotencyKey: token(), snapshotId: 'e'.repeat(64), commitRelations: {} });
    store.saveRunResults(r.id, [result]);
    if (reconcile) reconcileCompletedRun(store, r);
    store.updateRun(r.id, { state: 'complete', reconciled: true });
    return r;
  }
  const base = run(C1, input('4', 'fail'));
  const finding = () => store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, KEY)!;
  store.addFindingEvent({ findingId: finding().id, projectId: w.shop.id, runId: base.id, observationId: null, type: 'verified_fixed', detail: 'Historical unsupported verification.' });
  store.updateFinding(finding().id, { status: 'verification_required', resolvedRunId: null });
  store.addFindingEvent({ findingId: finding().id, projectId: w.shop.id, runId: base.id, observationId: null, type: 'verification_withdrawn', detail: 'A prior verification was withdrawn; this is not a new observation.' });
  return { w, store, run, finding, base };
}

const finding = { id: 'finding', lastSeenCommitSha: 'second', status: 'verification_required' } as Finding;

function history(types: Array<[string, string]>) {
  const events = types.map(([type, runId], index) => ({ id: `event-${index}`, findingId: finding.id, projectId: 'project', type, runId, detail: type }));
  return {
    getFinding: () => ({ events }),
    getRunUnscoped: (id: string) => ({ commitSha: id }),
  } as unknown as Store;
}

describe('withdrawn verification', () => {
  it.each(['1', '2', '3'])('keeps verification required after a v%s pass', (version) => {
    const { w, run, finding } = scenario();
    run(C2, input(version, 'pass'));
    expect(finding().status).toBe('verification_required');
    expect(eventsOf(w.store, w.alex.id, finding().id).at(-1)?.type).toBe('not_evaluated');
  });

  it('does not resolve from a v4 pass on the same commit', () => {
    const { w, run, finding } = scenario();
    run(C1, input('4', 'pass'));
    expect(finding().status).toBe('verification_required');
    expect(eventsOf(w.store, w.alex.id, finding().id).at(-1)?.type).toBe('passed_same_commit');
  });

  it('records a skipped check without changing the withdrawn status', () => {
    const { w, run, finding } = scenario();
    run(C2, input('4', 'skipped'));
    expect(finding().status).toBe('verification_required');
    expect(eventsOf(w.store, w.alex.id, finding().id).at(-1)?.type).toBe('not_evaluated');
  });

  it('resolves a withdrawn verification with an eligible v4 descendant', () => {
    const { w, run, finding } = scenario();
    const fix = run(C3, input('4', 'pass'));
    expect(finding().status).toBe('verified_fixed');
    expect(finding().resolvedRunId).toBe(fix.id);
    const event = eventsOf(w.store, w.alex.id, finding().id).at(-1)!;
    expect(event.type).toBe('verified_fixed');
    expect(event.detail).not.toContain('replaces run');
  });

  it('does not call a pairwise pass a fixed finding while verification is required', () => {
    const { store, run, base } = scenario();
    const head = run(C2, input('4', 'pass'), false);
    const compared = compareReports(store, store.getRunReportUnscoped(base.id)!, store.getRunReportUnscoped(head.id)!);
    const item = compared.checks[0]!.observations.find(o => o.key === KEY)!;
    expect(item.findingStatus).toBe('verification_required');
    expect(item.change).toBe('passed_finding_open');
  });

  it('records a newly observed violation without falsely reopening a resolved finding', () => {
    const { w, run, finding } = scenario();
    run(C2, input('2', 'fail'));
    expect(finding().status).toBe('open');
    expect(finding().lastSeenCommitSha).toBe(C2);
    const events = eventsOf(w.store, w.alex.id, finding().id);
    expect(events.at(-1)?.type).toBe('observed_again');
    expect(events.some(e => e.type === 'reopened')).toBe(false);
  });

  it('uses a later resolution as the new observation boundary', () => {
    const store = history([['opened', 'first'], ['verified_fixed', 'old-fix'], ['verification_withdrawn', 'old-fix'], ['verified_fixed', 'new-fix'], ['reopened', 'second']]);
    expect(observedCommitsSinceResolved(store, 'user', finding)).toEqual(['second']);
  });

  it('includes observations preceding the withdrawn resolution when seeking commit relations', () => {
    const store = history([['opened', 'first'], ['observed_again', 'second'], ['verified_fixed', 'fix'], ['verification_withdrawn', 'fix']]);
    expect(observedCommitsSinceResolved(store, 'user', finding)).toEqual(['first', 'second']);
  });
});
