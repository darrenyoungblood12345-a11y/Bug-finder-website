import { afterEach, describe, expect, it } from 'vitest';
import { C1, C2, SHOP, addProject, closeWorlds, finishRun, makeWorld, signIn, startReview } from './helpers.ts';
import { cookieResult } from '../reviews/helpers.ts';

afterEach(closeWorlds);

describe('JSON API', () => {
  it('exposes legacy reliability on comparison sides even without observations and enforces ownership', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const originalId = await startReview(alex, projectId, C1);
    const original = world.services.store.getRunReportUnscoped(originalId)!.run;
    const check = { id: 'input-not-logged', version: '1' };
    const create = (sha: string, token: string) => {
      const run = world.services.store.createRun({ projectId, userId: original.userId, mode: original.mode, commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [check], idempotencyKey: token, snapshotId: 'e'.repeat(64), commitRelations: {} });
      world.services.store.saveRunResults(run.id, [{ check, kind: 'assertion', outcome: 'pass', summary: 'historical summary', reason: null, observations: [], duration_ms: 1 }]);
      world.services.store.updateRun(run.id, { state: 'complete', reconciled: true });
      return run.id;
    };
    const base = create(C1, 'comparison-legacy-base-token');
    const head = create(C2, 'comparison-legacy-head-token');
    const url = `/api/v1/projects/${projectId}/compare?base=${base}&head=${head}`;
    const response = await alex.get(url);
    expect(response.status).toBe(200);
    const result = response.json().checks[0];
    expect(result.observations).toEqual([]);
    expect(result.base).toMatchObject({ outcome: 'pass', summary: 'historical summary', reliability: 'unreliable_legacy_pass', reliabilityWarning: expect.stringContaining('satisfied') });
    expect(result.head.reliability).toBe('unreliable_legacy_pass');
    const blake = await signIn(world.app, 'fixture-blake');
    expect((await blake.get(url)).status).toBe(404);
  });

  it.each(['1', '2', '3', '4'])('labels mixed input observations for v%s without changing stored data', async (version) => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const run = await startReview(alex, projectId, C1);
    await finishRun(world, alex, run);
    const mixed = cookieResult('fail');
    mixed.check = { id: 'input-not-logged', version };
    mixed.observations.push({ ...cookieResult('pass').observations[0]!, key: 'another-input' });
    world.services.store.saveRunResults(run, [mixed]);
    const response = await alex.get(`/api/v1/runs/${run}`);
    const result = response.json().checks.find((c: { checkId: string }) => c.checkId === 'input-not-logged');
    expect(result.outcome).toBe('fail');
    expect(result.summary).toBe(mixed.summary);
    expect(result.reliability).toBe(version === '4' ? 'normal' : 'unreliable_legacy_negative_evidence');
    expect(result.reliabilityWarning).toEqual(version === '4' ? null : expect.stringContaining('satisfied'));
    expect(result.observations.map((o: { reliable: boolean }) => o.reliable)).toEqual([true, version === '4']);
    const blake = await signIn(world.app, 'fixture-blake');
    expect((await blake.get(`/api/v1/runs/${run}`)).status).toBe(404);
  });

  it.each(['1', '2', '3', '4'])('adds reliability to stored input pass version %s without altering the report', async (version) => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const run = await startReview(alex, projectId, C1);
    await finishRun(world, alex, run);
    world.services.store.saveRunResults(run, [{ check: { id: 'input-not-logged', version }, kind: 'assertion', outcome: 'pass', summary: 'Historical pass', reason: null, observations: [], duration_ms: 1 }]);
    const response = await alex.get(`/api/v1/runs/${run}`);
    expect(response.status).toBe(200);
    const report = response.json();
    expect(report.run.id).toBe(run);
    expect(report.project.id).toBe(projectId);
    const result = report.checks.find((c: { checkId: string }) => c.checkId === 'input-not-logged');
    expect(result.outcome).toBe('pass');
    expect(result.observations).toEqual([]);
    expect(result.reliability).toEqual(version === '4' ? 'normal' : 'unreliable_legacy_pass');
  });

  it('never shows what the lab recognizes a flagged line by, on a page, in an export or through the API', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const runs = [await startReview(alex, projectId, C1), await startReview(alex, projectId, C2)];
    const lineId = `0123abcd.${'5'.repeat(32)}`;
    for (const run of runs) {
      await finishRun(world, alex, run);
      const flagged = cookieResult('fail');
      flagged.observations[0]!.evidence = [{ type: 'source_excerpt', summary: '.env, line 1', data: { path: '.env', line: 1, text: 'DB_PASSWORD=[redacted]', line_id: lineId, copies: 7, secret: true }, redactions: [] }];
      world.services.store.saveRunResults(run, [flagged]);
    }
    const stored = world.services.store.getRunReportUnscoped(runs[0]!)!.checks.flatMap((c) => c.observations.flatMap((o) => o.evidence)).find((e) => e.data.line_id === lineId)!;
    for (const url of [
      `/api/v1/runs/${runs[0]}`, `/api/v1/evidence/${stored.id}`, `/api/v1/projects/${projectId}/compare?base=${runs[0]}&head=${runs[1]}`,
      `/runs/${runs[0]}`, `/runs/${runs[0]}/export`, `/projects/${projectId}/compare?base=${runs[0]}&head=${runs[1]}`,
    ]) {
      const { status, body } = await alex.get(url);
      expect([url, status]).toEqual([url, 200]);
      expect([url, body.includes('.env, line 1')]).toEqual([url, true]);
      expect(body).not.toMatch(/line_id|0123abcd|copies|&quot;secret|"secret/);
    }
  });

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
    expect(cookieCheck.reliability).toBe('normal');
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
