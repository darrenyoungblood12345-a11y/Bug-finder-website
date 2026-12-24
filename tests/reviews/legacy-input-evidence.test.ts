import { describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { evidenceReader, projectFinding, relationLookup } from '../../src/reviews/ledger.ts';
import { reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { C1, C2, C3, cookieResult, eventsOf, scriptedLab, service, testEntry, token, world } from './helpers.ts';

const BODY = 'input:/notes:body';
const TITLE = 'input:/notes:title';
/** Why a satisfied field of an earlier version is no evidence: each had a weakness of its own. */
const UNPROVEN: Record<string, string> = {
  1: 'version 1 of this check could report that without having read all of the output',
  2: 'version 2 of this check could report that after a sign-in that the app had not completed',
  3: 'version 3 of this check could report that for test entries that the app had rejected',
};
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
  it.each(['1', '2', '3', '4'])('labels both comparison sides for a v%s pass without observations', (version) => {
    const { w, reviews, run } = setup();
    const result = input(version, 'pass', BODY);
    result.observations = [];
    const base = run(C1, result);
    const head = run(C2, result);
    const comparison = reviews.compareRuns(w.alex.id, base.id, head.id)!.checks[0]!;
    expect(comparison.observations).toEqual([]);
    expect(comparison.base!.reliability).toBe(version === '4' ? 'normal' : 'unreliable_legacy_pass');
    expect(comparison.head!.reliabilityWarning).toEqual(version === '4' ? null : expect.stringContaining('satisfied'));
  });

  it.each(['1', '2', '3', '4'])('labels comparison evidence reliability for v%s mixed results', (version) => {
    const { w, reviews, run } = setup();
    const base = run(C1, mixed(version));
    const head = run(C2, mixed(version));
    const comparison = reviews.compareRuns(w.alex.id, base.id, head.id)!.checks[0]!;
    const legacy = version !== '4';
    expect(comparison.base!.reliability).toBe(legacy ? 'unreliable_legacy_negative_evidence' : 'normal');
    expect(comparison.head!.reliabilityWarning).toEqual(legacy ? expect.stringMatching(/satisfied|negative/i) : null);
    expect(comparison.observations.find(o => o.key === BODY)!.base!.reliable).toBe(!legacy);
    expect(comparison.observations.find(o => o.key === TITLE)!.head!.reliable).toBe(true);
    expect(comparison.head!.outcome).toBe('fail');
  });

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

  it.each(['1', '2', '3'])('does not use v%s satisfied observations in passing or mixed results', (version) => {
    const { w, reviews, run } = setup();
    const base = run(C1, input(version, 'fail', BODY));
    const head = run(C2, input(version, 'pass', BODY));
    const mixedHead = run(C3, mixed(version));
    const finding = w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!;
    expect(finding).toMatchObject({ status: 'open', resolvedRunId: null });
    expect(eventsOf(w.store, w.alex.id, finding.id).filter((e) => e.runId !== base.id)).toEqual([head, mixedHead].map((r) =>
      expect.objectContaining({ type: 'not_evaluated', runId: r.id, detail: expect.stringContaining(UNPROVEN[version]!) })));
    expect(reviews.compareRuns(w.alex.id, base.id, head.id)!.checks[0]!.observations.find(o => o.key === BODY)!.change).toBe('not_evaluated');
    expect(reviews.compareRuns(w.alex.id, base.id, mixedHead.id)!.checks[0]!.observations.find(o => o.key === BODY)!.change).toBe('not_evaluated');
    expect(w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, TITLE)!.status).toBe('open');
  });

  it('regression: a v3 satisfied field resolves nothing, and a v3 sign-in password still does', () => {
    const { w, reviews, run } = setup();
    const both = (outcome: 'pass' | 'fail') => {
      const result = input('3', outcome, BODY);
      result.observations.push({ ...input('3', outcome, 'sign-in-password').observations[0]!, evidence: [] });
      return result;
    };
    const base = run(C1, both('fail'));
    const head = run(C2, both('pass'));
    const now = (key: string) => w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, key)!;
    expect(now(BODY)).toMatchObject({ status: 'open', resolvedRunId: null });
    expect(now('sign-in-password')).toMatchObject({ status: 'verified_fixed', resolvedRunId: head.id });
    const compared = reviews.compareRuns(w.alex.id, base.id, head.id)!.checks[0]!;
    const item = (key: string) => compared.observations.find((o) => o.key === key)!;
    expect(item(BODY)).toMatchObject({ change: 'not_evaluated', head: { reliable: false } });
    expect(item('sign-in-password')).toMatchObject({ change: 'fixed', head: { reliable: true } });
    // Version 3 confirmed the sign-in: what was wrong with versions 1 and 2 is not said of it.
    expect(compared.head!.reliabilityWarning).toContain('could count an entry that the app had rejected');
    expect(compared.head!.reliabilityWarning).not.toContain('sign-in redirect');
  });

  it('does not let an earlier-imported v1 mixed result resolve a later-imported failure', () => {
    const { w, run } = setup();
    run(C2, mixed('1'));
    run(C1, input('1', 'fail', BODY));
    const finding = w.store.findFinding(w.shop.id, CHECK_INPUT_NOT_LOGGED.id, BODY)!;
    expect(finding.status).toBe('open');
    expect(finding.resolvedRunId).toBeNull();
    const fix = run(C3, input('4', 'pass', BODY));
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

  it('does not let another assertion pass without an observation resolve its finding', () => {
    const { w, run } = setup();
    const failure = cookieResult('fail');
    const pass = cookieResult('pass');
    pass.observations = [];
    run(C1, failure);
    run(C2, pass);
    expect(w.store.findFinding(w.shop.id, failure.check.id, failure.observations[0]!.key)!.status).toBe('open');
  });
});
