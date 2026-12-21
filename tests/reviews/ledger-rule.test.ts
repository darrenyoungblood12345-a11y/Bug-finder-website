import { describe, expect, it } from 'vitest';
import type { Finding, FindingEvent, Run } from '../../src/core/types.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { createRelationResolver } from '../../src/reviews/relations.ts';
import { C1, C2, COOKIE, COOKIE_KEY, SOURCE, cookieResult, eventsOf, fakeGitHub, quietLogger, scriptedLab, service, sourceResult, token, world } from './helpers.ts';
import type { World } from './helpers.ts';

/*
 * The rule for a resolved finding: ONE result that speaks for the item, on a commit that is a
 * proven descendant of EVERY commit where the problem was observed; the earliest such run (by
 * creation time, then id) is the resolving run. These tests drive the ledger directly with the
 * store, so commit graphs and arrival orders can be chosen freely.
 */

type Outcome = 'pass' | 'fail';
/** A commit graph: each commit with its parents. */
type Dag = Record<string, string[]>;

const shaOf = (name: string): string => Buffer.from(name.padEnd(20, '.')).toString('hex').slice(0, 40);

function ancestors(dag: Dag, name: string, out = new Set<string>()): Set<string> {
  for (const p of dag[name] ?? []) {
    if (!out.has(p)) {
      out.add(p);
      ancestors(dag, p, out);
    }
  }
  return out;
}

/** True when `head` strictly descends from `base` in the graph. */
const descends = (dag: Dag, base: string, head: string): boolean => ancestors(dag, head).has(base);

