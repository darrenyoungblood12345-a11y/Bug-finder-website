import { afterEach, describe, expect, it } from 'vitest';
import type { CommitInfo, GitHubProvider, RepoRef } from '../../src/core/ports.ts';
import { createFixtureGitHubProvider } from '../../src/github/index.ts';
import { C1, Client, SHOP, addProject, closeWorlds, finishRun, formValue, makeWorld, signIn, startReview, userIdOf } from './helpers.ts';

afterEach(closeWorlds);

const SCRIPT = '<script>alert(1)</script>';
const IMG = '"><img src=x onerror=1>';
const SCRIPT_ESCAPED = '&lt;script&gt;alert(1)&lt;/script&gt;';
const IMG_ESCAPED = '&quot;&gt;&lt;img src=x onerror=1&gt;';

const CSP = "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function hostileGitHub(): GitHubProvider {
  const base = createFixtureGitHubProvider();
  const repo: RepoRef = { id: 777001, fullName: `hostile/${SCRIPT}${IMG}`, private: false, defaultBranch: 'main', installationId: null };
  const commit: CommitInfo = { sha: 'e'.repeat(40), summary: `Fix ${SCRIPT} and ${IMG}`, authorName: 'Example', committedAt: '2026-12-01T00:00:00.000Z' };
  return {
    ...base,
    async listAuthorizedRepos() {
      return { installationCount: 1, repos: [repo], notApproved: [{ ...repo, id: 777002, fullName: `other/${SCRIPT}` }] };
    },
    async checkRepoAccess(_userId, repoId) {
      return repoId === repo.id ? repo : null;
    },
    async listCommits() {
      return [commit];
    },
  };
}

describe('CSRF', () => {
  it('refuses every state-changing request without the session token, and with another session token', async () => {
    const world = makeWorld();
    const { services } = world;
    const alex = await signIn(world.app, 'fixture-alex');
    const projectId = await addProject(alex, SHOP.id);
    const runId = await startReview(alex, projectId, C1);
    await finishRun(world, alex, runId);
    const alexCsrf = await alex.csrf();
    await alex.post(`/projects/${projectId}/notes`, { _csrf: alexCsrf, body: 'existing note' });
    const userId = userIdOf(world, alex);
    const noteId = services.store.listProjectNotes(userId, projectId)[0]!.id;

    const blake = await signIn(world.app, 'fixture-blake');
    const otherToken = await blake.csrf();

    const form = { requestToken: 'csrf-test-token-0000000000000000', commitSha: C1, checks: ['session-cookie-httponly@1'] };
    const posts: Array<[string, Record<string, string | string[]>]> = [
      ['/projects', { repoId: String(SHOP.id) }],
      [`/projects/${projectId}/reviews`, form],
      [`/projects/${projectId}/access/refresh`, {}],
      [`/projects/${projectId}/assistant/ask`, { question: 'What changed?' }],
      [`/projects/${projectId}/notes`, { body: 'should not be stored' }],
      [`/projects/${projectId}/notes/${noteId}/delete`, {}],
      ['/agent/ask', { question: 'What changed?' }],
      ['/auth/logout', {}],
    ];
    const snapshot = () => ({
      runs: services.store.listRuns(userId, projectId).length,
      projects: services.store.listProjects(userId, 'fixture').length,
      messages: services.store.listAssistantMessages(userId, projectId).length,
      notes: services.store.listProjectNotes(userId, projectId).length,
      personalMessages: services.store.listPersonalAgentMessages(userId).length,
    });
    const before = snapshot();
    for (const [url, body] of posts) {
      const without = await alex.post(url, body);
      expect(without.status, `${url} without token`).toBe(403);
      const wrong = await alex.post(url, { ...body, _csrf: otherToken });
      expect(wrong.status, `${url} with another session's token`).toBe(403);
      const header = await alex.request('POST', url, { form: body, headers: { 'x-csrf-token': otherToken } });
      expect(header.status, `${url} with another session's header`).toBe(403);
    }
    const api = await alex.request('POST', `/api/v1/projects/${projectId}/reviews`, {
      json: { commitSha: C1, checks: [{ id: 'session-cookie-httponly', version: '1' }], requestToken: 'csrf-test-token-1111111111111111' },
    });
    expect(api.status).toBe(403);
    expect(api.json().error.code).toBe('csrf_failed');
    const apiWrong = await alex.request('POST', `/api/v1/projects/${projectId}/reviews`, {
      json: { commitSha: C1, checks: [{ id: 'session-cookie-httponly', version: '1' }], requestToken: 'csrf-test-token-2222222222222222' },
      headers: { 'x-csrf-token': otherToken },
    });
    expect(apiWrong.status).toBe(403);
    expect(snapshot()).toEqual(before);
    // Still signed in: the logout without a token did nothing.
    expect((await alex.get('/projects')).status).toBe(200);
  });

  it('protects the fixture sign-in form with a double-submit token', async () => {
    const world = makeWorld();
    const client = new Client(world.app);
    const page = await client.get('/');
    const token = formValue(page.body, '_csrf');
    const signInCookie = page.cookies.find((c) => c.name === 'bf_signin_csrf')!;
    expect(signInCookie.httpOnly).toBe(true);
    expect(signInCookie.sameSite).toBe('Strict');

    expect((await client.post('/auth/fixture', { login: 'fixture-alex' })).status).toBe(403);
    expect((await client.post('/auth/fixture', { login: 'fixture-alex', _csrf: 'x'.repeat(43) })).status).toBe(403);
    const stranger = new Client(world.app);
    const noCookie = await stranger.post('/auth/fixture', { login: 'fixture-alex', _csrf: token });
    expect(noCookie.status).toBe(403);
    expect(noCookie.cookies.find((c) => c.name === world.services.auth.cookieName)).toBeUndefined();
    expect((await client.get('/projects')).status).toBe(303);

    const ok = await client.post('/auth/fixture', { login: 'fixture-alex', _csrf: token });
    expect(ok.status).toBe(303);
  });
});

