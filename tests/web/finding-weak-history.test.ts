import { afterEach, expect, it } from 'vitest';
import { C1, C2, C3, SHOP, addProject, closeWorlds, makeWorld, signIn, startReview } from './helpers.ts';
import { cookieResult } from '../reviews/helpers.ts';
import { WEAK_RESULT_NOTE } from '../../src/reviews/disposition.ts';
import { UNCONFIRMED_SESSION_WARNING } from '../../src/reviews/reliability.ts';

afterEach(closeWorlds);

it('qualifies only weak historical fix events, even after a confirmed fix', async () => {
  const world = makeWorld();
  const client = await signIn(world.app);
  const other = await signIn(world.app, 'fixture-blake');
  const projectId = await addProject(client, SHOP.id);
  const firstId = await startReview(client, projectId, C1);
  const store = world.services.store;
  const first = store.getRunReportUnscoped(firstId)!.run;
  const makeRun = (sha: string, weak: boolean) => {
    const run = store.createRun({ projectId, userId: first.userId, mode: first.mode, commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [{ id: 'session-cookie-httponly', version: '1' }], idempotencyKey: `history-${sha}`, snapshotId: 'e'.repeat(64), commitRelations: {} });
    const result = cookieResult('pass');
    if (weak) {
      result.observations[0]!.evidence[0]!.data = { private_marker: 'hidden-evidence-marker' };
      result.observations.push(cookieResult('fail', { otherKeyViolated: true }).observations[0]!);
      result.outcome = 'fail';
    }
    store.saveRunResults(run.id, [result]);
    store.updateRun(run.id, { state: 'complete', reconciled: true });
    return store.getRunReport(first.userId, run.id)!;
  };
  const weak = makeRun(C2, true), confirmed = makeRun(C3, false);
  const item = store.insertFinding({ projectId, checkId: 'session-cookie-httponly', key: weak.checks[0]!.observations[0]!.key, kind: 'failed_assertion', title: 'Cookie', severity: 'high', firstRunId: firstId, lastSeenRunId: firstId, lastSeenCommitSha: C1 });
  store.updateFinding(item.id, { status: 'verified_fixed', resolvedRunId: confirmed.run.id });
  const add = (runId: string, observationId: string | null, type: 'verified_fixed' | 'observed_again', detail: string) => store.addFindingEvent({ findingId: item.id, projectId, runId, observationId, type, detail });
  const old = add(weak.run.id, weak.checks[0]!.observations[0]!.id, 'verified_fixed', 'Historical fix.');
  const valid = add(confirmed.run.id, confirmed.checks[0]!.observations[0]!.id, 'verified_fixed', 'Confirmed fix.');
  const observed = add(weak.run.id, weak.checks[0]!.observations[0]!.id, 'observed_again', 'Observed violation.');
  const api = await client.get(`/api/v1/findings/${item.id}`);
  expect(api.status).toBe(200);
  const events = api.json().events;
  expect(events.find((e: { id: string }) => e.id === old.id).reliabilityWarning).toBe(`${WEAK_RESULT_NOTE} ${UNCONFIRMED_SESSION_WARNING}`);
  expect(events.find((e: { id: string }) => e.id === valid.id).reliabilityWarning).toBeNull();
  expect(events.find((e: { id: string }) => e.id === observed.id).reliabilityWarning).toBeNull();
  expect(api.body).not.toContain('hidden-evidence-marker');
  const page = await client.get(`/findings/${item.id}`);
  expect(page.status).toBe(200);
  expect(page.body).toContain(WEAK_RESULT_NOTE);
  expect(page.body.match(/could report the item satisfied/g)).toHaveLength(1);
  expect(page.body).not.toContain('hidden-evidence-marker');
  expect((await other.get(`/findings/${item.id}`)).status).toBe(404);
  expect((await other.get(`/api/v1/findings/${item.id}`)).status).toBe(404);
});
