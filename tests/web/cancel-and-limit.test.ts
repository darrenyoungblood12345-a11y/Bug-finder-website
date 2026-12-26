import { afterEach, describe, expect, it } from 'vitest';
import { loadAppConfig } from '../../src/config.ts';
import { scriptedLab } from '../reviews/helpers.ts';
import { C1, NOTES, SHOP, addProject, closeWorlds, makeWorld, reviewForm, signIn, startReview } from './helpers.ts';

afterEach(closeWorlds);

/** A site whose lab takes every job and leaves it in line. */
async function site() {
  const lab = scriptedLab();
  const submit = lab.submit;
  lab.submit = async (request) => {
    lab.nextScript = { kind: 'status', state: 'queued' };
    return submit(request);
  };
  const status = lab.status;
  lab.status = async (jobId) => {
    const answer = await status(jobId);
    return answer?.state === 'queued' ? { ...answer, jobs_ahead: 1 } : answer;
  };
  const world = makeWorld({ lab });
  const alex = await signIn(world.app);
  const shop = await addProject(alex, SHOP.id);
  return { world, lab, alex, shop };
}

describe('cancelling from the site', () => {
  it('shows the place in line and a cancel button, and a cancelled review as cancelled everywhere', async () => {
    const { alex, shop } = await site();
    const run = await startReview(alex, shop, C1);
    const page = await alex.get(`/runs/${run}`);
    expect(page.body).toContain('1 review is ahead of this one');
    expect(page.body).toContain(`action="/runs/${run}/cancel"`);

    const res = await alex.post(`/runs/${run}/cancel`, { _csrf: await alex.csrf() });
    expect([res.status, res.location]).toEqual([303, `/runs/${run}`]);
    const after = await alex.get(`/runs/${run}`);
    expect(after.body).toContain('Cancelled before it finished');
    expect(after.body).toContain('Nothing in this run counts as a pass');
    expect(after.body).not.toContain(`action="/runs/${run}/cancel"`);
    expect(after.body).not.toContain('the lab did not finish this run');
    expect(after.body).not.toContain('http-equiv="refresh"');
    for (const url of ['/projects', `/projects/${shop}`]) expect((await alex.get(url)).body).toContain('<span class="badge badge--neutral">Cancelled</span>');
    expect((await alex.get(`/runs/${run}/export.md`)).body).toContain('Cancelled before it finished, so it has no results');
  });

  it('says that a running review is being cancelled until the lab has stopped it', async () => {
    const { alex, shop, lab } = await site();
    const run = await startReview(alex, shop, C1);
    for (const job of lab.script.keys()) lab.script.set(job, { kind: 'status', state: 'running' });
    await alex.post(`/runs/${run}/cancel`, { _csrf: await alex.csrf() });
    const page = await alex.get(`/runs/${run}`);
    expect(page.body).toContain('This review is being cancelled');
    expect(page.body).toContain('http-equiv="refresh"');
    expect(page.body).not.toContain(`action="/runs/${run}/cancel"`);
  });

  it('refuses a missing token, and hides the review of another user', async () => {
    const { world, alex, shop, lab } = await site();
    const run = await startReview(alex, shop, C1);
    expect((await alex.post(`/runs/${run}/cancel`, {})).status).toBe(403);
    expect((await alex.request('POST', `/api/v1/runs/${run}/cancel`)).status).toBe(403);
    const blake = await signIn(world.app, 'fixture-blake');
    const token = await blake.csrf();
    expect((await blake.post(`/runs/${run}/cancel`, { _csrf: token })).status).toBe(404);
    expect((await blake.request('POST', `/api/v1/runs/${run}/cancel`, { headers: { 'x-csrf-token': token } })).status).toBe(404);
    expect(lab.cancels).toEqual([]);
  });

  it('works through the API', async () => {
    const { alex, shop } = await site();
    const run = await startReview(alex, shop, C1);
    const res = await alex.request('POST', `/api/v1/runs/${run}/cancel`, { headers: { 'x-csrf-token': await alex.csrf() } });
    expect(res.status).toBe(200);
    expect(res.json().run).toMatchObject({ id: run, state: 'failed', failure: { code: 'cancelled' } });
  });

  it('does not count a review cancelled in line as one with missing token numbers', async () => {
    const { world, alex, shop } = await site();
    const run = await startReview(alex, shop, C1);
    await alex.post(`/runs/${run}/cancel`, { _csrf: await alex.csrf() });
    const [review] = world.services.store.listReviewModelUse(world.services.store.getRunUnscoped(run)!.userId, 'fixture');
    expect(review).toMatchObject({ failureCode: 'cancelled', started: false });
    expect((await alex.get('/stats')).body).not.toContain('did not report');
  });
});

describe('the limit on the site', () => {
  it('lists the reviews of every project, and refuses a fourth with the choice kept', async () => {
    const { alex, shop } = await site();
    const notes = await addProject(alex, NOTES.id);
    for (let i = 0; i < 3; i++) await startReview(alex, shop, C1);

    const sha = NOTES.commits[0]!.sha;
    const form = await reviewForm(alex, notes, sha);
    const page = await alex.get(`/projects/${notes}`);
    expect(page.body).toContain('Your reviews in progress (3 of at most 3)');
    expect(page.body.match(/action="\/runs\/run_[0-9a-z]+\/cancel"/g)).toHaveLength(3);
    expect(page.body).toContain('You have as many reviews in progress as you can have at a time (3)');

    const refused = await alex.post(`/projects/${notes}/reviews`, { ...form });
    expect(refused.status).toBe(429);
    expect(refused.body).toContain('You can have 3 reviews waiting or running at a time');
    expect(refused.body).toContain(`<option value="${sha}" selected>`);

    const api = await alex.request('POST', `/api/v1/projects/${notes}/reviews`, {
      headers: { 'x-csrf-token': await alex.csrf() },
      json: { commitSha: sha, checks: [{ id: 'cookie-flags-source', version: '1' }], requestToken: 'another-request-token-0001' },
    });
    expect([api.status, api.json().error.code]).toEqual([429, 'review_limit']);
  });

  it('is read from the environment', () => {
    expect(loadAppConfig({}).reviews.maxActivePerUser).toBe(3);
    expect(loadAppConfig({ MAX_ACTIVE_REVIEWS_PER_USER: '10' }).reviews.maxActivePerUser).toBe(10);
    expect(() => loadAppConfig({ MAX_ACTIVE_REVIEWS_PER_USER: '0' })).toThrow('MAX_ACTIVE_REVIEWS_PER_USER');
  });
});
