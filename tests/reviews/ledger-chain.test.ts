import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CommitRelation, Finding, Run } from '../../src/core/types.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { relationGraph } from '../../src/reviews/ledger.ts';
import { reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { createRelationResolver } from '../../src/reviews/relations.ts';
import { COOKIE, COOKIE_KEY, cookieResult, eventsOf, quietLogger, scriptedLab, service, token, world } from './helpers.ts';
import type { World } from './helpers.ts';

/*
 * "Is an ancestor of" is transitive: a commit proven to descend from q, which is proven to
 * descend from p, descends from p. The ledger chains confirmed relations, so a finding seen on
 * any number of commits of one line of history can be resolved, and the GitHub questions a
 * run asks do not grow with that number. Only confirmed ancestry is chained.
 */

const shaOf = (name: string): string => createHash('sha1').update(name).digest('hex');

/** A straight history of commits, and a GitHub that answers truthfully about it and counts questions. */
function linear(w: World, count: number, prefix: string) {
  const shas = Array.from({ length: count }, (_, i) => shaOf(`${prefix}-${i}`));
  const at = new Map(shas.map((sha, i) => [sha, i]));
  const asked = { count: 0 };
  w.github.getCommit = async (_userId, _repo, sha) => (at.has(sha) ? { sha, summary: 'x', authorName: 'a', committedAt: '2026-12-01T00:00:00Z' } : null);
  w.github.compareCommits = async (_userId, _repo, base, head): Promise<CommitRelation> => {
    asked.count += 1;
    const b = at.get(base);
    const h = at.get(head);
    if (b === undefined || h === undefined) return 'unknown';
    return h > b ? 'ahead' : h < b ? 'behind' : 'identical';
  };
  return { shas, asked };
}

function cookieFinding(w: World): Finding | null {
  return w.store.findFinding(w.shop.id, COOKIE.id, COOKIE_KEY);
}

/** Fails on `fails` commits, then passes on `passes` more, each reviewed through the service. */
async function failThenPass(fails: number, passes: number) {
  const w = world();
  const lab = scriptedLab();
  const reviews = service(w, lab);
  const { shas, asked } = linear(w, fails + passes, `line-${fails}`);
  const perCompletion: number[] = [];
  const runs: Run[] = [];
  for (let i = 0; i < shas.length; i++) {
    w.clock.advance(1000);
    lab.nextScript = { kind: 'status', state: 'queued' };
    const run = (await reviews.startReview(w.alex, w.shop.id, { commitSha: shas[i]!, checks: [COOKIE], requestToken: token() })).run;
    lab.script.set(run.labJobId!, { kind: 'complete', results: [cookieResult(i < fails ? 'fail' : 'pass')] });
    const before = asked.count;
    await reviews.syncRun(w.alex.id, run.id);
    perCompletion.push(asked.count - before);
    runs.push(run);
  }
  return { w, runs, asked, perCompletion };
}

describe('a finding seen failing on many commits of one line of history is resolved by a pass', () => {
  for (const [fails, passes] of [
    [130, 10],
    [300, 20],
  ] as const) {
    it(`${fails} failing commits, then ${passes} passes: verified fixed by the first pass`, async () => {
      const { w, runs, asked, perCompletion } = await failThenPass(fails, passes);
      const f = cookieFinding(w)!;
      expect(f.status).toBe('verified_fixed');
      expect(f.resolvedRunId).toBe(runs[fails]!.id);
      const fixed = eventsOf(w.store, w.alex.id, f.id).filter((e) => e.type === 'verified_fixed');
      expect(fixed).toHaveLength(1);
      expect(fixed[0]!.runId).toBe(runs[fails]!.id);
      // Questions do not grow with the number of failing commits: on one line of history a
      // submission asks one (the previous commit; the chain proves the rest), and a
      // completion needs nothing more.
      expect(Math.max(...perCompletion)).toBe(0);
      expect(asked.count).toBe(runs.length - 1);
    }, 120_000);
  }
});

function harness(w: World = world()) {
  let n = 0;
  return {
    w,
    create(sha: string): Run {
      w.clock.advance(1000);
      n += 1;
      return w.store.createRun({
        projectId: w.shop.id,
        userId: w.alex.id,
        mode: 'fixture',
        commitSha: sha,
        commitSummary: 'x',
        commitCommittedAt: null,
        checksRequested: [COOKIE],
        idempotencyKey: `rv_ledger_chain_${n}_${token()}`,
        snapshotId: 'e'.repeat(64),
        commitRelations: {},
      });
    },
    complete(run: Run, results: CheckResultV1[]): void {
      w.store.transaction(() => {
        w.store.saveRunResults(run.id, results);
        reconcileCompletedRun(w.store, w.store.getRunUnscoped(run.id)!);
        w.store.updateRun(run.id, { state: 'complete', reconciled: true, finishedAt: w.clock.now().toISOString() });
      });
    },
  };
}

describe('300 runs and 60 findings: a final all-pass run resolves every finding', () => {
  it('resolves all 60 through the stored chain, quickly, without asking GitHub what the chain proves', async () => {
    const h = harness();
    const keys = Array.from({ length: 60 }, (_, k) => `item-${k}`);
    const resultOn = (i: number, allPass = false): CheckResultV1 => {
      const base = cookieResult('fail');
      const template = base.observations[0]!;
      const observations = keys.map((key, k) => ({
        ...template,
        key,
        title: `Item ${k}`,
        status: allPass || (i > 0 && (i + k) % 3 === 0) ? ('satisfied' as const) : ('violated' as const),
      }));
      return { ...base, outcome: allPass ? 'pass' : 'fail', observations };
    };
    const { shas, asked } = linear(h.w, 301, 'perf');
    // Each commit with the relations to the 20 before it, as submissions store them.
    h.w.store.transaction(() => {
      for (let i = 0; i < shas.length; i++) for (let j = Math.max(0, i - 20); j < i; j++) h.w.store.putCommitRelation(h.w.shop.id, shas[j]!, shas[i]!, 'ahead');
    });
    h.complete(h.create(shas[0]!), [resultOn(0)]);
    // The rest are stored as finished runs directly; the last one is reconciled the normal way.
    h.w.store.transaction(() => {
      for (let i = 1; i < 300; i++) {
        const run = h.create(shas[i]!);
        h.w.store.saveRunResults(run.id, [resultOn(i)]);
        h.w.store.updateRun(run.id, { state: 'complete', reconciled: true });
      }
    });
    expect(h.w.store.listFindingsForProject(h.w.shop.id).filter((f) => f.status === 'open')).toHaveLength(60);

    const relations = createRelationResolver({ store: h.w.store, github: h.w.github, logger: quietLogger });
    const last = h.create(shas[300]!);
    const started = performance.now();
    await relations.resolveForRun(last);
    h.complete(last, [resultOn(300, true)]);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(1500);
    const findings = h.w.store.listFindingsForProject(h.w.shop.id);
    expect(findings.filter((f) => f.status === 'open')).toHaveLength(0);
    // Runs 1 to 299 were stored without reconciling: a third of the items were already
    // satisfied on the commit before the last one, which descends from every failure too.
    const previous = h.w.store.listRuns(h.w.alex.id, h.w.shop.id, { limit: 1000 }).find((r) => r.commitSha === shas[299])!;
    for (const f of findings) expect([previous.id, last.id]).toContain(f.resolvedRunId);
    expect(findings.filter((f) => f.resolvedRunId === last.id)).toHaveLength(40);
    // Only the run's own commit against the newest commits it was not related to yet.
    expect(asked.count).toBeLessThanOrEqual(30);
  });
});

/** A commit graph: each commit with its parents. Only parent-to-child relations are stored. */
type Dag = Record<string, string[]>;

function ancestors(dag: Dag, name: string, out = new Set<string>()): Set<string> {
  for (const p of dag[name] ?? []) {
    if (!out.has(p)) {
      out.add(p);
      ancestors(dag, p, out);
    }
  }
  return out;
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

/**
 * Imports the runs in every order with only parent-to-child relations stored, so any longer
 * descent is proven by a chain. After each completion the status and the resolving run must
 * match the rule; returns the final resolving commit, the same in every order.
 */
function everyOrderChained(dag: Dag, runs: Array<[string, 'pass' | 'fail']>): string | null {
  const finals = new Set<string>();
  for (const order of permutations(runs.map((_, i) => i))) {
    const h = harness();
    for (const [child, parents] of Object.entries(dag)) for (const p of parents) h.w.store.putCommitRelation(h.w.shop.id, shaOf(p), shaOf(child), 'ahead');
    const created = runs.map(([c]) => h.create(shaOf(c)));
    const done: number[] = [];
    for (const i of order) {
      h.complete(created[i]!, [cookieResult(runs[i]![1])]);
      done.push(i);
      const problems = done.filter((j) => runs[j]![1] === 'fail').map((j) => runs[j]![0]);
      const qualifying = done.filter((j) => runs[j]![1] === 'pass' && problems.length > 0 && problems.every((p) => ancestors(dag, runs[j]![0]).has(p)));
      const want = qualifying.length === 0 ? null : Math.min(...qualifying);
      const f = cookieFinding(h.w);
      if (!f) continue;
      expect(f.status, `order ${order.join(',')}`).toBe(want === null ? 'open' : 'verified_fixed');
      expect(f.resolvedRunId, `order ${order.join(',')}`).toBe(want === null ? null : created[want]!.id);
    }
    const f = cookieFinding(h.w);
    finals.add(f?.resolvedRunId ? runs[created.findIndex((r) => r.id === f.resolvedRunId)]![0] : 'open');
  }
  expect([...finals]).toHaveLength(1);
  const only = [...finals][0]!;
  return only === 'open' ? null : only;
}

describe('chaining proves only ancestry, and never across a fork', () => {
  it('A and X fail on diverged branches, B after A passes: still open in every order', () => {
    expect(everyOrderChained({ R: [], A: ['R'], B: ['A'], X: ['R'] }, [['A', 'fail'], ['X', 'fail'], ['B', 'pass']])).toBeNull();
  });

  it('a passing merge of both branches resolves it, proven only through chains', () => {
    const dag: Dag = { R: [], A: ['R'], B: ['A'], X: ['R'], Y: ['X'], M: ['B', 'Y'] };
    expect(everyOrderChained(dag, [['A', 'fail'], ['X', 'fail'], ['B', 'pass'], ['M', 'pass']])).toBe('M');
  });

  it('order independence holds with chained ancestry: regression then fix, and the earliest qualifying run', () => {
    const line: Dag = { A: [], B: ['A'], C: ['B'], D: ['C'] };
    expect(everyOrderChained(line, [['A', 'fail'], ['B', 'pass'], ['C', 'fail'], ['D', 'pass']])).toBe('D');
    expect(everyOrderChained(line, [['A', 'fail'], ['C', 'pass'], ['B', 'pass'], ['D', 'pass']])).toBe('C');
    expect(everyOrderChained({ A: [], X: ['A'], B: ['X'] }, [['A', 'fail'], ['X', 'fail'], ['B', 'pass']])).toBe('B');
  });

  it('never infers diverged, and never chains through diverged or unknown', () => {
    const [r, a, x, y, z] = ['r', 'a', 'x', 'y', 'z'].map(shaOf) as [string, string, string, string, string];
    const graph = relationGraph([
      [r, a, 'ahead'],
      [r, x, 'ahead'],
      [a, y, 'diverged'],
      [y, z, 'ahead'],
    ]);
    expect(graph.relation(r, a)).toBe('ahead');
    expect(graph.relation(a, r)).toBe('behind');
    // Siblings: both descend from r, but that proves nothing about each other.
    expect(graph.relation(a, x)).toBe('unknown');
    // Stored diverged answers for itself, and is not a link of a chain.
    expect(graph.relation(a, y)).toBe('diverged');
    expect(graph.relation(a, z)).toBe('unknown');
    expect(graph.relation(r, z)).toBe('unknown');
    expect(graph.frontier([r, a, x])).toEqual([a, x]);
  });
});
