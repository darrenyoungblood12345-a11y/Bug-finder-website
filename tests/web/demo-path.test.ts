import { afterEach, describe, expect, it } from 'vitest';
import {
  C1,
  C2,
  FIXTURE_BANNER,
  SHOP,
  addProject,
  closeWorlds,
  escapeHtml,
  finishRun,
  makeWorld,
  signIn,
  startReview,
} from './helpers.ts';

afterEach(closeWorlds);

describe('demo click path', () => {
  it('runs the full fixture story and keeps a second user out of every record', async () => {
    const world = makeWorld();
    const { app, services } = world;
    const visited: string[] = [];
    const bodies: string[] = [];

    const alex = await signIn(app, 'fixture-alex');
    const projects = await alex.get('/projects');
    expect(projects.status).toBe(200);
    expect(projects.body).toContain(SHOP.fullName);
    bodies.push(projects.body);

    const projectId = await addProject(alex, SHOP.id);
    const projectPage = await alex.get(`/projects/${projectId}`);
    expect(projectPage.body).toContain('No runs yet');
    for (const check of services.reviews.listChecks()) {
      expect(projectPage.body).toContain(escapeHtml(check.notTested));
      // Fixture mode has no model, and this repository no bugfinder.json: those two are left unticked.
      expect(projectPage.body).toContain(`value="${check.ref.id}@${check.ref.version}"${check.needsModel ? '>' : ' checked>'}`);
    }
    expect(projectPage.body).toContain('needs the local model');
    bodies.push(projectPage.body);
    visited.push(`/projects/${projectId}`);

    // First run, on the oldest commit.
    const run1 = await startReview(alex, projectId, C1);
    const run1Page = await finishRun(world, alex, run1);
    const report1 = services.store.getRunReportUnscoped(run1)!;
    expect(run1Page.body).toContain(C1);
    expect(run1Page.body).toContain('>Failed<');
    expect(run1Page.body).toContain('Flagged (suspicion from source)');
    expect(run1Page.body).toContain('Skipped (did not run)');
    expect(run1Page.body).toContain('Mode</dt><dd>fixture');
    const cookieCheck = report1.checks.find((c) => c.checkId === 'session-cookie-httponly')!;
    const violated = cookieCheck.observations.find((o) => o.status === 'violated')!;
    expect(run1Page.body).toContain(escapeHtml(violated.expected));
    expect(run1Page.body).toContain(escapeHtml(violated.observed));
    const evidence = violated.evidence[0]!;
    expect(evidence.redactions.length).toBeGreaterThan(0);
    for (const r of evidence.redactions) expect(run1Page.body).toContain(escapeHtml(r));
    expect(run1Page.body).not.toMatch(/sid=[A-Za-z0-9_-]{8,}/);
    expect(run1Page.body).not.toContain('http-equiv="refresh"');
    bodies.push(run1Page.body);
    visited.push(`/runs/${run1}`);

    const cookieFinding = services.store.listFindings(report1.run.userId, projectId).find((f) => f.checkId === 'session-cookie-httponly')!;
    expect(cookieFinding.status).toBe('open');

    // Second run, on the fix.
    const run2 = await startReview(alex, projectId, C2);
    const run2Page = await finishRun(world, alex, run2);
    expect(run2Page.body).toContain(C2);
    expect(run2Page.body).toContain('>Passed<');
    expect(run2Page.body).toContain(`/findings/${cookieFinding.id}`);
    expect(run2Page.body).toContain(`/projects/${projectId}/compare?base=${run1}&amp;head=${run2}`);
    bodies.push(run2Page.body);
    visited.push(`/runs/${run2}`);

    const findingPage = await alex.get(`/findings/${cookieFinding.id}`);
    expect(findingPage.status).toBe(200);
    expect(findingPage.body).toContain('Verified fixed');
    expect(findingPage.body).toContain('Failed assertion (observed by running the app)');
    expect(findingPage.body).toContain(`/runs/${run1}`);
    expect(findingPage.body).toContain(`/runs/${run2}`);
    expect(findingPage.body.indexOf('Opened')).toBeLessThan(findingPage.body.lastIndexOf('Verified fixed'));
    bodies.push(findingPage.body);
    visited.push(`/findings/${cookieFinding.id}`);

    const compareUrl = `/projects/${projectId}/compare?base=${run1}&head=${run2}`;
    const compare = await alex.get(compareUrl);
    expect(compare.status).toBe(200);
    expect(compare.body).toContain('Verified fixed');
    expect(compare.body).toContain('Not evaluated (not a pass, not a fix)');
    expect(compare.body).toContain('is newer than commit');
    bodies.push(compare.body);
    visited.push(compareUrl);

    const csrf = await alex.csrf();
    const ask = await alex.post(`/projects/${projectId}/assistant/ask`, { _csrf: csrf, question: 'What changed since my last run?' });
    expect(ask.status).toBe(303);
    const assistant = await alex.get(`/projects/${projectId}/assistant`);
    expect(assistant.status).toBe(200);
    expect(assistant.body).toContain('Fixture mode has no model: answers come straight from the records');
    expect(assistant.body).toContain('From the records');
    expect(assistant.body).toContain(`<a href="/runs/${run1}">${run1}</a>`);
    expect(assistant.body).toContain(`<a href="/runs/${run2}">${run2}</a>`);
    bodies.push(assistant.body);
    visited.push(`/projects/${projectId}/assistant`);

    const note = await alex.post(`/projects/${projectId}/notes`, { _csrf: csrf, body: 'Remember to check the logout cookie' });
    expect(note.status).toBe(303);

    for (const body of bodies) expect(body).toContain(FIXTURE_BANNER);

    // Ids the API exposes, to request as the other user.
    const evidenceId = evidence.id;
    const apiUrls = [
      `/api/v1/projects/${projectId}`,
      `/api/v1/runs/${run1}`,
      `/api/v1/findings/${cookieFinding.id}`,
      `/api/v1/evidence/${evidenceId}`,
      `/api/v1/projects/${projectId}/compare?base=${run1}&head=${run2}`,
    ];
    const own = await alex.get(`/api/v1/evidence/${evidenceId}`);
    expect(own.status).toBe(200);

    // Second user: everything of the first user is "not found", exactly like a made-up id.
    const blake = await signIn(app, 'fixture-blake');
    const madeUpPage = await blake.get('/runs/run_doesnotexist0000');
    expect(madeUpPage.status).toBe(404);
    for (const url of visited) {
      const res = await blake.get(url);
      expect(res.status, url).toBe(404);
      expect(res.body, url).toBe(madeUpPage.body);
    }
    const madeUpApi = await blake.get('/api/v1/runs/run_doesnotexist0000');
    expect(madeUpApi.status).toBe(404);
    for (const url of apiUrls) {
      const res = await blake.get(url);
      expect(res.status, url).toBe(404);
      expect(res.body, url).toBe(madeUpApi.body);
    }
    expect((await blake.get('/api/v1/projects')).json().projects).toEqual([]);

    const blakeCsrf = await blake.csrf();
    const runsBefore = services.store.listActiveRuns().length + services.store.listRuns(report1.run.userId, projectId).length;
    const posts: Array<[string, Record<string, string | string[]>]> = [
      [`/projects/${projectId}/reviews`, { _csrf: blakeCsrf, requestToken: 'blake-token-000000000000000000', commitSha: C1, checks: ['session-cookie-httponly@1'] }],
      [`/projects/${projectId}/assistant/ask`, { _csrf: blakeCsrf, question: 'What changed?' }],
      [`/projects/${projectId}/notes`, { _csrf: blakeCsrf, body: 'not mine' }],
      [`/projects/${projectId}/access/refresh`, { _csrf: blakeCsrf }],
    ];
    for (const [url, form] of posts) {
      const res = await blake.post(url, form);
      expect(res.status, url).toBe(404);
      expect(res.body, url).toBe(madeUpPage.body);
    }
    const apiPost = await blake.request('POST', `/api/v1/projects/${projectId}/reviews`, {
      json: { commitSha: C1, checks: [{ id: 'session-cookie-httponly', version: '1' }], requestToken: 'blake-token-111111111111111111' },
      headers: { 'x-csrf-token': blakeCsrf },
    });
    expect(apiPost.status).toBe(404);
    const alexId = report1.run.userId;
    expect(services.store.listActiveRuns().length + services.store.listRuns(alexId, projectId).length).toBe(runsBefore);
    expect(services.store.listAssistantMessages(alexId, projectId).length).toBe(2);
    expect(services.store.listProjectNotes(alexId, projectId).map((n) => n.body)).toEqual(['Remember to check the logout cookie']);
    const blakeUser = services.store.ensureFixtureUser({ login: 'fixture-blake', displayName: 'Blake (fixture user)' });
    expect(services.store.listAssistantMessages(blakeUser.id, projectId)).toEqual([]);
    expect(services.store.listProjectNotes(blakeUser.id, projectId)).toEqual([]);
  });
});
