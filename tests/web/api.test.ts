import { afterEach, describe, expect, it } from 'vitest';
import { C1, C2, SHOP, addProject, closeWorlds, finishRun, makeWorld, signIn, startReview } from './helpers.ts';

afterEach(closeWorlds);

describe('JSON API', () => {
  it('serves runs, comparisons and starts reviews with the CSRF header', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const run1 = await startReview(alex, projectId, C1);
    await finishRun(world, alex, run1);
    const csrf = await alex.csrf();

    const list = await alex.get('/api/v1/projects');
    expect(list.status).toBe(200);
    expect(list.json().projects.map((p: { id: string }) => p.id)).toEqual([projectId]);

    const run = await alex.get(`/api/v1/runs/${run1}`);
    expect(run.status).toBe(200);
    expect(String(run.headers['content-type'])).toContain('application/json');
    expect(run.headers['cache-control']).toBe('no-store');
    const report = run.json();
    expect(report.run.id).toBe(run1);
    expect(report.run.commitSha).toBe(C1);
    expect(report.project.id).toBe(projectId);
    const cookieCheck = report.checks.find((c: { checkId: string }) => c.checkId === 'session-cookie-httponly');
    expect(cookieCheck.outcome).toBe('fail');
    const evidenceId = cookieCheck.observations[0].evidence[0].id;
    const evidence = await alex.get(`/api/v1/evidence/${evidenceId}`);
    expect(evidence.status).toBe(200);
    expect(evidence.json().evidence.redactions.length).toBeGreaterThan(0);

    const body = { commitSha: C2, checks: [{ id: 'session-cookie-httponly', version: '1' }, { id: 'cookie-flags-source', version: '1' }], requestToken: 'api-request-token-000000000000' };
    const created = await alex.request('POST', `/api/v1/projects/${projectId}/reviews`, { json: body, headers: { 'x-csrf-token': csrf } });
    expect(created.status).toBe(201);
    const run2 = created.json().run.id as string;
    expect(run2).toMatch(/^run_/);
    const again = await alex.request('POST', `/api/v1/projects/${projectId}/reviews`, { json: body, headers: { 'x-csrf-token': csrf } });
    expect(again.status).toBe(200);
    expect(again.json().run.id).toBe(run2);

    await finishRun(world, alex, run2);
    const project = await alex.get(`/api/v1/projects/${projectId}`);
    expect(project.json().runs.map((r: { id: string }) => r.id)).toEqual([run2, run1]);
    expect(project.json().findings.length).toBeGreaterThan(0);

    const comparison = await alex.get(`/api/v1/projects/${projectId}/compare?base=${run1}&head=${run2}`);
    expect(comparison.status).toBe(200);
    const cmp = comparison.json();
    expect(cmp.relation).toBe('ahead');
    const cookieCmp = cmp.checks.find((c: { check: { id: string } }) => c.check.id === 'session-cookie-httponly');
    expect(cookieCmp.observations[0].change).toBe('fixed');
    const finding = await alex.get(`/api/v1/findings/${cookieCmp.observations[0].findingId}`);
    expect(finding.status).toBe(200);
    expect(finding.json().finding.status).toBe('verified_fixed');

    const invalid = await alex.request('POST', `/api/v1/projects/${projectId}/reviews`, {
      json: { commitSha: C2, checks: [{ id: 'not-a-check', version: '1' }], requestToken: 'api-request-token-111111111111' },
      headers: { 'x-csrf-token': csrf },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.json().error.code).toBe('invalid_request');
  });

  it('answers malformed ids with 404 or 400', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const notFound = await alex.get('/api/v1/runs/run_doesnotexist0000');
    expect(notFound.status).toBe(404);
    expect(notFound.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
    for (const url of ['/api/v1/runs/..%2F..%2Fetc', '/api/v1/findings/RUN_X', '/api/v1/evidence/evd_', `/api/v1/projects/${projectId}x`, '/api/v1/nothing-here']) {
      const res = await alex.get(url);
      expect(res.status, url).toBe(404);
      expect(res.json().error.code).toBe('not_found');
    }
    const badQuery = await alex.get(`/api/v1/projects/${projectId}/compare?base=1&head=2`);
    expect(badQuery.status).toBe(400);
    expect(badQuery.json().error.code).toBe('invalid_request');
  });
});
