import { afterEach, describe, expect, it } from 'vitest';
import { C1, C2, SHOP, addProject, closeWorlds, formValue, makeWorld, reviewForm, signIn } from './helpers.ts';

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
