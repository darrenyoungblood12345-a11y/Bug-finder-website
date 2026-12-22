import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/core/errors.ts';
import type { GitHubProvider } from '../../src/core/ports.ts';
import { createFixtureGitHubProvider } from '../../src/github/index.ts';
import { C1, C2, NOTES, SHOP, addProject, closeWorlds, finishRun, makeWorld, reviewForm, signIn, startReview, userIdOf } from './helpers.ts';

afterEach(closeWorlds);

const CSP = "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

describe('requests the router refuses', () => {
  it('get the security headers and a fixed body that does not repeat the URL', async () => {
    const world = makeWorld();
    for (const url of ['/projects/%E0%A4%A', `/runs/${'a'.repeat(5000)}`, '/static/%E0%A4%A']) {
      const res = await world.app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBeGreaterThanOrEqual(400);
      expect(res.statusCode, url).toBeLessThan(500);
      expect(res.headers['content-security-policy'], url).toBe(CSP);
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
      expect(res.headers['x-frame-options'], url).toBe('DENY');
      expect(res.headers['referrer-policy'], url).toBe('no-referrer');
      expect(res.headers['cache-control'], url).toBe('no-store');
      expect(res.body, url).not.toContain('%E0');
      expect(res.body, url).not.toContain('aaaa');
    }
  });

  it('a missing static file is not cacheable', async () => {
    const world = makeWorld();
    const missing = await world.app.inject({ method: 'GET', url: '/static/nope.css' });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['cache-control']).toBe('no-store');
    const present = await world.app.inject({ method: 'GET', url: '/static/style.css' });
    expect(present.statusCode).toBe(200);
    expect(present.headers['cache-control']).not.toBe('no-store');
  });
});

describe('GitHub outage while starting a review', () => {
  function flakyGitHub(): GitHubProvider & { down: boolean } {
    const base = createFixtureGitHubProvider();
    const provider = {
      ...base,
      down: false,
      async checkRepoAccess(userId: string, repoId: number) {
        if (provider.down) throw new AppError('github_unavailable', 'internal detail that must not be shown');
        return base.checkRepoAccess(userId, repoId);
      },
    };
    return provider;
  }

  it('re-renders the project page with a GitHub message and records nothing', async () => {
    const github = flakyGitHub();
    const world = makeWorld({ github });
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const form = await reviewForm(alex, projectId, C1);
    github.down = true;
    const res = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    expect(res.status).toBe(502);
    expect(res.body).toContain('GitHub could not be reached, so the review was not started and nothing was recorded.');
    expect(res.body).not.toContain('internal detail');
    expect(res.body).not.toContain('Something went wrong');
    expect(world.services.store.listRuns(userIdOf(world, alex), projectId)).toEqual([]);

    const api = await alex.request('POST', `/api/v1/projects/${projectId}/reviews`, {
      headers: { 'x-csrf-token': form._csrf },
      json: { commitSha: C1, checks: [{ id: 'session-cookie-httponly', version: '1' }], requestToken: 'outage-request-token-0000000000' },
    });
    expect(api.status).toBe(502);
    expect(api.json().error.code).toBe('github_unavailable');
    expect(api.body).not.toContain('internal detail');

    github.down = false;
    const retry = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    expect(retry.status).toBe(303);
  });
});

describe('another user (gaps the first tests left)', () => {
  it("cannot delete a note, and cannot compare with the owner's runs", async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const blake = await signIn(world.app, 'fixture-blake');
    const alexProject = await addProject(alex, SHOP.id);
    const blakeProject = await addProject(blake, NOTES.id);
    const alexId = userIdOf(world, alex);
    const note = world.services.assistant.addNote(world.services.auth.authenticate(alex.jar.get(world.services.auth.cookieName))!.user, alexProject, 'Keep this note');
    const r1 = await startReview(alex, alexProject, C1);
    await finishRun(world, alex, r1);
    const r2 = await startReview(alex, alexProject, C2);
    await finishRun(world, alex, r2);

    const madeUp = await blake.get(`/projects/${alexProject.replace(/.$/, (c) => (c === '0' ? '1' : '0'))}`);
    expect(madeUp.status).toBe(404);
    const csrf = await blake.csrf();
    for (const url of [`/projects/${alexProject}/notes/${note.id}/delete`, `/projects/${blakeProject}/notes/${note.id}/delete`]) {
      const res = await blake.post(url, { _csrf: csrf });
      expect(res.status, url).toBe(404);
      expect(res.body, url).toBe(madeUp.body);
    }
    expect(world.services.assistant.listNotes(alexId, alexProject).map((n) => n.id)).toEqual([note.id]);

    for (const url of [
      `/projects/${alexProject}/compare?base=${r1}&head=${r2}`,
      `/projects/${blakeProject}/compare?base=${r1}&head=${r2}`,
      `/api/v1/projects/${blakeProject}/compare?base=${r1}&head=${r2}`,
    ]) {
      const res = await blake.get(url);
      expect(res.status, url).toBe(404);
      expect(res.body, url).not.toContain(C1.slice(0, 7));
    }
    expect((await alex.get(`/projects/${alexProject}/compare?base=${r1}&head=${r2}`)).status).toBe(200);
  });
});
