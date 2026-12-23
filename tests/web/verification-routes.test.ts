import { afterEach, expect, it } from 'vitest';
import { C1, C2, SHOP, addProject, closeWorlds, finishRun, makeWorld, signIn, startReview } from './helpers.ts';

afterEach(closeWorlds);

it('presents withdrawn history on owned pages and exports after a later resolution', async () => {
  const world = makeWorld();
  const alex = await signIn(world.app);
  const projectId = await addProject(alex, SHOP.id);
  const oldRun = await startReview(alex, projectId, C1);
  await finishRun(world, alex, oldRun);
  const laterRun = await startReview(alex, projectId, C2);
  await finishRun(world, alex, laterRun);
  const { store } = world.services;
  const finding = store.insertFinding({ projectId, checkId: 'input-not-logged', key: 'test-withdrawal', kind: 'failed_assertion', title: 'Withdrawal case', severity: 'high', firstRunId: oldRun, lastSeenRunId: oldRun, lastSeenCommitSha: C1 });
  const event = { findingId: finding.id, projectId, runId: oldRun, observationId: null };
  const oldEvent = store.addFindingEvent({ ...event, type: 'verified_fixed', detail: 'Old fix claim.' });
  store.addFindingEvent({ ...event, type: 'verification_withdrawn', detail: `Audit withdrawal of verification event ${oldEvent.id}: Audit correction.` });
  store.updateFinding(finding.id, { status: 'verification_required', resolvedRunId: null });
  const project = (await alex.get(`/projects/${projectId}`)).body;
  expect(project).toContain('Verification required (1)');
  expect(project.slice(project.indexOf('<h2>Resolved findings</h2>'))).not.toContain('Withdrawal case');
  expect((await alex.get(`/projects/${projectId}/export.md`)).body).toContain('1 verification required');
  const history = (await alex.get(`/findings/${finding.id}`)).body;
  expect(history).toContain('Verified fixed (invalidated)');
  expect((await alex.get(`/runs/${oldRun}`)).body).toContain('Verified fixed (invalidated)');
  const api = (await alex.get(`/api/v1/findings/${finding.id}`)).json();
  expect(api.events.find((e: { type: string }) => e.type === 'verified_fixed').invalidated).toBe(true);
  store.addFindingEvent({ ...event, runId: laterRun, type: 'verified_fixed', detail: 'Later fix.' });
  store.updateFinding(finding.id, { status: 'verified_fixed', resolvedRunId: laterRun });
  const exportOld = (await alex.get(`/runs/${oldRun}/export.md`)).body;
  expect(exportOld).toContain('Verified fixed (invalidated)');
  expect(exportOld).toContain('Audit correction.');
  expect(exportOld).not.toContain('Withdrawal case** (high): Verified fixed.');
  expect((await alex.get(`/runs/${laterRun}`)).body).toContain('Withdrawal case</a>: Verified fixed. Later fix.');
  const blake = await signIn(world.app, 'fixture-blake');
  for (const url of [`/findings/${finding.id}`, `/api/v1/findings/${finding.id}`, `/runs/${oldRun}/export.md`, `/projects/${projectId}/export.md`]) {
    expect((await blake.get(url)).status, url).toBe(404);
  }
});
