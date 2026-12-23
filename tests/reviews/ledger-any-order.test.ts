import { describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { Finding, FindingEvent, Run } from '../../src/core/types.ts';
import type { CheckRef, CheckResultV1 } from '../../src/lab/contract.ts';
import { reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { COOKIE, COOKIE_KEY, SOURCE, SOURCE_KEY, cookieResult, eventsOf, sourceResult, testEntry, token, world } from './helpers.ts';

/*
 * The same runs, created in the same order, are imported in every possible order. Whatever
 * the order, the finding ends with the same status, resolving run and last-seen run, and its
 * history names the resolving run the finding points at.
 */

const shaOf = (name: string): string => Buffer.from(name.padEnd(20, '.')).toString('hex').slice(0, 40);

interface Plan {
  check: CheckRef;
  key: string;
  /** Pairs [ancestor, descendant]. */
  history: Array<[string, string]>;
  /** In creation order: a name for the run, its commit, and its result. */
  runs: Array<{ name: string; commit: string; result: CheckResultV1 }>;
}

function harness(plan: Plan) {
  const w = world();
  for (const [base, head] of plan.history) w.store.putCommitRelation(w.shop.id, shaOf(base), shaOf(head), 'ahead');
  const runs = new Map<string, Run>();
  const names = new Map<string, string>();
  for (const { name, commit, result } of plan.runs) {
    w.clock.advance(1000);
    const run = w.store.createRun({
      projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: shaOf(commit), commitSummary: 'x', commitCommittedAt: null,
      checksRequested: [result.check], idempotencyKey: `rv_any_order_${token()}`, snapshotId: 'e'.repeat(64), commitRelations: {},
    });
    runs.set(name, run);
    names.set(run.id, name);
  }
  const finding = (): Finding => w.store.findFinding(w.shop.id, plan.check.id, plan.key)!;
  return {
    w,
    finding,
    runs,
    events: (): FindingEvent[] => eventsOf(w.store, w.alex.id, finding().id),
    nameOf: (runId: string | null): string | null => (runId === null ? null : names.get(runId)!),
    complete(name: string): void {
      const run = runs.get(name)!;
      w.clock.advance(1000);
      w.store.transaction(() => {
        w.store.saveRunResults(run.id, [plan.runs.find((r) => r.name === name)!.result]);
        reconcileCompletedRun(w.store, w.store.getRunUnscoped(run.id)!);
        w.store.updateRun(run.id, { state: 'complete', reconciled: true, finishedAt: w.clock.now().toISOString() });
      });
    },
  };
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

/** The run the history says resolves the finding now: null after a reopening, or if never resolved. */
function resolverInHistory(events: FindingEvent[]): string | null {
  const last = events.filter((e) => ['verified_fixed', 'no_longer_flagged', 'reopened'].includes(e.type)).at(-1);
  return !last || last.type === 'reopened' ? null : last.runId;
}

function expectSameEnd(plan: Plan, expected: { status: Finding['status']; resolver: string | null; lastSeen: string }): void {
  for (const order of permutations(plan.runs.map((r) => r.name))) {
    const h = harness(plan);
    for (const name of order) {
      h.complete(name);
      if (!h.finding()) continue;
      expect(resolverInHistory(h.events()), `history after ${name} in ${order.join(' ')}`).toBe(h.finding().resolvedRunId);
    }
    const f = h.finding();
    expect({ status: f.status, resolver: h.nameOf(f.resolvedRunId), lastSeen: h.nameOf(f.lastSeenRunId) }, order.join(' ')).toEqual(expected);
    expect(f.lastSeenCommitSha).toBe(h.runs.get(expected.lastSeen)!.commitSha);
  }
}

const LINE: Array<[string, string]> = [['A', 'B'], ['B', 'C'], ['C', 'D'], ['D', 'E']];

function input(status: 'pass' | 'fail', key: string, also: CheckResultV1 | null = null): CheckResultV1 {
  const result = cookieResult(status);
  result.check = { ...CHECK_INPUT_NOT_LOGGED };
  result.observations[0]!.key = key;
  result.observations[0]!.evidence = [testEntry({ in_logs: status === 'fail' })];
  if (also) result.observations.push(...also.observations);
  return result;
}

const reviewed = (unreviewed: string[] | null): CheckResultV1 => ({
  ...sourceResult('nothing_flagged'),
  ...(unreviewed ? { coverage: { complete: unreviewed.length === 0, unreviewed_paths: unreviewed, indeterminate: false } } : {}),
});

describe('the same runs imported in any order end in the same state with a history that agrees', () => {
  const cookies = (runs: Array<[commit: string, outcome: 'pass' | 'fail' | 'skipped']>): Plan => ({
    check: COOKIE,
    key: COOKIE_KEY,
    history: LINE,
    runs: runs.map(([commit, outcome]) => ({ name: commit, commit, result: cookieResult(outcome) })),
  });

  it('a regression between two passes: the pass after it resolves the finding', () => {
    expectSameEnd(cookies([['A', 'fail'], ['B', 'pass'], ['C', 'fail'], ['D', 'pass'], ['E', 'pass']]), { status: 'verified_fixed', resolver: 'D', lastSeen: 'C' });
  });

  it('a failure on the newest commit keeps it open', () => {
    expectSameEnd(cookies([['A', 'fail'], ['B', 'pass'], ['D', 'pass'], ['E', 'fail']]), { status: 'open', resolver: null, lastSeen: 'E' });
  });

  it('a failure on a branch the passes do not descend from keeps it open', () => {
    const plan = cookies([['A', 'fail'], ['B', 'pass'], ['X', 'fail'], ['C', 'pass']]);
    expectSameEnd({ ...plan, history: [...LINE, ['A', 'X']] }, { status: 'open', resolver: null, lastSeen: 'X' });
  });

  it('source reviews: only one that read the flagged file resolves it', () => {
    expectSameEnd(
      {
        check: SOURCE,
        key: SOURCE_KEY,
        history: LINE,
        runs: [
          { name: 'A', commit: 'A', result: sourceResult('flagged') },
          { name: 'no coverage', commit: 'B', result: reviewed(null) },
          { name: 'file left out', commit: 'C', result: reviewed(['server.js']) },
          { name: 'D', commit: 'D', result: reviewed(['big.js']) },
        ],
      },
      { status: 'no_longer_flagged', resolver: 'D', lastSeen: 'A' },
    );
  });

  it('input fields: only a run that reported the field itself resolves it', () => {
    const body = 'input:/notes:body';
    const title = 'input:/notes:title';
    expectSameEnd(
      {
        check: CHECK_INPUT_NOT_LOGGED,
        key: body,
        history: LINE,
        runs: [
          { name: 'A', commit: 'A', result: input('fail', body) },
          { name: 'other field passed', commit: 'B', result: input('pass', title) },
          { name: 'other field failed', commit: 'C', result: input('fail', title) },
          { name: 'D', commit: 'D', result: input('fail', title, input('pass', body)) },
        ],
      },
      { status: 'verified_fixed', resolver: 'D', lastSeen: 'A' },
    );
  });
});

describe('a run that carries two versions of the same check', () => {
  it('settles a finding opened by the second result with a fix that is already stored', () => {
    const { store, shop, alex, clock } = world();
    store.putCommitRelation(shop.id, shaOf('A'), shaOf('B'), 'ahead');
    const versions = ['1', '2'].map((version) => ({ ...CHECK_INPUT_NOT_LOGGED, version }));
    const importRun = (commit: string, results: CheckResultV1[]): Run => {
      clock.advance(1000);
      const run = store.createRun({
        projectId: shop.id, userId: alex.id, mode: 'fixture', commitSha: shaOf(commit), commitSummary: 'x', commitCommittedAt: null,
        checksRequested: results.map((r) => r.check), idempotencyKey: `rv_two_versions_${token()}`, snapshotId: 'e'.repeat(64), commitRelations: {},
      });
      store.saveRunResults(run.id, results);
      reconcileCompletedRun(store, run);
      return store.updateRun(run.id, { state: 'complete', reconciled: true });
    };
    const body = 'input:/notes:body';
    const fix = importRun('B', [{ ...input('pass', body), check: versions[1]! }]);
    importRun('A', [{ ...input('pass', 'input:/notes:title'), check: versions[0]! }, { ...input('fail', body), check: versions[1]! }]);
    expect(store.findFinding(shop.id, CHECK_INPUT_NOT_LOGGED.id, body)).toMatchObject({ status: 'verified_fixed', resolvedRunId: fix.id });
  });
});

describe('a late observation that changes the resolving run is recorded against the new one', () => {
  const plan: Plan = {
    check: COOKIE,
    key: COOKIE_KEY,
    history: LINE,
    runs: (['A', 'B', 'C', 'D'] as const).map((commit) => ({ name: commit, commit, result: cookieResult(commit === 'A' || commit === 'C' ? 'fail' : 'pass') })),
  };

  it('records the late failure and then the run that resolves the finding instead', () => {
    const h = harness(plan);
    for (const name of ['A', 'B', 'D']) h.complete(name);
    expect(h.nameOf(h.finding().resolvedRunId)).toBe('B');
    h.complete('C');
    expect(h.finding().status).toBe('verified_fixed');
    expect(h.nameOf(h.finding().resolvedRunId)).toBe('D');
    expect(h.events().map((e) => [e.type, h.nameOf(e.runId)])).toEqual([
      ['opened', 'A'],
      ['verified_fixed', 'B'],
      ['observed_again', 'C'],
      ['verified_fixed', 'D'],
    ]);
    const last = h.events().at(-1)!;
    expect(last.detail).toContain(`replaces run ${h.runs.get('B')!.id}`);
    const passed = h.w.store.getRunReportUnscoped(h.runs.get('D')!.id)!.checks[0]!.observations[0]!;
    expect(last.observationId).toBe(passed.id);
  });

  it('does the same for a source suspicion', () => {
    const h = harness({ ...plan, check: SOURCE, key: SOURCE_KEY, runs: plan.runs.map((r) => ({ ...r, result: r.commit === 'A' || r.commit === 'C' ? sourceResult('flagged') : reviewed([]) })) });
    for (const name of ['A', 'B', 'D', 'C']) h.complete(name);
    expect(h.events().map((e) => [e.type, h.nameOf(e.runId)])).toEqual([
      ['opened', 'A'],
      ['no_longer_flagged', 'B'],
      ['observed_again', 'C'],
      ['no_longer_flagged', 'D'],
    ]);
  });

  it('adds the missing event when a run moved earlier without one, once', () => {
    const h = harness({ ...plan, runs: [...plan.runs, ...['later', 'last'].map((name) => ({ name, commit: 'E', result: cookieResult('skipped') }))] });
    for (const name of ['A', 'B']) h.complete(name);
    // As stored by earlier versions: the pointer names D, the history still names B.
    h.w.store.saveRunResults(h.runs.get('C')!.id, [cookieResult('fail')]);
    h.w.store.saveRunResults(h.runs.get('D')!.id, [cookieResult('pass')]);
    for (const name of ['C', 'D']) h.w.store.updateRun(h.runs.get(name)!.id, { state: 'complete', reconciled: true });
    h.w.store.updateFinding(h.finding().id, { resolvedRunId: h.runs.get('D')!.id });
    h.complete('later');
    h.complete('last');
    expect(h.events().map((e) => [e.type, h.nameOf(e.runId)])).toEqual([
      ['opened', 'A'],
      ['verified_fixed', 'B'],
      ['verified_fixed', 'D'],
    ]);
  });
});
