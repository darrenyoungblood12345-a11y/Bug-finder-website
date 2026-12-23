import { afterEach, describe, expect, it } from 'vitest';
import { LabRejectedError } from '../../src/core/errors.ts';
import { scriptedLab } from '../reviews/helpers.ts';
import { C1, C2, SHOP, addProject, closeWorlds, formValue, makeWorld, reviewForm, signIn, userIdOf } from './helpers.ts';

afterEach(closeWorlds);

const COOKIE = { id: 'session-cookie-httponly', version: '1' };
const SOURCE = { id: 'cookie-flags-source', version: '1' };

describe('review-token-replays-different-commit-or-checks: the form and the API', () => {
  it('a reused form with another commit is refused, keeps the new selection and offers a fresh token', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const form = await reviewForm(alex, projectId, C1);
    const first = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    expect(first.status).toBe(303);
    const firstRun = first.location;

    // The same form, sent again unchanged, still replays the run.
    expect((await alex.post(`/projects/${projectId}/reviews`, { ...form })).location).toBe(firstRun);

    const changed = await alex.post(`/projects/${projectId}/reviews`, { ...form, commitSha: C2, checks: ['session-cookie-httponly@1'] });
    expect(changed.status).toBe(400);
    expect(changed.body).toContain('different commit or set of checks');
    expect(changed.body).toContain(`<option value="${C2}" selected>`);
    expect(changed.body).not.toContain(`<option value="${C1}" selected>`);
    expect(changed.body).toContain('value="session-cookie-httponly@1" checked>');
    expect(changed.body).toContain('value="cookie-flags-source@1">');
    const fresh = formValue(changed.body, 'requestToken');
    expect(fresh).not.toBe(form.requestToken);

    const retried = await alex.post(`/projects/${projectId}/reviews`, { ...form, requestToken: fresh, commitSha: C2, checks: ['session-cookie-httponly@1'] });
    expect(retried.status).toBe(303);
    expect(retried.location).not.toBe(firstRun);
    const runId = retried.location!.slice('/runs/'.length);
    const report = (await alex.get(`/api/v1/runs/${runId}`)).json();
    expect(report.run.commitSha).toBe(C2);
    expect(report.run.checksRequested).toEqual([COOKIE]);
  });

  it('the API refuses a reused token with a different payload', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const csrf = await alex.csrf();
    const body = { commitSha: C1, checks: [COOKIE], requestToken: 'api-token-reuse-000000000000' };
    const url = `/api/v1/projects/${projectId}/reviews`;
    expect((await alex.request('POST', url, { json: body, headers: { 'x-csrf-token': csrf } })).status).toBe(201);
    const changed = await alex.request('POST', url, { json: { ...body, checks: [COOKIE, SOURCE] }, headers: { 'x-csrf-token': csrf } });
    expect(changed.status).toBe(400);
    expect(changed.json().error.message).toContain('different commit or set of checks');
    expect((await alex.get(`/api/v1/projects/${projectId}`)).json().runs).toHaveLength(1);
  });
});

describe('concurrent-api-review-replays-both-report-created: the API status code', () => {
  it('two concurrent identical requests get one 201 and one 200 for the same run', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const csrf = await alex.csrf();
    // Slow GitHub down so that both requests are inside startReview at the same time.
    const github = world.services.github;
    const getCommit = github.getCommit.bind(github);
    github.getCommit = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return getCommit(...args);
    };
    const body = { commitSha: C1, checks: [COOKIE], requestToken: 'api-token-concurrent-00000000' };
    const url = `/api/v1/projects/${projectId}/reviews`;
    const [a, b] = await Promise.all([
      alex.request('POST', url, { json: body, headers: { 'x-csrf-token': csrf } }),
      alex.request('POST', url, { json: body, headers: { 'x-csrf-token': csrf } }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.json().run.id).toBe(b.json().run.id);
  });
});

describe('a review the lab refuses', () => {
  it.each([
    ['nobody opened it', false],
    ['somebody opened it meanwhile', true],
  ])('%s: it is listed as incomplete, and the page says so', async (_name, opened) => {
    const lab = scriptedLab();
    let refuse!: () => void;
    let reached!: () => void;
    const submitting = new Promise<void>((resolve) => (reached = resolve));
    const answer = new Promise<void>((resolve) => (refuse = resolve));
    lab.submit = async () => {
      reached();
      await answer;
      throw new LabRejectedError('check_not_allowed', 'No.');
    };
    const world = makeWorld({ lab });
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const response = alex.post(`/projects/${projectId}/reviews`, { ...(await reviewForm(alex, projectId, C1)) });
    await submitting;
    const [run] = world.services.store.listRuns(userIdOf(world, alex), projectId);
    if (opened) expect((await alex.get(`/runs/${run!.id}`)).status).toBe(200);
    // The API names the run while the lab has not answered yet.
    expect((await alex.get(`/api/v1/projects/${projectId}`)).json().runs).toMatchObject([{ id: run!.id, state: 'queued' }]);
    refuse();
    const page = await response;
    expect(page.status).toBe(502);
    expect(page.body).toContain('The lab refused this review (check_not_allowed), so it did not run.');
    expect(page.body).not.toContain('Nothing was recorded');
    expect(page.body).toContain('It is listed below as incomplete.');
    expect(page.body).toContain(`/runs/${run!.id}`);
    const shown = await alex.get(`/runs/${run!.id}`);
    expect(shown.status).toBe(200);
    expect(shown.body).toContain('lab_refused');
  });

  it('the API names the refused run again for the same token, and it can be read', async () => {
    const lab = scriptedLab();
    lab.submit = async () => {
      throw new LabRejectedError('check_not_allowed', 'No.');
    };
    const world = makeWorld({ lab });
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const headers = { 'x-csrf-token': await alex.csrf() };
    const json = { commitSha: C1, checks: [COOKIE], requestToken: 'api-token-refused-0000000000' };
    const url = `/api/v1/projects/${projectId}/reviews`;
    const refused = await alex.request('POST', url, { json, headers });
    expect(refused.status).toBe(502);
    expect(refused.json().error.message).toBe('The lab refused the job (check_not_allowed), so the review did not run. It is recorded as incomplete.');
    const again = await alex.request('POST', url, { json, headers });
    expect(again.status).toBe(200);
    expect(again.json().run).toMatchObject({ state: 'failed', failure: { code: 'lab_refused' } });
    expect((await alex.get(`/api/v1/runs/${again.json().run.id}`)).status).toBe(200);
  });
});