describe('escaping', () => {
  it('escapes repository names, commit summaries and notes', async () => {
    const world = makeWorld({ github: hostileGitHub() });
    const alex = await signIn(world.app);
    const projects = await alex.get('/projects');
    expect(projects.body).not.toContain(SCRIPT);
    expect(projects.body).not.toContain('<img');
    expect(projects.body).not.toContain(IMG);
    expect(projects.body).toContain(SCRIPT_ESCAPED);
    expect(projects.body).toContain(IMG_ESCAPED);

    const projectId = await addProject(alex, 777001);
    const page = await alex.get(`/projects/${projectId}`);
    expect(page.status).toBe(200);
    expect(page.body).not.toContain(SCRIPT);
    expect(page.body).not.toContain('<img');
    expect(page.body).toContain(SCRIPT_ESCAPED);
    expect(page.body).toContain(IMG_ESCAPED);
    expect(page.body).toContain(`Fix ${SCRIPT_ESCAPED} and ${IMG_ESCAPED}`);

    const csrf = formValue(page.body, '_csrf');
    await alex.post(`/projects/${projectId}/notes`, { _csrf: csrf, body: `note ${SCRIPT} ${IMG}` });
    await alex.post(`/projects/${projectId}/assistant/ask`, { _csrf: csrf, question: `why ${SCRIPT}?` });
    const assistant = await alex.get(`/projects/${projectId}/assistant`);
    expect(assistant.body).not.toContain(SCRIPT);
    expect(assistant.body).not.toContain('<img');
    expect(assistant.body).toContain(`note ${SCRIPT_ESCAPED} ${IMG_ESCAPED}`);
    expect(assistant.body).toContain(`why ${SCRIPT_ESCAPED}?`);
  });
});

