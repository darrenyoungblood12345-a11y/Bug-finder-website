import { afterEach, expect, it } from 'vitest';
import { NOTES, addProject, closeWorlds, finishRun, makeWorld, signIn, startReview } from './helpers.ts';

afterEach(closeWorlds);

const CHECK = 'committed-secrets@1';
const [, WITH_PASSWORD, FROM_ENVIRONMENT] = NOTES.commits.map((commit) => commit.sha) as [string, string, string];
/** The password in the demo commit, which no page may show. */
const PASSWORD = 'harbor-7-lantern';

it('shows a committed password as a finding without its value, and closes it once it is gone', async () => {
  const world = makeWorld();
  const { store } = world.services;
  const alex = await signIn(world.app);
  const projectId = await addProject(alex, NOTES.id);

  const first = await startReview(alex, projectId, WITH_PASSWORD, [CHECK]);
  const page = (await finishRun(world, alex, first)).body;
  expect(page).toContain('Committed secrets');
  expect(page).toContain('Flagged (suspicion from source)');
  expect(page).toContain('app.py, line 9');
  expect(page).toContain('under the name EXPORT_PASSWORD');
  expect(page).toContain('First revoke it');

  const userId = store.getRunReportUnscoped(first)!.run.userId;
  const finding = () => store.listFindings(userId, projectId)[0]!;
  expect(finding()).toMatchObject({ checkId: 'committed-secrets', kind: 'source_suspicion', status: 'open' });

  const pages = [`/runs/${first}/export.md`, `/findings/${finding().id}`, `/projects/${projectId}`, `/projects/${projectId}/export.md`, `/api/v1/runs/${first}`];
  for (const path of pages) {
    const res = await alex.get(path);
    expect(res.status, path).toBe(200);
    expect(res.body, path).not.toContain('harbor');
  }
  expect(page).not.toContain(PASSWORD);

  const second = await startReview(alex, projectId, FROM_ENVIRONMENT, [CHECK]);
  expect((await finishRun(world, alex, second)).body).toContain('Nothing flagged (not proof of absence)');
  expect(finding().status).toBe('no_longer_flagged');
});
