import { describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import type { Run } from '../../src/core/types.ts';
import { observedCommitsSinceResolved, reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { C1, C2, C3, cookieResult, eventsOf, testEntry, token, world } from './helpers.ts';

const KEY = 'input:/notes:body';
function result(version: string, outcome: 'pass' | 'fail'): CheckResultV1 {
  const r = cookieResult(outcome);
  r.check = { ...CHECK_INPUT_NOT_LOGGED, version };
  r.observations[0]!.key = KEY;
  r.observations[0]!.evidence = [testEntry({ in_logs: outcome === 'fail' })];
  return r;
}
function setup() {
  const w = world();
  const s = w.store;
  s.putCommitRelation(w.shop.id, C1, C2, 'ahead');
  s.putCommitRelation(w.shop.id, C2, C3, 'ahead');
  function create(sha: string, results: CheckResultV1[]): Run {
    w.clock.advance(1000);
    const r = s.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: results.map(x => x.check), idempotencyKey: token(), snapshotId: 'e'.repeat(64), commitRelations: {} });
    s.saveRunResults(r.id, results);
    return r;
  }
  function finish(r: Run) {
    reconcileCompletedRun(s, r);
    s.updateRun(r.id, { state: 'complete', reconciled: true });
  }
  const finding = () => s.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, KEY)!;
  const events = () => eventsOf(s, w.alex.id, finding().id);
  return { w, s, create, finish, finding, events };
}

describe('withdrawal reconciliation ordering', () => {
  it('keeps verification required when an older in-flight violation arrives', () => {
    const h = setup();
    const old = h.create(C1, [result('2', 'fail')]);
    const recent = h.create(C2, [result('4', 'fail')]);
    h.finish(recent);
    const legacy = h.s.addFindingEvent({ findingId: h.finding().id, projectId: h.w.shop.id, runId: recent.id, observationId: null, type: 'verified_fixed', detail: 'Legacy verification.' });
    h.s.updateFinding(h.finding().id, { status: 'verification_required', resolvedRunId: null });
    h.s.addFindingEvent({ findingId: h.finding().id, projectId: h.w.shop.id, runId: recent.id, observationId: null, type: 'verification_withdrawn', detail: `Audit withdrawal of verification event ${legacy.id}: historical correction.` });
    h.finish(old);
    expect(h.finding().status).toBe('verification_required');
    expect(h.finding().lastSeenRunId).toBe(recent.id);
    expect(h.events().map(e => e.type)).toEqual(['opened', 'verified_fixed', 'verification_withdrawn', 'observed_again']);
    expect(h.events().at(-1)!.detail).toContain('earlier observation');
  });

  it('keeps a later valid resolution as the observation boundary when an older event is withdrawn', () => {
    const h = setup();
    const base = h.create(C1, [result('2', 'fail')]);
    h.finish(base);
    const legacy = h.s.addFindingEvent({ findingId: h.finding().id, projectId: h.w.shop.id, runId: base.id, observationId: null, type: 'verified_fixed', detail: 'Legacy verification.' });
    const middle = h.create(C2, [result('4', 'fail')]);
    h.finish(middle);
    const fix = h.create(C3, [result('4', 'pass')]);
    h.finish(fix);
    h.s.addFindingEvent({ findingId: h.finding().id, projectId: h.w.shop.id, runId: base.id, observationId: null, type: 'verification_withdrawn', detail: `Audit withdrawal of verification event ${legacy.id}: historical correction.` });
    expect(observedCommitsSinceResolved(h.s, h.w.alex.id, h.finding())).toEqual([C2]);
  });

  it('does not duplicate a current v4 resolver when a withdrawal targets an older legacy event in the same run', () => {
    const h = setup();
    const base = h.create(C1, [result('2', 'fail')]);
    h.finish(base);
    const fix = h.create(C2, [result('2', 'pass'), result('4', 'pass')]);
    h.finish(fix);
    const valid = h.events().find(e => e.type === 'verified_fixed')!;
    // Simulate historical ordering: an older legacy event, then the current v4 event,
    // followed by the audit's targeted correction of the legacy event.
    const legacy = h.s.addFindingEvent({ findingId: h.finding().id, projectId: h.w.shop.id, runId: fix.id, observationId: null, type: 'verified_fixed', detail: 'Legacy verification.' });
    const current = h.s.addFindingEvent({ findingId: h.finding().id, projectId: h.w.shop.id, runId: fix.id, observationId: valid.observationId, type: 'verified_fixed', detail: valid.detail });
    h.s.addFindingEvent({ findingId: h.finding().id, projectId: h.w.shop.id, runId: fix.id, observationId: null, type: 'verification_withdrawn', detail: `Audit withdrawal of verification event ${legacy.id}: historical correction.` });
    const next = h.create(C3, [result('2', 'pass')]);
    h.finish(next);
    expect(h.finding().resolvedRunId).toBe(fix.id);
    expect(h.events().filter(e => e.type === 'verified_fixed').map(e => e.id)).toEqual([valid.id, legacy.id, current.id]);
  });
});
