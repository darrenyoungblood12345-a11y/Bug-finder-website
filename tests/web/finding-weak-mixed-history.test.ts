import { afterEach, expect, it, vi } from 'vitest';
import { C1, SHOP, addProject, closeWorlds, makeWorld, signIn, startReview } from './helpers.ts';
import { cookieResult } from '../reviews/helpers.ts';
import { findingRecords } from '../../src/assistant/prompt.ts';
import { markLegacyInputLimitations } from '../../src/assistant/citations.ts';
import { WEAK_RESULT_NOTE } from '../../src/reviews/disposition.ts';
import { weakResultForEvent } from '../../src/reviews/disposition.ts';

afterEach(closeWorlds);

it('attributes mixed same-run history to the exact observation, not another result', async () => {
  const world = makeWorld();
  const client = await signIn(world.app);
  const projectId = await addProject(client, SHOP.id);
  const firstId = await startReview(client, projectId, C1);
  const store = world.services.store;
  const first = store.getRunReportUnscoped(firstId)!.run;
  const run = store.createRun({ projectId, userId: first.userId, mode: first.mode, commitSha: C1, commitSummary: 'x', commitCommittedAt: null, checksRequested: [{ id: 'session-cookie-httponly', version: '1' }], idempotencyKey: 'mixed-history', snapshotId: 'e'.repeat(64), commitRelations: {} });
  const confirmed = cookieResult('pass'), weak = cookieResult('pass');
  weak.observations[0]!.evidence[0]!.data = {};
  store.saveRunResults(run.id, [confirmed, weak]);
  store.updateRun(run.id, { state: 'complete', reconciled: true });
  const report = store.getRunReport(first.userId, run.id)!;
  const item = store.insertFinding({ projectId, checkId: 'session-cookie-httponly', key: report.checks[0]!.observations[0]!.key, kind: 'failed_assertion', title: 'Cookie', severity: 'high', firstRunId: firstId, lastSeenRunId: firstId, lastSeenCommitSha: C1 });
  const add = (observationId: string | null) => store.addFindingEvent({ findingId: item.id, projectId, runId: run.id, observationId, type: 'verified_fixed', detail: 'Historical verification.' });
  const goodEvent = add(report.checks[0]!.observations[0]!.id);
  const weakEvent = add(report.checks[1]!.observations[0]!.id);
  store.updateFinding(item.id, { status: 'verified_fixed', resolvedRunId: run.id });
  const assistant = findingRecords(store, first.userId, projectId).find((f) => f.id === item.id)!;
  expect(JSON.stringify(assistant)).toContain('session was not confirmed');
  const answer = markLegacyInputLimitations({ content: `[${item.id}] is verified fixed.`, citations: [{ type: 'finding', id: item.id }] }, { reports: [], findings: [assistant] });
  expect(answer.content).toContain('session was not confirmed');
  const exported = await client.get(`/projects/${projectId}/export.md`);
  expect(exported.body).toContain(WEAK_RESULT_NOTE);
  const ambiguousEvent = add(null);
  const record = store.getFinding(first.userId, item.id)!;
  expect(weakResultForEvent(record, report, { ...ambiguousEvent, observationId: 'missing-id' })).toBe('ambiguous');
  const contradictory = { ...report, checks: [{ ...report.checks[0]!, observations: [{ ...report.checks[0]!.observations[0]!, status: 'violated' as const }] }] };
  expect(weakResultForEvent(record, contradictory, goodEvent)).toBe('ambiguous');
  expect(weakResultForEvent(record, contradictory, { ...goodEvent, observationId: 'missing-id' })).toBe('ambiguous');
  expect(weakResultForEvent(record, { ...report, project: { ...report.project, id: 'other-project' } }, goodEvent)).toBe('ambiguous');
  expect(weakResultForEvent({ ...record, finding: { ...record.finding, checkId: 'input-not-logged' } }, null, ambiguousEvent)).toBe('ambiguous');
  expect(weakResultForEvent({ ...record, finding: { ...record.finding, checkId: 'unrelated-check' } }, null, ambiguousEvent)).toBeNull();
  const api = await client.get(`/api/v1/findings/${item.id}`);
  expect(api.status).toBe(200);
  const events = api.json().events;
  expect(events.find((e: { id: string }) => e.id === goodEvent.id).reliabilityWarning).toBeNull();
  expect(events.find((e: { id: string }) => e.id === weakEvent.id).reliabilityWarning).toContain('sign-in was not confirmed');
  expect(events.find((e: { id: string }) => e.id === ambiguousEvent.id).reliabilityWarning).toContain('cannot be identified');
  const page = (await client.get(`/findings/${item.id}`)).body;
  expect(page).toContain('cannot be identified');
  expect(page.match(/sign-in was not confirmed/g)).toHaveLength(1);
  add(report.checks[0]!.observations[0]!.id);
  const confirmedNow = await client.get(`/api/v1/findings/${item.id}`);
  expect(confirmedNow.json().reliabilityWarning).toBeNull();
  expect(confirmedNow.json().events.find((e: { id: string }) => e.id === weakEvent.id).reliabilityWarning).toContain('sign-in was not confirmed');
});

