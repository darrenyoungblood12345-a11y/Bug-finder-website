import { afterEach, describe, expect, it } from 'vitest';
import type { Finding } from '../../src/core/types.ts';
import { C1, C2, SHOP, addProject, closeWorlds, finishRun, makeWorld, signIn, startReview, userIdOf } from './helpers.ts';

afterEach(closeWorlds);

async function reviewed() {
  const world = makeWorld();
  const alex = await signIn(world.app, 'fixture-alex');
  const projectId = await addProject(alex, SHOP.id);
  const runId = await startReview(alex, projectId, C1);
  await finishRun(world, alex, runId);
  const findings = () => world.services.store.listFindings(userIdOf(world, alex), projectId);
  const source = (): Finding => findings().find((f) => f.checkId === 'cookie-flags-source')!;
  return { world, alex, projectId, runId, source };
}

describe('"Not a problem" on the site', () => {
  it('sets a finding aside with a reason, everywhere it is listed, and brings it back', async () => {
    const { world, alex, projectId, runId, source } = await reviewed();
    const url = `/findings/${source().id}`;
    const page = await alex.get(url);
    expect(page.body).toContain('Mark this finding as not a problem');
    expect(page.body).not.toContain('<details open');
    expect(page.body).toContain('>Check the fix</button>');
    expect((await alex.get(`/projects/${projectId}`)).body).not.toContain('Marked as not a problem');

    const note = '<b>set</b> in lib/cookies.js';
    const res = await alex.post(`${url}/dismiss`, { _csrf: await alex.csrf(), reason: 'wrong', note });
    expect(res.status).toBe(303);
    expect(res.location).toBe(url);

    const marked = (await alex.get(url)).body;
    expect(marked).toContain('You marked this as not a problem');
    expect(marked).toContain('&lt;b&gt;set&lt;/b&gt; in lib/cookies.js');
    expect(marked).not.toContain(note);
    expect(marked).toContain('<span class="badge badge--fail">Open</span> <span class="badge badge--neutral">Not a problem</span>');
    expect(marked).toContain('Marked as not a problem by you');
    expect(marked).not.toContain('Check the fix');

    const project = (await alex.get(`/projects/${projectId}`)).body;
    const openPart = project.slice(project.indexOf('<h2>Open findings</h2>'), project.indexOf('<h2>Marked as not a problem (1)</h2>'));
    expect(openPart.length).toBeGreaterThan(0);
    expect(openPart).not.toContain(url);
    expect(project.slice(project.indexOf('<h2>Marked as not a problem (1)</h2>'), project.indexOf('<h2>Resolved findings</h2>'))).toContain(url);
    const listing = (await alex.get('/projects')).body;
    expect(listing).toContain('aria-hidden="true">Open findings</span><span>1</span>');
    expect(listing).toContain('aria-hidden="true">Verification required</span><span>0</span>');
    expect((await alex.get(`/runs/${runId}`)).body).toContain('You marked this finding as not a problem');
    expect((await alex.get(`/api/v1${url}`)).json()).toMatchObject({ finding: { status: 'open', dismissal: { reason: 'wrong', note } } });

    // It stays set aside when the next review reports it, and the comparison says so.
    const second = await startReview(alex, projectId, C1);
    await finishRun(world, alex, second);
    expect(source().dismissal).not.toBeNull();
    expect((await alex.get(`/projects/${projectId}/compare?base=${runId}&head=${second}`)).body).toContain('badge--neutral">Not a problem<');

    expect((await alex.post(`${url}/restore`, { _csrf: await alex.csrf() })).status).toBe(303);
    const back = (await alex.get(url)).body;
    expect(back).toContain('Brought back');
    expect(back).toContain('Mark this finding as not a problem');
    expect(back).toContain('>Check the fix</button>');
    expect(source().dismissal).toBeNull();
  });

  it('keeps what was typed when no reason was chosen, and offers nothing for a resolved finding', async () => {
    const { world, alex, projectId, source } = await reviewed();
    const url = `/findings/${source().id}`;
    const missing = await alex.post(`${url}/dismiss`, { _csrf: await alex.csrf(), note: 'my words' });
    expect(missing.status).toBe(400);
    expect(missing.body).toContain('Choose why this is not a problem.');
    expect(missing.body).toContain('<details open');
    expect(missing.body).toContain('my words</textarea>');
    expect(source().dismissal).toBeNull();

    await finishRun(world, alex, await startReview(alex, projectId, C2));
    expect(source().status).toBe('no_longer_flagged');
    expect((await alex.get(url)).body).not.toContain('Mark this finding as not a problem');
    const late = await alex.post(`${url}/dismiss`, { _csrf: await alex.csrf(), reason: 'wrong' });
    expect(late.status).toBe(409);
    expect(late.body).toContain('A review has resolved this finding, so there is nothing to mark.');
  });

  it('needs the form token, and does not exist for another user', async () => {
    const { world, alex, source } = await reviewed();
    const url = `/findings/${source().id}`;
    expect((await alex.post(`${url}/dismiss`, { reason: 'wrong' })).status).toBe(403);
    const blake = await signIn(world.app, 'fixture-blake');
    const madeUp = await blake.get('/findings/fnd_doesnotexist0000');
    for (const what of ['dismiss', 'restore']) {
      const res = await blake.post(`${url}/${what}`, { _csrf: await blake.csrf(), reason: 'wrong' });
      expect(res.status).toBe(404);
      expect(res.body).toBe(madeUp.body);
    }
    expect(source().dismissal).toBeNull();
  });
});
