import { describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { evidenceReader, projectFinding, relationLookup } from '../../src/reviews/ledger.ts';
import { reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { C1, C2, C3, cookieResult, eventsOf, scriptedLab, service, testEntry, token, world } from './helpers.ts';

const BODY = 'input:/notes:body';
const TITLE = 'input:/notes:title';
const ref = (version: string) => ({ ...CHECK_INPUT_NOT_LOGGED, version });
function input(version: string, outcome: 'pass' | 'fail', key: string): CheckResultV1 {
  const result = cookieResult(outcome);
  result.check = ref(version);
  result.observations[0]!.key = key;
  result.observations[0]!.evidence = [testEntry({ in_logs: outcome === 'fail' })];
  return result;
}
function mixed(version: string): CheckResultV1 {
  const result = input(version, 'fail', TITLE);
  result.observations.push(input(version, 'pass', BODY).observations[0]!);
  return result;
}
function setup() {
  const w = world();
  const reviews = service(w, scriptedLab());
  w.store.putCommitRelation(w.shop.id, C1, C2, 'ahead');
  w.store.putCommitRelation(w.shop.id, C2, C3, 'ahead');
  function run(sha: string, result: CheckResultV1) {
    w.clock.advance(1000);
    const r = w.store.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [result.check], idempotencyKey: token(), snapshotId: 'e'.repeat(64), commitRelations: {} });
    w.store.saveRunResults(r.id, [result]);
    reconcileCompletedRun(w.store, r);
    w.store.updateRun(r.id, { state: 'complete', reconciled: true });
    return r;
  }
  return { w, reviews, run };
}

describe('legacy input evidence', () => {
  it('does not use a v1 mixed failure as a fix in reconciliation, projection, or comparison', () => {
    const { w, reviews, run } = setup();
    const base = run(C1, input('1', 'fail', BODY));
    const head = run(C2, mixed('1'));
    const finding = w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!;
    expect(finding.status).toBe('open');
    expect(finding.resolvedRunId).toBeNull();
    expect(eventsOf(w.store, w.alex.id, finding.id).map(e => e.type)).not.toContain('verified_fixed');
    const projection = projectFinding(w.store, evidenceReader(w.store, w.shop.id), finding, relationLookup(w.store, w.shop.id));
    expect(projection.resolved).toBe(false);
    expect(projection.candidates).toHaveLength(0);
    expect(reviews.compareRuns(w.alex.id, base.id, head.id)!.checks[0]!.observations.find(o => o.key === BODY)!.change).toBe('not_evaluated');
    expect(w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, TITLE)!.status).toBe('open');
  });

  it('does not call a violation new when the v1 base has unsafe satisfied evidence', () => {
    const { reviews, run } = setup();
    const base = run(C1, mixed('1'));
    const head = run(C2, input('1', 'fail', BODY));
    expect(reviews.compareRuns(base.userId, base.id, head.id)!.checks[0]!.observations.find(o => o.key === BODY)!.change).toBe('not_evaluated');
  });

  it('does not use a v1 pass as a fix either: it could miss output that was cut off', () => {
    const { w, reviews, run } = setup();
    const base = run(C1, input('1', 'fail', BODY));
    const head = run(C2, input('1', 'pass', BODY));
    const finding = w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!;
    expect(finding).toMatchObject({ status: 'open', resolvedRunId: null });
    expect(eventsOf(w.store, w.alex.id, finding.id).at(-1)).toMatchObject({ type: 'not_evaluated', detail: expect.stringContaining('without having read all of the output') });
    expect(reviews.compareRuns(w.alex.id, base.id, head.id)!.checks[0]!.observations.find(o => o.key === BODY)!.change).toBe('not_evaluated');
  });

  it('continues to trust v2 mixed results for the satisfied field and the violated field', () => {
    const { w, reviews, run } = setup();
    const base = run(C1, input('2', 'fail', BODY));
    const head = run(C2, mixed('2'));
    expect(w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!.resolvedRunId).toBe(head.id);
    expect(w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, TITLE)!.status).toBe('open');
    expect(reviews.compareRuns(w.alex.id, base.id, head.id)!.checks[0]!.observations.find(o => o.key === BODY)!.change).toBe('fixed');
  });

  it('does not let an earlier-imported v1 mixed result resolve a later-imported failure', () => {
    const { w, run } = setup();
    run(C2, mixed('1'));
    run(C1, input('1', 'fail', BODY));
    const finding = w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!;
    expect(finding.status).toBe('open');
    expect(finding.resolvedRunId).toBeNull();
    const fix = run(C3, input('2', 'pass', BODY));
    expect(w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!.resolvedRunId).toBe(fix.id);
  });

  it('leaves other v1 assertion checks unchanged', () => {
    const { w, run } = setup();
    const failure = cookieResult('fail');
    const head = cookieResult('fail', { otherKeyViolated: true });
    head.observations.push(cookieResult('pass').observations[0]!);
    run(C1, failure);
    const fix = run(C2, head);
    expect(w.store.findFinding(w.shop.id, failure.check.id, failure.observations[0]!.key)!.resolvedRunId).toBe(fix.id);
  });
});
