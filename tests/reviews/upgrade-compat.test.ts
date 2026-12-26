import { describe, expect, it } from 'vitest';
import { CHECK_CATALOG, findCatalogEntry } from '../../src/checks/catalog.ts';
import { ValidationError } from '../../src/core/errors.ts';
import type { CheckRef, CheckResultV1, JobRequestV1 } from '../../src/lab/contract.ts';
import { C1, C2, SOURCE, SOURCE_KEY, cookieResult, eventsOf, scriptedLab, service, sourceResult, token, world } from './helpers.ts';

const INPUT_V1: CheckRef = { id: 'input-not-logged', version: '1' };
const INPUT_V2: CheckRef = { id: 'input-not-logged', version: '2' };
const BODY = 'input:/notes:body';
const TITLE = 'input:/notes:title';

function input(check: CheckRef, outcome: 'pass' | 'fail', key: string): CheckResultV1 {
  const result = cookieResult(outcome);
  result.check = { ...check };
  result.observations[0]!.key = key;
  return result;
}

function setup() {
  const w = world();
  const lab = scriptedLab();
  const reviews = service(w, lab);
  w.store.putCommitRelation(w.shop.id, C1, C2, 'ahead');

  /** A run an earlier release of the website started and linked to a job, finished after the upgrade. */
  async function storedRun(sha: string, checks: CheckRef[], results: CheckResultV1[]) {
    w.clock.advance(1000);
    const idempotencyKey = token();
    const snapshotId = 'e'.repeat(64);
    const request: JobRequestV1 = {
      contract_version: '1',
      idempotency_key: idempotencyKey,
      mode: 'fixture',
      subject: { user_ref: w.alex.id, project_ref: w.shop.id },
      source: { repository: w.shop.repoFullName, commit_sha: sha, snapshot_id: snapshotId },
      checks,
      submitted_at: '2026-12-19T12:00:00.000Z',
    };
    const run = w.store.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: checks, idempotencyKey, snapshotId, commitRelations: {}, labRequest: request });
    lab.nextResults = results;
    const { job_id: labJobId } = await lab.submit(request);
    w.store.updateRun(run.id, { labJobId, state: 'running' });
    const synced = (await reviews.syncRun(w.alex.id, run.id))!;
    return { run: synced, report: w.store.getRunReport(w.alex.id, run.id)! };
  }
  return { w, lab, reviews, storedRun };
}

describe('a run stored before an upgrade that replaced a check version', () => {
  it('stores an in-flight v2 result without treating its satisfied item as a fix', async () => {
    const { w, storedRun } = setup();
    await storedRun(C1, [INPUT_V2], [input(INPUT_V2, 'fail', BODY)]);
    const result = await storedRun(C2, [INPUT_V2], [input(INPUT_V2, 'pass', BODY)]);
    expect(result.run.state).toBe('complete');
    expect(result.report.checks[0]!.checkVersion).toBe('2');
    expect(w.store.findFinding(w.shop.id, INPUT_V2.id, BODY)!.status).toBe('open');
  });
  it('keeps its results, including those of unrelated checks', async () => {
    const { w, storedRun } = setup();
    const { run, report } = await storedRun(C1, [INPUT_V1, SOURCE], [input(INPUT_V1, 'fail', BODY), sourceResult('flagged')]);
    expect(run.failure).toBeNull();
    expect(run.state).toBe('complete');
    expect(report.checks.map((c) => `${c.checkId}@${c.checkVersion} ${c.outcome}`)).toEqual(['input-not-logged@1 fail', 'cookie-flags-source@1 flagged']);
    expect(w.store.findFinding(w.shop.id, INPUT_V1.id, BODY)?.status).toBe('open');
    expect(w.store.findFinding(w.shop.id, SOURCE.id, SOURCE_KEY)?.status).toBe('open');
  });

  it('still does not let a version 1 failure prove that another field was fixed', async () => {
    const { w, storedRun } = setup();
    await storedRun(C1, [INPUT_V1], [input(INPUT_V1, 'fail', BODY)]);
    const mixed = input(INPUT_V1, 'fail', TITLE);
    mixed.observations.push(input(INPUT_V1, 'pass', BODY).observations[0]!);
    expect((await storedRun(C2, [INPUT_V1], [mixed])).run.state).toBe('complete');
    const finding = w.store.findFinding(w.shop.id, INPUT_V1.id, BODY)!;
    expect(finding.status).toBe('open');
    expect(eventsOf(w.store, w.alex.id, finding.id).map((e) => e.type)).not.toContain('verified_fixed');
  });

  it('holds each result to the version and kind the run asked for', async () => {
    const { storedRun } = setup();
    const otherVersion = await storedRun(C1, [INPUT_V1], [input(INPUT_V2, 'pass', BODY)]);
    expect(otherVersion.run.failure?.code).toBe('lab_mismatch');
    const otherKind = await storedRun(C1, [INPUT_V1], [{ ...sourceResult('flagged'), check: { ...INPUT_V1 } }]);
    expect(otherKind.run.failure?.code).toBe('lab_mismatch');
    const neverExisted = { id: 'input-not-logged', version: '99' };
    const unknown = await storedRun(C1, [neverExisted], [input(neverExisted, 'pass', BODY)]);
    expect(unknown.run.failure?.code).toBe('lab_mismatch');
    expect(unknown.report.checks).toEqual([]);
  });

  it('does not make the replaced version selectable again', async () => {
    const { w, lab, reviews } = setup();
    await expect(reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [INPUT_V1], requestToken: token() })).rejects.toBeInstanceOf(ValidationError);
    await expect(reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [INPUT_V2], requestToken: token() })).rejects.toBeInstanceOf(ValidationError);
    expect(lab.submits).toBe(0);
    expect(reviews.listChecks().map((c) => c.ref)).toEqual(CHECK_CATALOG.map((c) => c.ref));
    expect(reviews.listChecks().map((c) => c.ref)).not.toContainEqual(INPUT_V1);
    expect(reviews.listChecks().map((c) => c.ref)).not.toContainEqual(INPUT_V2);
  });

  it('every version that was ever released can still be read', () => {
    // Append only: a run that asked for any of these may still be stored somewhere.
    const released: Array<[string, string, string]> = [
      ['session-cookie-httponly', '1', 'assertion'],
      ['cookie-flags-source', '1', 'source_review'],
      ['model-source-review', '1', 'source_review'],
      ['committed-secrets', '1', 'source_review'],
      ['input-not-logged', '1', 'assertion'],
      ['input-not-logged', '2', 'assertion'],
      ['input-not-logged', '3', 'assertion'],
      ['input-not-logged', '4', 'assertion'],
    ];
    for (const [id, version, kind] of released) expect(findCatalogEntry({ id, version })?.kind, `${id}@${version}`).toBe(kind);
    for (const { ref } of CHECK_CATALOG) expect(released.map(([id, version]) => ({ id, version })), 'list a new version above').toContainEqual(ref);
  });
});

describe('a source review from a worker that reports no coverage', () => {
  it('is stored, and its silence does not resolve an earlier flag', async () => {
    const { w, storedRun } = setup();
    await storedRun(C1, [SOURCE], [sourceResult('flagged')]);
    const { run, report } = await storedRun(C2, [SOURCE], [sourceResult('nothing_flagged')]);
    expect(run.state).toBe('complete');
    expect(report.checks[0]!.coverage ?? null).toBeNull();
    expect(w.store.findFinding(w.shop.id, SOURCE.id, SOURCE_KEY)!.status).toBe('open');
  });
});