it('warns for an eventless current weak resolution without leaking across users', async () => {
  const world = makeWorld();
  // A finding that cannot be brought in line with its evidence is left as it is, so the pages have to warn.
  delete world.services.reviews.settleFindings;
  const client = await signIn(world.app);
  const other = await signIn(world.app, 'fixture-blake');
  const projectId = await addProject(client, SHOP.id);
  const firstId = await startReview(client, projectId, C1);
  const store = world.services.store;
  const first = store.getRunReportUnscoped(firstId)!.run;
  const run = store.createRun({ projectId, userId: first.userId, mode: first.mode, commitSha: C1, commitSummary: 'x', commitCommittedAt: null, checksRequested: [{ id: 'session-cookie-httponly', version: '1' }], idempotencyKey: 'eventless', snapshotId: 'e'.repeat(64), commitRelations: {} });
  const result = cookieResult('pass');
  result.observations[0]!.evidence = [];
  store.saveRunResults(run.id, [result]);
  store.updateRun(run.id, { state: 'complete', reconciled: true });
  const item = store.insertFinding({ projectId, checkId: 'session-cookie-httponly', key: result.observations[0]!.key, kind: 'failed_assertion', title: 'Cookie', severity: 'high', firstRunId: firstId, lastSeenRunId: firstId, lastSeenCommitSha: C1 });
  store.updateFinding(item.id, { status: 'verified_fixed', resolvedRunId: run.id });
  const api = await client.get(`/api/v1/findings/${item.id}`);
  expect(api.json().reliabilityWarning).toContain('sign-in was not confirmed');
  expect((await other.get(`/api/v1/findings/${item.id}`)).status).toBe(404);
  const missing = store.createRun({ projectId, userId: first.userId, mode: first.mode, commitSha: C1, commitSummary: 'x', commitCommittedAt: null, checksRequested: [{ id: 'session-cookie-httponly', version: '1' }], idempotencyKey: 'missing-observation', snapshotId: 'e'.repeat(64), commitRelations: {} });
  const absent = cookieResult('pass');
  absent.observations = [];
  store.saveRunResults(missing.id, [absent]);
  store.updateRun(missing.id, { state: 'complete', reconciled: true });
  store.updateFinding(item.id, { status: 'verified_fixed', resolvedRunId: missing.id });
  expect((await client.get(`/api/v1/findings/${item.id}`)).json().reliabilityWarning).toContain('cannot be identified');

  const noCheck = store.createRun({ projectId, userId: first.userId, mode: first.mode, commitSha: C1, commitSummary: 'x', commitCommittedAt: null, checksRequested: [], idempotencyKey: 'missing-check', snapshotId: 'e'.repeat(64), commitRelations: {} });
  store.updateRun(noCheck.id, { state: 'complete', reconciled: true });
  store.addFindingEvent({ findingId: item.id, projectId, runId: noCheck.id, observationId: null, type: 'verified_fixed', detail: 'Recorded fix with missing check.' });
  store.updateFinding(item.id, { status: 'verified_fixed', resolvedRunId: noCheck.id });
  expect((await client.get(`/api/v1/findings/${item.id}`)).json().reliabilityWarning).toContain('cannot be identified');
  expect((await client.get(`/findings/${item.id}`)).body).toContain('cannot be identified');
  expect(JSON.stringify(findingRecords(store, first.userId, projectId))).toContain('cannot be identified');
  expect((await client.get(`/projects/${projectId}/export.md`)).body).toContain('cannot be identified');
  expect((await other.get(`/api/v1/findings/${item.id}`)).status).toBe(404);
  const original = store.getRunReport.bind(store);
  const spy = vi.spyOn(store, 'getRunReport').mockImplementation((userId, runId) => runId === noCheck.id ? null : original(userId, runId));
  try {
    expect((await client.get(`/api/v1/findings/${item.id}`)).json().reliabilityWarning).toContain('cannot be identified');
    expect((await client.get(`/findings/${item.id}`)).body).toContain('cannot be identified');
    expect(JSON.stringify(findingRecords(store, first.userId, projectId))).toContain('cannot be identified');
    expect((await client.get(`/projects/${projectId}/export.md`)).body).toContain('cannot be identified');
  } finally {
    spy.mockRestore();
  }
});