function harness(w: World = world()) {
  let n = 0;
  return {
    w,
    create(sha: string, checks = [COOKIE]): Run {
      w.clock.advance(1000);
      n += 1;
      return w.store.createRun({
        projectId: w.shop.id,
        userId: w.alex.id,
        mode: 'fixture',
        commitSha: sha,
        commitSummary: 'x',
        commitCommittedAt: null,
        checksRequested: checks,
        idempotencyKey: `rv_ledger_rule_${n}_${token()}`,
        snapshotId: 'e'.repeat(64),
        commitRelations: {},
      });
    },
    /** What completeRun does, without the lab: store the results, reconcile, mark complete. */
    complete(run: Run, results: CheckResultV1[]): void {
      w.store.transaction(() => {
        w.store.saveRunResults(run.id, results);
        reconcileCompletedRun(w.store, w.store.getRunUnscoped(run.id)!);
        w.store.updateRun(run.id, { state: 'complete', reconciled: true, finishedAt: w.clock.now().toISOString() });
      });
    },
    /** Stores every relation of the graph that GitHub would confirm, except the `hidden` pairs. */
    relate(dag: Dag, hidden: Array<[string, string]> = []): void {
      const names = Object.keys(dag);
      const isHidden = (a: string, b: string) => hidden.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
      for (const a of names) {
        for (const b of names) {
          if (a >= b || isHidden(a, b)) continue;
          const relation = descends(dag, a, b) ? 'ahead' : descends(dag, b, a) ? 'behind' : 'diverged';
          w.store.putCommitRelation(w.shop.id, shaOf(a), shaOf(b), relation);
        }
      }
    },
    finding(): Finding | null {
      return w.store.findFinding(w.shop.id, COOKIE.id, COOKIE_KEY);
    },
  };
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

interface Scenario {
  dag: Dag;
  /** Runs in creation order. */
  runs: Array<[commit: string, outcome: Outcome]>;
  hidden?: Array<[string, string]>;
}

/** The rule itself, over the runs completed so far: the index of the resolving run, or null. */
function expectedResolver(s: Scenario, completed: number[]): number | null {
  const known = (a: string, b: string) => descends(s.dag, a, b) && !(s.hidden ?? []).some(([x, y]) => (x === a && y === b) || (x === b && y === a));
  const problems = completed.filter((i) => s.runs[i]![1] === 'fail').map((i) => s.runs[i]![0]);
  if (problems.length === 0) return null;
  const qualifying = completed.filter((i) => s.runs[i]![1] === 'pass' && problems.every((p) => known(p, s.runs[i]![0])));
  return qualifying.length === 0 ? null : Math.min(...qualifying);
}

/**
 * Imports the runs of `s` in every order. After each completion the finding's status and
 * resolving run must match the rule, and every new event text must be true at that moment.
 * Returns the final resolving commit (by name), which must be the same in every order.
 */
function everyOrder(s: Scenario): { resolvedBy: string | null; orders: number; eventTypes: Map<string, string[]> } {
  const finals = new Set<string>();
  const eventTypes = new Map<string, string[]>();
  const orders = permutations(s.runs.map((_, i) => i));
  for (const order of orders) {
    const h = harness();
    h.relate(s.dag, s.hidden);
    const runs = s.runs.map(([commit]) => h.create(shaOf(commit)));
    const nameOfRun = new Map(runs.map((r, i) => [r.id, s.runs[i]![0]]));
    const completed: number[] = [];
    let seen = 0;
    for (const i of order) {
      h.complete(runs[i]!, [cookieResult(s.runs[i]![1])]);
      completed.push(i);
      const f = h.finding();
      const want = expectedResolver(s, completed);
      const label = `order ${order.map((j) => s.runs[j]!.join(':')).join(' ')} after ${completed.length}`;
      if (!f) {
        expect(completed.every((j) => s.runs[j]![1] === 'pass'), label).toBe(true);
        continue;
      }
      expect(f.status, label).toBe(want === null ? 'open' : 'verified_fixed');
      expect(f.resolvedRunId, label).toBe(want === null ? null : runs[want]!.id);

      // Every new event says something true about the graph and the results stored so far.
      const problems = completed.filter((j) => s.runs[j]![1] === 'fail').map((j) => s.runs[j]![0]);
      const events: FindingEvent[] = eventsOf(h.w.store, h.w.alex.id, f.id);
      for (const e of events.slice(seen)) {
        const at = nameOfRun.get(e.runId)!;
        if (e.type === 'verified_fixed') {
          for (const p of problems) expect(descends(s.dag, p, at), `${label}: ${e.detail}`).toBe(true);
          expect(e.detail).toContain('a descendant of every commit where it failed');
        }
        if (e.type === 'observed_again' && /stays verified fixed/.test(e.detail)) {
          const by = /but commit ([0-9a-f]{7})/.exec(e.detail)![1]!;
          const byName = s.runs.find(([c]) => shaOf(c).startsWith(by))![0];
          for (const p of problems) expect(descends(s.dag, p, byName), `${label}: ${e.detail}`).toBe(true);
        }
        if (e.type === 'reopened') expect(want, `${label}: ${e.detail}`).toBeNull();
      }
      seen = events.length;
    }
    const f = h.finding();
    finals.add(f?.resolvedRunId ? nameOfRun.get(f.resolvedRunId)! : 'open');
    if (f) eventTypes.set(order.join(','), eventsOf(h.w.store, h.w.alex.id, f.id).map((e) => e.type));
  }
  expect([...finals]).toHaveLength(1);
  const only = [...finals][0]!;
  return { resolvedBy: only === 'open' ? null : only, orders: orders.length, eventTypes };
}

describe('a finding is resolved by one run ahead of every commit where it was observed', () => {
  it('chain A -> B: fail on A, pass on B, in either order: resolved by B', () => {
    const r = everyOrder({ dag: { A: [], B: ['A'] }, runs: [['A', 'fail'], ['B', 'pass']] });
    expect(r.resolvedBy).toBe('B');
  });

  it('chain A -> X -> B: a late failure on X stays resolved by B, as observed_again, not reopened', () => {
    const s: Scenario = { dag: { A: [], X: ['A'], B: ['X'] }, runs: [['A', 'fail'], ['X', 'fail'], ['B', 'pass']] };
    const r = everyOrder(s);
    expect(r.resolvedBy).toBe('B');
    // Imported as A, B, then X.
    expect(r.eventTypes.get('0,2,1')).toEqual(['opened', 'verified_fixed', 'observed_again']);
    for (const types of r.eventTypes.values()) expect(types).not.toContain('reopened');
  });

  it('a failure on the resolving commit itself, or on a later commit, keeps it open', () => {
    expect(everyOrder({ dag: { A: [], B: ['A'] }, runs: [['A', 'fail'], ['B', 'pass'], ['B', 'fail']] }).resolvedBy).toBeNull();
    expect(everyOrder({ dag: { A: [], B: ['A'], C: ['B'] }, runs: [['A', 'fail'], ['B', 'pass'], ['C', 'fail']] }).resolvedBy).toBeNull();
  });

  it('regression then fix: fail A, pass B, fail C, pass D: resolved by D', () => {
    const r = everyOrder({ dag: { A: [], B: ['A'], C: ['B'], D: ['C'] }, runs: [['A', 'fail'], ['B', 'pass'], ['C', 'fail'], ['D', 'pass']] });
    expect(r.resolvedBy).toBe('D');
    expect(r.orders).toBe(24);
  });

  it('a fork without a merge stays open in every order; a passing merge resolves it', () => {
    const fork: Dag = { R: [], A: ['R'], B: ['A'], X: ['R'], Y: ['X'] };
    const runs: Scenario['runs'] = [['A', 'fail'], ['X', 'fail'], ['B', 'pass'], ['Y', 'pass']];
    expect(everyOrder({ dag: fork, runs }).resolvedBy).toBeNull();
    const merged = everyOrder({ dag: { ...fork, M: ['B', 'Y'] }, runs: [...runs, ['M', 'pass']] });
    expect(merged.resolvedBy).toBe('M');
    expect(merged.orders).toBe(120);
  });

  it('an unknown relation between the candidate and any problem commit resolves nothing', () => {
    // A -> B is neither stored nor provable through X (A -> X is not known either).
    const s: Scenario = { dag: { A: [], X: ['A'], B: ['X'] }, runs: [['A', 'fail'], ['X', 'fail'], ['B', 'pass']], hidden: [['A', 'B'], ['A', 'X']] };
    expect(everyOrder(s).resolvedBy).toBeNull();
  });

  it('when several runs qualify, the earliest created one resolves it, in every order', () => {
    const r = everyOrder({ dag: { A: [], B: ['A'], C: ['B'], D: ['C'] }, runs: [['A', 'fail'], ['C', 'pass'], ['B', 'pass'], ['D', 'pass']] });
    expect(r.resolvedBy).toBe('C');
  });

  it('a result without a verdict is not an observation of the problem', () => {
    const h = harness();
    h.relate({ A: [], B: ['A'], Z: [] });
    h.complete(h.create(shaOf('A')), [cookieResult('fail')]);
    // An errored result on an unrelated commit that still carries a violated observation.
    const errored: CheckResultV1 = { ...cookieResult('fail'), outcome: 'error', reason: 'Scripted error.' };
    h.complete(h.create(shaOf('Z')), [errored]);
    h.complete(h.create(shaOf('B')), [cookieResult('pass')]);
    expect(h.finding()!.status).toBe('verified_fixed');
  });
});

describe("a finding's own evidence stays in reach however many other runs the project has", () => {
  const filler = (h: ReturnType<typeof harness>, count: number) => {
    for (let i = 0; i < count; i++) h.complete(h.create(shaOf(`other-${i}`), [SOURCE]), [sourceResult('skipped')]);
  };

  it('a pass after 205 other runs still resolves an old failure', () => {
    const h = harness();
    h.relate({ C1: [], C2: ['C1'], C3: ['C2'] });
    h.complete(h.create(shaOf('C1')), [cookieResult('fail')]);
    filler(h, 205);
    const pass = h.create(shaOf('C3'));
    h.complete(pass, [cookieResult('pass')]);
    const f = h.finding()!;
    expect(f.status).toBe('verified_fixed');
    expect(f.resolvedRunId).toBe(pass.id);
  });

  it('a late failure the resolving run covers does not reopen it after 205 other runs', () => {
    const h = harness();
    h.relate({ C1: [], C2: [], C5: ['C1', 'C2'] });
    h.complete(h.create(shaOf('C1')), [cookieResult('fail')]);
    const pass = h.create(shaOf('C5'));
    h.complete(pass, [cookieResult('pass')]);
    expect(h.finding()!.status).toBe('verified_fixed');
    filler(h, 205);
    h.complete(h.create(shaOf('C2')), [cookieResult('fail')]);
    const f = h.finding()!;
    expect(f.status).toBe('verified_fixed');
    expect(f.resolvedRunId).toBe(pass.id);
    expect(eventsOf(h.w.store, h.w.alex.id, f.id).map((e) => e.type)).toEqual(['opened', 'verified_fixed', 'observed_again']);
  });
});

describe('reconciling stays fast for a project with many runs and findings', () => {
  it('reconciles one run of a 300-run, 60-finding project quickly', async () => {
    const h = harness();
    const keys = Array.from({ length: 60 }, (_, k) => `item-${k}`);
    const resultOn = (i: number): CheckResultV1 => {
      const base = cookieResult('fail');
      const template = base.observations[0]!;
      // Every item fails on the first run, then on two runs out of three. The oldest failures
      // have no direct relation to the last commit, only a chain of them.
      const observations = keys.map((key, k) => ({ ...template, key, title: `Item ${k}`, status: i > 0 && (i + k) % 3 === 0 ? ('satisfied' as const) : ('violated' as const) }));
      return { ...base, observations };
    };
    // A straight history of 301 commits, each with the relations to the 200 before it, as runs store them.
    const shas = Array.from({ length: 301 }, (_, i) => shaOf(`perf-${i}`));
    h.w.store.transaction(() => {
      for (let i = 0; i < shas.length; i++) for (let j = Math.max(0, i - 200); j < i; j++) h.w.store.putCommitRelation(h.w.shop.id, shas[j]!, shas[i]!, 'ahead');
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

    const github = fakeGitHub();
    const relations = createRelationResolver({ store: h.w.store, github, logger: quietLogger });
    const last = h.create(shas[300]!);
    const started = performance.now();
    await relations.resolveForRun(last);
    h.complete(last, [resultOn(300)]);
    const elapsed = performance.now() - started;
    // Target: well under 100 ms. The bound is generous so a busy machine does not fail it.
    expect(elapsed).toBeLessThan(1500);
    // The last run satisfies one item in three; it descends from every earlier commit through
    // the stored chain, so those 20 are verified fixed and the other 40 stay open.
    expect(h.w.store.listFindingsForProject(h.w.shop.id).filter((f) => f.status === 'open')).toHaveLength(40);
  });
});

describe('the relation lookup asks first for what open findings need', () => {
  /** Records every pair asked, as `base>head`. */
  function recordPairs(w: World): string[] {
    const asked: string[] = [];
    const compare = w.github.compareCommits.bind(w.github);
    w.github.compareCommits = async (userId, repo, base, head) => {
      asked.push(`${base}>${head}`);
      return compare(userId, repo, base, head);
    };
    return asked;
  }

  async function scenario(goneOutcome: 'skipped' | 'pass') {
    const w = world();
    const lab = scriptedLab();
    const reviews = service(w, lab);
    const h = harness(w);
    const asked = recordPairs(w);

    // The pass on C2 is submitted first, so it starts with no relations.
    lab.nextScript = { kind: 'status', state: 'queued' };
    const b = (await reviews.startReview(w.alex, w.shop.id, { commitSha: C2, checks: [COOKIE], requestToken: token() })).run;
    // The failure on C1, then 70 runs on commits that were force-pushed away (GitHub: unknown).
    h.complete(h.create(C1), [cookieResult('fail')]);
    for (let i = 0; i < 70; i++) h.complete(h.create(shaOf(`gone-${i}`)), [cookieResult(goneOutcome)]);
    expect(h.finding()!.status).toBe('open');

    asked.length = 0;
    lab.script.set(b.labJobId!, { kind: 'complete', results: [cookieResult('pass')] });
    w.clock.advance(1000);
    await reviews.syncRun(w.alex.id, b.id);
    const first = [...asked];
    expect(first.length).toBeLessThanOrEqual(60);
    // The pair the finding needs is asked first.
    expect(first[0]).toBe(`${C1}>${C2}`);
    const f = h.finding()!;
    expect(f.status).toBe('verified_fixed');
    expect(f.resolvedRunId).toBe(b.id);

    // Further completions never ask again a pair GitHub could not answer.
    const later: string[][] = [];
    const starts: string[][] = [];
    for (let i = 0; i < 3; i++) {
      asked.length = 0;
      lab.nextScript = { kind: 'status', state: 'queued' };
      const next = (await reviews.startReview(w.alex, w.shop.id, { commitSha: C2, checks: [COOKIE], requestToken: token() })).run;
      starts.push([...asked]); // the new run's own relations, asked when it starts
      asked.length = 0;
      lab.script.set(next.labJobId!, { kind: 'complete', results: [cookieResult(i === 1 ? 'fail' : 'skipped')] });
      w.clock.advance(1000);
      await reviews.syncRun(w.alex.id, next.id);
      later.push([...asked]);
    }
    const all = [first, ...later, ...starts].flat().map((pair) => pair.split('>').sort().join('|'));
    expect(new Set(all).size).toBe(all.length);
    return { first, later };
  }

  it('70 runs with no verdict on commits GitHub cannot compare are never asked for', async () => {
    const { first, later } = await scenario('skipped');
    expect(first).toEqual([`${C1}>${C2}`]);
    expect(later.flat()).toEqual([]);
  });

  it('70 passes on commits GitHub cannot compare do not starve the pair a finding needs, and are asked once', async () => {
    const { later } = await scenario('pass');
    // Once every unanswerable pair has been asked, a completion asks nothing.
    expect(later[2]).toEqual([]);
  });

  it('a confirmed relation wins over a remembered unanswerable one', async () => {
    const w = world();
    const github = fakeGitHub();
    const relations = createRelationResolver({ store: w.store, github, logger: quietLogger });
    const repo = (await github.checkRepoAccess(w.alex.id, w.shop.repoId))!;
    const gone = shaOf('gone');
    github.relationOverrides.set(`${gone}>${C2}`, 'unknown');
    expect(await relations.relationsFor(w.alex.id, w.shop.id, repo, C2, [gone])).toEqual({ [gone]: 'unknown' });
    // Asked again at once: remembered, not asked.
    expect(await relations.relationsFor(w.alex.id, w.shop.id, repo, C2, [gone])).toEqual({ [gone]: 'unknown' });
    expect(github.calls.compareCommits).toBe(1);
    // Confirmed meanwhile (here: in the inverse direction): the confirmed relation counts.
    w.store.putCommitRelation(w.shop.id, C2, gone, 'behind');
    expect(await relations.relationsFor(w.alex.id, w.shop.id, repo, C2, [gone])).toEqual({ [gone]: 'ahead' });
    expect(github.calls.compareCommits).toBe(1);
  });
});
