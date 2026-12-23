import { afterEach, expect, it } from 'vitest';
import { C1, C2, C3, SHOP, addProject, closeWorlds, makeWorld, signIn, startReview } from './helpers.ts';
import { cookieResult, SESSION_CONFIRMED } from '../reviews/helpers.ts';

afterEach(closeWorlds);

it('discloses unconfirmed session passes and mixed results without discrediting violations', async () => {
  const world = makeWorld();
  const client = await signIn(world.app);
  const projectId = await addProject(client, SHOP.id);
  const originalId = await startReview(client, projectId, C1);
  const original = world.services.store.getRunReportUnscoped(originalId)!.run;
  function create(sha: string, confirmed: boolean, mixed: boolean) {
    const check = { id: 'session-cookie-httponly', version: '1' };
    const run = world.services.store.createRun({ projectId, userId: original.userId, mode: original.mode, commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [check], idempotencyKey: `session-reliability-${sha}`, snapshotId: 'e'.repeat(64), commitRelations: {} });
    const result = cookieResult(mixed ? 'fail' : 'pass');
    const satisfied = cookieResult('pass').observations[0]!;
    satisfied.key = 'satisfied';
    if (confirmed) satisfied.evidence[0]!.data = SESSION_CONFIRMED;
    else satisfied.evidence[0]!.data = {};
    result.observations = mixed ? [cookieResult('fail').observations[0]!, satisfied] : [satisfied];
    world.services.store.saveRunResults(run.id, [result]);
    world.services.store.updateRun(run.id, { state: 'complete', reconciled: true });
    return run.id;
  }
  const base = create(C1, true, false);
  const head = create(C2, false, true);
  const weakPass = create(C3, false, false);
  const passApi = (await client.get(`/api/v1/runs/${weakPass}`)).json().checks[0];
  expect(passApi.reliability).toBe('unconfirmed_session_negative_evidence');
  expect(passApi.observations[0].reliable).toBe(false);
  const passExport = (await client.get(`/runs/${weakPass}/export`)).body;
  expect(passExport).toContain('Checks without a reliable verdict');
  expect(passExport).toContain('no check gave a reliable verdict');
  const run = (await client.get(`/api/v1/runs/${head}`)).json().checks[0];
  expect(run.reliability).toBe('unconfirmed_session_negative_evidence');
  expect(run.observations.map((o: { reliable: boolean }) => o.reliable)).toEqual([true, false]);
  const query = `?base=${base}&head=${head}`;
  const cmp = (await client.get(`/api/v1/projects/${projectId}/compare${query}`)).json().checks[0];
  expect(cmp.base.reliability).toBe('normal');
  expect(cmp.base.reliabilityWarning).toBeNull();
  expect(cmp.head.reliability).toBe('unconfirmed_session_negative_evidence');
  expect((await client.get(`/projects/${projectId}/compare${query}`)).body).toContain('sign-in was not confirmed');
  expect((await client.get(`/runs/${head}`)).body).toContain('sign-in was not confirmed');
  expect((await client.get(`/runs/${head}/export`)).body).toContain('sign-in was not confirmed');
});
