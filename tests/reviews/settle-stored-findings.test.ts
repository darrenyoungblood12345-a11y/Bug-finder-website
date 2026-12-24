import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { fixedClock } from '../../src/core/clock.ts';
import type { ReviewService, Store } from '../../src/core/ports.ts';
import type { Finding, FindingEventType, Run } from '../../src/core/types.ts';
import { openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import type { CheckRef, CheckResultV1 } from '../../src/lab/contract.ts';
import { createReviewService } from '../../src/reviews/index.ts';
import { FINDING_RULE } from '../../src/reviews/ledger.ts';
import { addOldProject, addOldUser, migrateTo } from '../db/old-database.ts';
import { C1, C2, C3, COOKIE, COOKIE_KEY, SHOP, SOURCE, SOURCE_KEY, cookieResult, eventsOf, fakeGitHub, quietLogger, scriptedLab, service, sourceResult, testEntry, token, world } from './helpers.ts';
import type { World } from './helpers.ts';

/*
 * A finding keeps the status an earlier version of the site gave it, which can say more than the
 * evidence on record shows, or less. When the site starts, every stored finding is brought in line.
 */

const FIELD = 'input:/notes:body';
const OTHER_FIELD = 'input:/notes:title';

function inputResult(version: string, outcome: 'pass' | 'fail', key: string, entries = [testEntry({ in_logs: outcome === 'fail' })]): CheckResultV1 {
  const result = cookieResult(outcome);
  result.check = { ...CHECK_INPUT_NOT_LOGGED, version };
  result.observations[0]!.key = key;
  result.observations[0]!.evidence = entries;
  return result;
}

function cookiePass(sessionCheck: Record<string, string | number> | null): CheckResultV1 {
  const result = cookieResult('pass');
  result.observations[0]!.evidence[0]!.data = { status: 302, cookies: [], ...(sessionCheck ? { session_check: sessionCheck } : {}) };
  return result;
}

const clean = (coverage?: CheckResultV1['coverage']): CheckResultV1 => ({ ...sourceResult('nothing_flagged'), ...(coverage ? { coverage } : {}) });

/** Stores what a site of another version could have stored, without this one drawing its conclusions. */
function records(w: World) {
  w.store.putCommitRelation(w.shop.id, C1, C2, 'ahead');
  w.store.putCommitRelation(w.shop.id, C2, C3, 'ahead');
  const reviews = service(w, scriptedLab());
  return {
    reviews,
    run(sha: string, result: CheckResultV1 | null, checks: CheckRef[] = result ? [result.check] : [COOKIE], projectId = w.shop.id): Run {
      w.clock.advance(1000);
      const run = w.store.createRun({ projectId, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: checks, idempotencyKey: token(), snapshotId: 'e'.repeat(64), commitRelations: {} });
      if (result) w.store.saveRunResults(run.id, [result]);
      return w.store.updateRun(run.id, { state: 'complete', reconciled: true });
    },
    /** A finding that `seen` opened, with the events that followed, resolved by `resolver` if there is one. */
    finding(seen: Run, result: CheckResultV1, resolver: Run | null, events: Array<[FindingEventType, Run]> = resolver ? [[result.kind === 'assertion' ? 'verified_fixed' : 'no_longer_flagged', resolver]] : []): Finding {
      const { key, title, severity } = result.observations[0]!;
      const kind = result.kind === 'assertion' ? 'failed_assertion' : 'source_suspicion';
      const finding = w.store.insertFinding({ projectId: seen.projectId, checkId: result.check.id, key, kind, title, severity, firstRunId: seen.id, lastSeenRunId: seen.id, lastSeenCommitSha: seen.commitSha });
      for (const [type, run] of [['opened', seen] as const, ...events]) {
        w.store.addFindingEvent({ findingId: finding.id, projectId: seen.projectId, runId: run.id, observationId: null, type, detail: `${type} on commit ${run.commitSha.slice(0, 7)}.` });
      }
      return resolver ? w.store.updateFinding(finding.id, { status: kind === 'failed_assertion' ? 'verified_fixed' : 'no_longer_flagged', resolvedRunId: resolver.id }) : finding;
    },
    now(finding: Finding): Finding {
      return w.store.getFinding(w.alex.id, finding.id)!.finding;
    },
    events(finding: Finding) {
      return eventsOf(w.store, w.alex.id, finding.id);
    },
    settle(): void {
      reviews.settleFindings!();
    },
  };
}

describe('a stored finding that a stored result resolves', () => {
  it('is resolved, whichever of the two was stored first', () => {
    const w = world();
    const r = records(w);
    const failed = r.run(C1, cookieResult('fail'));
    const passed = r.run(C2, cookieResult('pass'));
    const finding = r.finding(failed, cookieResult('fail'), null);
    r.settle();
    expect(r.now(finding)).toMatchObject({ status: 'verified_fixed', resolvedRunId: passed.id });
    expect(r.events(finding).at(-1)).toMatchObject({ type: 'verified_fixed', runId: passed.id });
  });

  it('is resolved again after a late failure of an older commit had opened it', () => {
    const w = world();
    const r = records(w);
    const first = r.run(C1, cookieResult('fail'));
    const late = r.run(C2, cookieResult('fail'));
    const passed = r.run(C3, cookieResult('pass'));
    const finding = r.finding(first, cookieResult('fail'), null, [['verified_fixed', passed], ['reopened', late]]);
    r.settle();
    expect(r.now(finding)).toMatchObject({ status: 'verified_fixed', resolvedRunId: passed.id, lastSeenRunId: late.id });
    expect(r.events(finding).map((e) => e.type)).toEqual(['opened', 'verified_fixed', 'reopened', 'verified_fixed']);
  });
});

describe('a resolving run and the event that names it', () => {
  function moved(pointer: 'earliest' | 'later', named: 'earliest' | 'later') {
    const w = world();
    const r = records(w);
    const failed = r.run(C1, cookieResult('fail'));
    const runs = { earliest: r.run(C2, cookieResult('pass')), later: r.run(C3, cookieResult('pass')) };
    const finding = r.finding(failed, cookieResult('fail'), runs[pointer], [['verified_fixed', runs[named]]]);
    r.settle();
    return { r, runs, finding, events: r.events(finding) };
  }

  it('the event that is missing is added', () => {
    const { r, runs, finding, events } = moved('earliest', 'later');
    expect(r.now(finding).resolvedRunId).toBe(runs.earliest.id);
    expect(events.map((e) => [e.type, e.runId]).slice(1)).toEqual([['verified_fixed', runs.later.id], ['verified_fixed', runs.earliest.id]]);
    expect(events.at(-1)!.detail).toContain(`replaces run ${runs.later.id}`);
  });

  it('the finding follows the event when that names the right run', () => {
    const { r, runs, finding, events } = moved('later', 'earliest');
    expect(r.now(finding)).toMatchObject({ status: 'verified_fixed', resolvedRunId: runs.earliest.id });
    expect(events).toHaveLength(2);
  });

  it('an event that said more of an input check than its evidence shows is followed by one that does not', () => {
    const w = world();
    const r = records(w);
    const problem = inputResult('4', 'fail', FIELD);
    const passed = inputResult('4', 'pass', FIELD, [testEntry({ text: 'my card pin is 4711, please do not tell anybody about it' })]);
    const finding = r.finding(r.run(C1, problem), problem, r.run(C2, passed));
    r.settle();
    r.settle();
    const events = r.events(finding);
    expect(events.map((e) => e.type)).toEqual(['opened', 'verified_fixed', 'verified_fixed']);
    expect(events[2]!.detail).toContain('neither were the first 24 characters of their texts; the rest of each text was not looked for');
    expect(events[2]!.detail).toContain('This says what the evidence shows, in place of what was recorded about the same run before.');
  });

  it('an open finding that still names a run names none', () => {
    const w = world();
    const r = records(w);
    const failed = r.run(C2, cookieResult('fail'));
    const passed = r.run(C1, cookieResult('pass'));
    const finding = r.finding(failed, cookieResult('fail'), null);
    w.store.updateFinding(finding.id, { resolvedRunId: passed.id });
    r.settle();
    expect(r.now(finding)).toMatchObject({ status: 'open', resolvedRunId: null });
    expect(r.events(finding)).toHaveLength(1);
  });
});

describe('a finding resolved on less than the rule asks for requires verification again', () => {
  const covered = { complete: false, unreviewed_paths: ['server.js'], indeterminate: false };
  const cookie = cookieResult('fail');
  const mixed = inputResult('1', 'fail', OTHER_FIELD);
  mixed.observations.push(inputResult('1', 'pass', FIELD).observations[0]!);
  const cases: Array<[name: string, problem: CheckResultV1, closedBy: CheckResultV1 | null, why: string]> = [
    ['a sign-in that was not confirmed', cookie, cookiePass(null), 'does not show that the sign-in was confirmed'],
    ['a page that also opened after a wrong password', cookie, cookiePass({ target: 'root', with_cookies: 200, without_cookies: 302, after_wrong_password: 200 }), 'does not show that the sign-in was confirmed'],
    ['a page that opened without cookies', cookie, cookiePass({ target: 'root', with_cookies: 200, without_cookies: 200, after_wrong_password: 302 }), 'does not show that the sign-in was confirmed'],
    ['a page that did not open again after another right sign-in', cookie, cookiePass({ target: 'root', with_cookies: 200, without_cookies: 302, after_wrong_password: 302, after_right_password_again: 302 }), 'does not show that the sign-in was confirmed'],
    ['a pass that does not report the field', inputResult('4', 'fail', FIELD), inputResult('4', 'pass', OTHER_FIELD), 'its result says nothing about this item'],
    ['version 1 of the input check, in a mixed result', inputResult('1', 'fail', FIELD), mixed, 'without having read all of the output'],
    ['version 1 of the input check, in a pass', inputResult('1', 'fail', FIELD), inputResult('1', 'pass', FIELD), 'without having read all of the output'],
    ['version 2 of the input check', inputResult('2', 'fail', FIELD), inputResult('2', 'pass', FIELD), 'after a sign-in that the app had not completed'],
    ['a field that version 3 of the input check called satisfied', inputResult('3', 'fail', FIELD), inputResult('3', 'pass', FIELD), 'version 3 of this check could report that for test entries that the app had rejected'],
    [
      'an input check that looked for the markers alone of one entry',
      inputResult('4', 'fail', FIELD),
      inputResult('4', 'pass', FIELD, [testEntry(), testEntry({ text: 'hi there', text_searched: false })]),
      'the text of 1 of the 2 test entries was not looked for, only its markers',
    ],
    [
      'an input check that did not record what it looked for, of a short text',
      inputResult('4', 'fail', FIELD),
      inputResult('4', 'pass', FIELD, [testEntry({ text_searched: null })]),
      'the text of the test entries was not looked for, only its markers',
    ],
    [
      'an input check that did not record what it looked for, of a long text',
      inputResult('4', 'fail', FIELD),
      inputResult('4', 'pass', FIELD, [testEntry({ text: 'Buy milk and bread on the way home, then call the plumber.', text_searched: null })]),
      'its result does not say what was looked for of the text of its test entries',
    ],
    [
      'an input check that looked for a short text with words of the lab after it',
      inputResult('4', 'fail', FIELD),
      inputResult('4', 'pass', FIELD, [testEntry(), testEntry({ text: 'hi there test entry written as a new user', text_searched_chars: 41, text_chars: 41, text_added_by_lab: 'test entry written as a new user' })]),
      'the text of 1 of the 2 test entries was only looked for together with words that the lab had added to it',
    ],
    ['an input check without a record of its entries', inputResult('4', 'fail', FIELD), inputResult('4', 'pass', FIELD, []), 'its result does not say what was looked for'],
    ['a source review that does not say what it read', sourceResult('flagged'), clean(), 'does not show that server.js was reviewed in full'],
    ['a source review that did not read the file', sourceResult('flagged'), clean(covered), 'does not show that server.js was reviewed in full'],
    ['a check without a verdict', cookie, cookieResult('error'), 'ended in an error in that run'],
    ['a run whose result is gone', cookie, null, 'no finished result of the check'],
  ];

  it.each(cases)('%s', (_name, problem, closedBy, why) => {
    const w = world();
    const r = records(w);
    const seen = r.run(C1, problem);
    const old = r.run(C2, closedBy, [problem.check, closedBy?.check ?? problem.check]);
    const finding = r.finding(seen, problem, old);
    r.settle();
    expect(r.now(finding)).toMatchObject({ status: 'verification_required', resolvedRunId: null, lastSeenRunId: seen.id, lastSeenCommitSha: C1 });
    const last = r.events(finding).at(-1)!;
    expect(last).toMatchObject({ type: 'verification_withdrawn', runId: old.id, observationId: null });
    expect(last.detail).toContain(why);
    expect(last.detail).toContain('The problem was not seen again; run the check');
  });

  it('also in a project that the site settled when version 3 of the input check still counted for form fields', () => {
    const w = world();
    const r = records(w);
    const field = r.finding(r.run(C1, inputResult('3', 'fail', FIELD)), inputResult('3', 'fail', FIELD), r.run(C2, inputResult('3', 'pass', FIELD)));
    w.store.markFindingsSettled(w.shop.id, 2);
    r.settle();
    expect(r.now(field)).toMatchObject({ status: 'verification_required', resolvedRunId: null });
    const confirmed = r.run(C3, inputResult('4', 'pass', FIELD));
    r.settle();
    expect(r.now(field)).toMatchObject({ status: 'verified_fixed', resolvedRunId: confirmed.id });
  });

  it('not one whose evidence is enough, by the words of any lab version', () => {
    const long = 'Buy milk and bread on the way home, then call the plumber.';
    const enough: Array<[CheckResultV1, CheckResultV1]> = [
      [cookie, cookiePass({ target: 'root', with_cookies: 200, without_cookies: 302, after_wrong_password: 401 })],
      [cookie, cookiePass({ target: 'root', with_cookies: 200, without_cookies: 302, after_wrong_password: 401, after_right_password_again: 200 })],
      [inputResult('4', 'fail', FIELD), inputResult('4', 'pass', FIELD, [testEntry(), testEntry({ text: long })])],
      [inputResult('4', 'fail', FIELD), inputResult('4', 'pass', FIELD, [testEntry({ text: long, text_searched_chars: 50, text_chars: 58 })])],
      [inputResult('3', 'fail', 'sign-in-password'), inputResult('3', 'pass', 'sign-in-password', [])],
      [inputResult('4', 'fail', 'sign-in-password'), inputResult('4', 'pass', 'sign-in-password', [])],
    ];
    for (const [problem, closedBy] of enough) {
      const w = world();
      const r = records(w);
      const finding = r.finding(r.run(C1, problem), problem, r.run(C2, closedBy));
      r.settle();
      expect(r.now(finding).status).toBe('verified_fixed');
    }
  });

  it.each([
    ['the same commit', C1, 'seen on that same commit'],
    ['a commit that is not known to be newer', 'd'.repeat(40), 'is not a known descendant of it (unknown)'],
  ])('a pass on %s', (_name, sha, why) => {
    const w = world();
    const r = records(w);
    const seen = r.run(C1, cookieResult('fail'));
    const finding = r.finding(seen, cookieResult('fail'), r.run(sha, cookieResult('pass')));
    r.settle();
    expect(r.now(finding).status).toBe('verification_required');
    expect(r.events(finding).at(-1)!.detail).toContain(why);
  });

  it('a later result that does show it takes over', () => {
    const w = world();
    const r = records(w);
    const seen = r.run(C1, cookieResult('fail'));
    const old = r.run(C2, cookiePass(null));
    const finding = r.finding(seen, cookieResult('fail'), old);
    const confirmed = r.run(C3, cookieResult('pass'));
    r.settle();
    expect(r.now(finding)).toMatchObject({ status: 'verified_fixed', resolvedRunId: confirmed.id });
    expect(r.events(finding).map((e) => e.type)).toEqual(['opened', 'verified_fixed', 'verified_fixed']);
  });

  it('does not say that the problem was not seen again when a later review saw it on an older commit', () => {
    const w = world();
    const r = records(w);
    const seen = r.run(C1, cookieResult('fail'));
    const old = r.run(C3, cookiePass(null));
    const late = r.run(C2, cookieResult('fail'));
    const finding = r.finding(seen, cookieResult('fail'), old, [['verified_fixed', old], ['observed_again', late]]);
    r.settle();
    expect(r.now(finding)).toMatchObject({ status: 'verification_required', resolvedRunId: null, lastSeenRunId: late.id });
    const last = r.events(finding).at(-1)!;
    expect(last).toMatchObject({ type: 'verification_withdrawn', runId: old.id });
    expect(last.detail).not.toContain('was not seen again');
    expect(last.detail).toContain('This is not a new observation of the problem; run the check');
  });

  it('even when no run and no event is named for it', () => {
    const w = world();
    const r = records(w);
    const seen = r.run(C1, cookieResult('fail'));
    const finding = r.finding(seen, cookieResult('fail'), null);
    w.store.updateFinding(finding.id, { status: 'verified_fixed' });
    r.settle();
    expect(r.now(finding).status).toBe('verification_required');
    expect(r.events(finding).at(-1)).toMatchObject({ type: 'verification_withdrawn', runId: seen.id, detail: expect.stringContaining('no run is named for it') });
  });
});

describe('a finding whose own evidence is gone', () => {
  it('is judged by the commits it names', () => {
    const w = world();
    const r = records(w);
    const kept = r.finding(r.run(C1, null), cookieResult('fail'), r.run(C2, cookieResult('pass')));
    const doubtful = inputResult('4', 'fail', FIELD);
    const other = r.finding(r.run(C2, null), doubtful, r.run(C2, inputResult('4', 'pass', FIELD)));
    r.settle();
    expect(r.now(kept).status).toBe('verified_fixed');
    expect(r.events(kept)).toHaveLength(2);
    expect(r.now(other).status).toBe('verification_required');
    expect(r.events(other).at(-1)!.detail).toContain('seen on that same commit');
  });
});

describe('settling', () => {
  it('writes nothing the second time, and does not read a project again until it has new evidence', () => {
    const w = world();
    const r = records(w);
    const seen = r.run(C1, cookieResult('fail'));
    const finding = r.finding(seen, cookieResult('fail'), r.run(C2, cookiePass(null)));
    expect(w.store.listProjectsWithFindings({ notSettledUnder: FINDING_RULE }).map((p) => p.id)).toEqual([w.shop.id]);
    r.settle();
    const before = w.store.getFinding(w.alex.id, finding.id);
    expect(w.store.listProjectsWithFindings({ notSettledUnder: FINDING_RULE })).toEqual([]);
    expect(w.store.listProjectsWithFindings({ notSettledUnder: FINDING_RULE + 1 }).map((p) => p.id)).toEqual([w.shop.id]);

    w.clock.advance(1000);
    w.store.putCommitRelation(w.shop.id, C1, C3, 'ahead'); // a relation can change what counts
    expect(w.store.listProjectsWithFindings({ notSettledUnder: FINDING_RULE }).map((p) => p.id)).toEqual([w.shop.id]);
    r.settle();
    expect(w.store.getFinding(w.alex.id, finding.id)).toEqual(before);
    w.store.putCommitRelation(w.shop.id, C1, C3, 'ahead'); // the same again changes nothing
    expect(w.store.listProjectsWithFindings({ notSettledUnder: FINDING_RULE })).toEqual([]);

    const confirmed = r.run(C3, cookieResult('pass'));
    r.settle();
    expect(r.now(finding)).toMatchObject({ status: 'verified_fixed', resolvedRunId: confirmed.id });
  });

  it('leaves a project as it was when it is cut off, and finishes it the next time', () => {
    const w = world();
    const r = records(w);
    const seen = r.run(C1, cookieResult('fail'));
    const old = r.run(C2, cookiePass(null));
    const finding = r.finding(seen, cookieResult('fail'), old);
    const real = w.store.markFindingsSettled;
    w.store.markFindingsSettled = () => {
      throw Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' });
    };
    r.settle();
    expect(r.now(finding)).toMatchObject({ status: 'verified_fixed', resolvedRunId: old.id });
    expect(r.events(finding)).toHaveLength(2);
    w.store.markFindingsSettled = real;
    r.settle();
    expect(r.now(finding).status).toBe('verification_required');
    expect(r.events(finding).map((e) => e.type)).toEqual(['opened', 'verified_fixed', 'verification_withdrawn']);
  });

  it('goes on past a finding whose records cannot be used', () => {
    const w = world();
    const r = records(w);
    const broken = r.finding(r.run(C1, cookieResult('fail')), cookieResult('fail'), r.run(C2, cookiePass(null)));
    const source = r.finding(r.run(C1, sourceResult('flagged')), sourceResult('flagged'), r.run(C2, clean()));
    const real = w.store.addFindingEvent;
    w.store.addFindingEvent = (event) => {
      if (event.findingId === broken.id) throw new Error('unusable');
      return real(event);
    };
    r.settle();
    expect(r.now(broken).status).toBe('verified_fixed'); // not changed without the event that says why
    expect(r.now(source).status).toBe('verification_required');
    expect(w.store.listProjectsWithFindings({ notSettledUnder: FINDING_RULE })).toEqual([]);
  });

  it('stops at its time limit between two projects, and does one user\'s projects when asked to', () => {
    const w = world();
    const r = records(w);
    const make = (projectId: string) => r.finding(r.run(C1, cookieResult('fail'), [COOKIE], projectId), cookieResult('fail'), r.run(C2, cookiePass(null), [COOKIE], projectId));
    const first = make(w.shop.id);
    const second = make(w.notes.id);
    r.reviews.settleFindings!({ budgetMs: 0 });
    expect([r.now(first).status, r.now(second).status]).toEqual(['verification_required', 'verified_fixed']);
    r.reviews.settleFindings!({ userId: w.blake.id });
    expect(r.now(second).status).toBe('verified_fixed');
    r.reviews.settleFindings!({ userId: w.alex.id });
    expect(r.now(second).status).toBe('verification_required');
  });
});

describe('the database of an earlier version', () => {
  const dirs: string[] = [];
  const stores: Store[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  const BEFORE = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE settled_findings'));
  const AT = '2026-12-01T00:00:00.000Z';

  /** The rows a site of that version stored for one review, with one result of one item. */
  function oldReview(db: Database.Database, id: string, sha: string, result: CheckResultV1): void {
    db.prepare(
      `INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, commit_committed_at, checks_requested, idempotency_key, snapshot_id, lab_job_id, state, attempt,
         commit_relations, reconciled, created_at) VALUES (?, 'prj_old', 'usr_old', 'fixture', ?, 'x', NULL, ?, ?, 'e', NULL, 'complete', 1, '{}', 1, ?)`,
    ).run(id, sha, JSON.stringify([result.check]), `key_${id}`, AT);
    db.prepare(
      `INSERT INTO check_results (id, run_id, project_id, check_id, check_version, kind, outcome, summary, reason, duration_ms, position, coverage)
       VALUES (?, ?, 'prj_old', ?, ?, ?, ?, 'x', NULL, 1, 0, NULL)`,
    ).run(`chk_${id}`, id, result.check.id, result.check.version, result.kind, result.outcome);
    for (const o of result.observations) {
      db.prepare(
        `INSERT INTO observations (id, check_result_id, run_id, project_id, key, title, status, severity, expected, observed, location, remediation, position)
         VALUES (?, ?, ?, 'prj_old', ?, ?, ?, ?, 'x', 'x', ?, NULL, 0)`,
      ).run(`obs_${id}`, `chk_${id}`, id, o.key, o.title, o.status, o.severity, JSON.stringify(o.location));
      for (const e of o.evidence) {
        db.prepare("INSERT INTO evidence (id, observation_id, check_result_id, run_id, project_id, type, summary, data, redactions, position) VALUES (?, ?, ?, ?, 'prj_old', ?, 'x', ?, '[]', 0)").run(
          `evd_${id}`, `obs_${id}`, `chk_${id}`, id, e.type, JSON.stringify(e.data),
        );
      }
    }
  }

  function oldFinding(db: Database.Database, id: string, check: CheckRef, key: string, kind: string, status: string, seen: string, resolver: string | null): void {
    db.prepare(
      `INSERT INTO findings (id, project_id, check_id, key, kind, title, severity, status, first_run_id, last_seen_run_id, last_seen_commit_sha, resolved_run_id, created_at, updated_at)
       VALUES (?, 'prj_old', ?, ?, ?, 'x', 'high', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, check.id, key, kind, status, seen, seen, C1, resolver, AT, AT);
    db.prepare("INSERT INTO finding_events (id, finding_id, project_id, run_id, observation_id, type, detail, created_at) VALUES (?, ?, 'prj_old', ?, NULL, 'opened', 'x', ?)").run(`fev_${id}`, id, seen, AT);
  }

  function site(file: string): { store: Store; reviews: ReviewService } {
    const store = openStore({ path: file, clock: fixedClock() });
    stores.push(store);
    return { store, reviews: createReviewService({ store, github: fakeGitHub(), lab: scriptedLab(), mode: 'fixture', clock: fixedClock(), logger: quietLogger }) };
  }

  it('is brought in line after the upgrade, also with what a site of that version still stores', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-'));
    dirs.push(dir);
    const file = path.join(dir, 'site.db');
    const db = new Database(file);
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    migrateTo(db, BEFORE);
    addOldUser(db, 'usr_old', 'old', AT);
    addOldProject(db, 'prj_old', 'usr_old', SHOP.id, SHOP.fullName, AT);
    db.prepare("INSERT INTO commit_relations (project_id, base_sha, head_sha, relation, checked_at) VALUES ('prj_old', ?, ?, 'ahead', ?)").run(C1, C2, AT);
    oldReview(db, 'run_seen', C1, cookieResult('fail'));
    oldReview(db, 'run_flagged', C1, sourceResult('flagged'));
    oldReview(db, 'run_unread', C2, sourceResult('nothing_flagged'));
    oldFinding(db, 'fnd_cookie', COOKIE, COOKIE_KEY, 'failed_assertion', 'open', 'run_seen', null);
    oldFinding(db, 'fnd_source', SOURCE, SOURCE_KEY, 'source_suspicion', 'no_longer_flagged', 'run_flagged', 'run_unread');

    const { store, reviews } = site(file);
    reviews.settleFindings!();
    expect(store.getFinding('usr_old', 'fnd_cookie')!.finding.status).toBe('open');
    expect(store.getFinding('usr_old', 'fnd_source')!.finding).toMatchObject({ status: 'verification_required', resolvedRunId: null });

    // The other site's connection is still open, and stores a pass by its own rule.
    oldReview(db, 'run_pass', C2, cookieResult('pass'));
    db.close();
    reviews.settleFindings!();
    expect(store.getFinding('usr_old', 'fnd_cookie')!.finding).toMatchObject({ status: 'verified_fixed', resolvedRunId: 'run_pass' });
  });
});