describe('unauthenticated access, headers and static files', () => {
  it('redirects pages, answers 401 on the API and serves health and the stylesheet', async () => {
    const world = makeWorld();
    const client = new Client(world.app);
    for (const url of ['/projects', '/projects/prj_doesnotexist0000', '/runs/run_doesnotexist0000', '/findings/fnd_doesnotexist0000', '/projects/prj_doesnotexist0000/assistant', '/agent']) {
      const res = await client.get(url);
      expect(res.status, url).toBe(303);
      expect(res.location, url).toBe('/');
    }
    const post = await client.post('/projects', { repoId: '1' });
    expect(post.status).toBe(303);
    expect(post.location).toBe('/');

    for (const url of ['/api/v1/projects', '/api/v1/runs/run_doesnotexist0000', '/api/v1/evidence/evd_doesnotexist0000']) {
      const res = await client.get(url);
      expect(res.status, url).toBe(401);
      expect(res.json().error.code).toBe('auth_required');
      expect(typeof res.json().error.message).toBe('string');
    }
    const apiPost = await client.request('POST', '/api/v1/projects/prj_doesnotexist0000/reviews', { json: {} });
    expect(apiPost.status).toBe(401);

    const health = await client.get('/healthz');
    expect(health.status).toBe(200);
    expect(health.json()).toEqual({ ok: true, mode: 'fixture' });

    const home = await client.get('/');
    expect(home.headers['content-security-policy']).toBe(CSP);
    expect(home.headers['x-content-type-options']).toBe('nosniff');
    expect(home.headers['referrer-policy']).toBe('no-referrer');
    expect(home.headers['x-frame-options']).toBe('DENY');
    expect(home.headers['cache-control']).toBe('no-store');
    expect(home.body).not.toMatch(/<script(?![^>]*src=)/);
    expect(home.body).not.toContain('style="');

    const css = await client.get('/static/style.css');
    expect(css.status).toBe(200);
    expect(String(css.headers['content-type'])).toContain('text/css');
    expect(css.headers['cache-control']).not.toBe('no-store');
    expect(css.headers['x-content-type-options']).toBe('nosniff');
    expect(css.body).toContain('.badge--fail');

    expect((await client.get('/static/../package.json')).status).toBe(404);
    expect((await client.get('/no-such-page')).status).toBe(404);

    const signedIn = await signIn(world.app);
    const session = (await signedIn.get('/')).status;
    expect(session).toBe(303);
  });

  it('sets the session cookie HttpOnly and SameSite=Lax, and signing out clears it', async () => {
    const world = makeWorld();
    const client = new Client(world.app);
    const page = await client.get('/');
    const res = await client.post('/auth/fixture', { _csrf: formValue(page.body, '_csrf'), login: 'fixture-alex' });
    const cookie = res.cookies.find((c) => c.name === world.services.auth.cookieName)!;
    expect(cookie).toBeDefined();
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.sameSite).toBe('Lax');
    expect(cookie.path).toBe('/');
    const value = cookie.value;

    const projects = await client.get('/projects');
    expect(projects.headers['cache-control']).toBe('no-store');
    expect(projects.headers['content-security-policy']).toBe(CSP);
    const out = await client.post('/auth/logout', { _csrf: formValue(projects.body, '_csrf') });
    expect(out.status).toBe(303);
    expect(world.services.auth.authenticate(value)).toBeNull();
    expect((await client.get('/projects')).status).toBe(303);
  });

  it('answers malformed input with 400/404 and never a stack trace', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const csrf = await alex.csrf();
    expect((await alex.get('/runs/not-an-id')).status).toBe(404);
    expect((await alex.get('/findings/run_wrongprefix0000')).status).toBe(404);
    expect((await alex.get(`/projects/${projectId}/compare?base=x&head=y`)).status).toBe(400);
    const badCheck = await alex.post(`/projects/${projectId}/reviews`, { _csrf: csrf, requestToken: 'malformed-input-000000000000', commitSha: C1, checks: ['rm -rf@1'] });
    expect(badCheck.status).toBe(400);
    expect(badCheck.body).toContain('Unknown check');
    const badSha = await alex.post(`/projects/${projectId}/reviews`, { _csrf: csrf, requestToken: 'malformed-input-111111111111', commitSha: 'main', checks: ['session-cookie-httponly@1'] });
    expect(badSha.status).toBe(400);
    const noChecks = await alex.post(`/projects/${projectId}/reviews`, { _csrf: csrf, requestToken: 'malformed-input-222222222222', commitSha: C1 });
    expect(noChecks.status).toBe(400);
    const badRepo = await alex.post('/projects', { _csrf: csrf, repoId: '../1' });
    expect(badRepo.status).toBe(400);
    const badJson = await alex.request('POST', `/api/v1/projects/${projectId}/reviews`, { headers: { 'x-csrf-token': csrf, 'content-type': 'application/json' } });
    expect(badJson.status).toBeGreaterThanOrEqual(400);
    expect(badJson.status).toBeLessThan(500);
    for (const res of [badCheck, badSha, noChecks, badRepo]) expect(res.body).not.toMatch(/at .*\.ts:\d+/);
  });
});
