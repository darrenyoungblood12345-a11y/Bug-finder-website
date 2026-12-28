import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_CATALOG } from '../../src/checks/catalog.ts';
import type { ModelState } from '../../src/lab/contract.ts';
import { C2, C3, NOTES, SHOP, addProject, closeWorlds, formValue, makeWorld, reviewForm, signIn, startReview, userIdOf } from './helpers.ts';
import { FIXTURE_REPOS } from '../../fixtures/manifest.ts';

afterEach(closeWorlds);

const TEAM_NOTES = FIXTURE_REPOS.find((r) => r.fullName === 'fixture-lab/team-notes')!;
const SESSION = 'session-cookie-httponly';
const INPUT = 'input-not-logged';
const COOKIES = 'cookie-flags-source';
const SECRETS = 'committed-secrets';
const MODEL = 'model-source-review';

/** A project page whose lab says this of its models. Null: it cannot tell, as an older worker. */
async function projectWith(repoId: number, models?: ModelState | null) {
  const world = makeWorld();
  const { lab } = world.services;
  if (models === null) delete lab.models;
  else if (models !== undefined) lab.models = async () => ({ contract_version: '1', checks: CHECK_CATALOG.filter((c) => c.needsModel).map((c) => ({ check: c.ref, state: models })) });
  const alex = await signIn(world.app);
  const projectId = await addProject(alex, repoId);
  return { world, alex, projectId, url: `/projects/${projectId}` };
}

/** Per check: whether it is ticked, what its badge says and what is said under it. */
function checksOf(body: string) {
  const parts = body.split('<div class="check-option">').slice(1);
  return Object.fromEntries(
    parts.map((part) => [
      /value="([^"@]+)@/.exec(part)![1]!,
      { ticked: / checked>/.test(part), badge: /<span class="badge[^>]*>([^<]*)</.exec(part)?.[1] ?? null, warnings: [...part.matchAll(/check-option__warning">([^<]*)</g)].map((m) => m[1]!) },
    ]),
  );
}
const commitOf = (body: string) => /id="review-checks" data-commit="([^"]*)"/.exec(body)![1];
const summaryOf = (body: string) => /<legend>Checks<\/legend>([\s\S]*?)<div class="check-option">/.exec(body)![1]!.replace(/<[^>]+>/g, '').trim();

describe('the warning before a review', () => {
  it('ticks everything when nothing stands in the way', async () => {
    const { alex, url } = await projectWith(TEAM_NOTES.id, 'available');
    const page = (await alex.get(url)).body;
    expect(Object.values(checksOf(page))).toEqual(CHECK_CATALOG.map(() => ({ ticked: true, badge: 'Can run', warnings: [] })));
    expect(summaryOf(page)).toMatch(/^5 of 5 checks can run on commit 0a7c9e1\. {1,2}A check that can run may still end without a verdict/);
  });

  it('says that the model is down, and leaves its checks unticked', async () => {
    const { alex, url } = await projectWith(TEAM_NOTES.id, 'unavailable');
    const page = (await alex.get(url)).body;
    const checks = checksOf(page);
    expect(summaryOf(page)).toContain('3 of 5 checks can run on commit 0a7c9e1.');
    expect(checks[MODEL]).toEqual({ ticked: false, badge: 'Model not answering', warnings: ['The local model did not answer just now. While it is down, this check ends without a verdict.'] });
    expect(checks[INPUT]).toMatchObject({ ticked: false, badge: 'Model not answering' });
    expect(checks[SESSION]).toMatchObject({ ticked: true, badge: 'Can run' });
  });

  it('stands in the form, apart from the button that repeats the last review', async () => {
    const { alex, projectId, url } = await projectWith(SHOP.id);
    await startReview(alex, projectId, C2);
    const page = (await alex.get(url)).body;
    expect(page).toContain('1 commit since your last review');
    expect(commitOf(page)).toBe(C3);
    expect(checksOf(page)[MODEL]).toMatchObject({ ticked: false, badge: 'No model set up' });
    expect(checksOf(page)[SESSION]).toMatchObject({ ticked: true, badge: 'Can run' });
  });

  it('says what a repository in another language lacks, and what the demo has no model for', async () => {
    const { alex, url } = await projectWith(NOTES.id);
    const page = (await alex.get(url)).body;
    expect(summaryOf(page)).toContain('1 of 5 checks can run on commit 7e1a3c5.');
    const checks = checksOf(page);
    expect(checks[SECRETS]).toEqual({ ticked: true, badge: 'Can run', warnings: [] });
    expect(checks[SESSION]).toEqual({ ticked: false, badge: 'Cannot run on this commit', warnings: ['There is no server.js at the repository root.'] });
    expect(checks[COOKIES]!.warnings).toEqual(['This commit has no JavaScript or TypeScript files.']);
    expect(checks[MODEL]).toMatchObject({ ticked: false, badge: 'No model set up' });
    // It is a warning: the review can still be started.
    expect(page).toContain('<button type="submit" class="button button--primary" id="review-start" data-can-start>Start review');
  });

  it('says that a review would give no verdict when the one check that could run is not on the lab yet', async () => {
    const { world, alex, url } = await projectWith(NOTES.id);
    const { lab } = world.services;
    const health = lab.health.bind(lab);
    lab.health = async () => {
      const now = await health();
      return now.online ? { ...now, health: { ...now.health, checks: now.health.checks.filter((c) => c.id !== SECRETS) } } : now;
    };
    expect(summaryOf((await alex.get(url)).body)).toContain('None of the checks can run on commit 7e1a3c5, so a review would give no verdict.');
  });

  it('claims nothing about the model when the lab is too old to say', async () => {
    const { alex, url } = await projectWith(TEAM_NOTES.id, null);
    const page = (await alex.get(url)).body;
    expect(checksOf(page)[MODEL]).toEqual({ ticked: true, badge: 'Not known if it can run', warnings: ['The lab did not say whether its local model is there.'] });
    expect(summaryOf(page)).toContain('3 of 5 checks can run on commit 0a7c9e1. For 2 it is not known.');
  });

  it('claims nothing about the commit when GitHub does not answer, and the form works as before', async () => {
    const { world, alex, url } = await projectWith(TEAM_NOTES.id, 'available');
    world.services.github.commitContents = async () => Promise.reject(new Error('down'));
    const page = (await alex.get(url)).body;
    expect(summaryOf(page)).toBe('It could not be told which checks can run on commit 0a7c9e1.');
    expect(Object.values(checksOf(page)).every((c) => c.ticked && c.badge === 'Not known if it can run')).toBe(true);
  });

  it('is about the commit the address asks for, and asks GitHub once per commit', async () => {
    const { world, alex, url } = await projectWith(SHOP.id);
    const { github } = world.services;
    const contents = github.commitContents!.bind(github);
    const asked: string[] = [];
    github.commitContents = (user, repo, sha, ...names) => (asked.push(sha), contents(user, repo, sha, ...names));
    expect(commitOf((await alex.get(url)).body)).toBe(C3);
    const page = (await alex.get(`${url}?commit=${C2}`)).body;
    expect(commitOf(page)).toBe(C2);
    expect(page).toContain(`<option value="${C2}" selected>`);
    await alex.get(`${url}?commit=${C2}`);
    expect(asked).toEqual([C3, C2]);
    // A commit that is not in the list is not shown as chosen.
    expect(commitOf((await alex.get(`${url}?commit=${'f'.repeat(40)}`)).body)).toBe(C3);
    expect((await alex.get(`${url}?commit=main`)).status).toBe(400);
  });

  it('works without scripts through a button of the form', async () => {
    const { alex, projectId, url } = await projectWith(SHOP.id);
    const { _csrf } = await reviewForm(alex, projectId, C2);
    expect((await alex.get(url)).body).toContain(`<noscript><p><button type="submit" class="button" formaction="${url}/reviews/preview">`);
    const res = await alex.post(`${url}/reviews/preview`, { _csrf, commitSha: C2 });
    expect([res.status, res.location]).toEqual([303, `${url}?commit=${C2}`]);
    expect((await alex.post(`${url}/reviews/preview`, { commitSha: C2 })).status).toBe(403);
  });

  it('keeps what was ticked when the form comes back with an error', async () => {
    const { alex, projectId, url } = await projectWith(SHOP.id);
    const form = await reviewForm(alex, projectId, C2, [`${MODEL}@1`]);
    const page = (await alex.post(`${url}/reviews`, { ...form, requestToken: 'short' })).body;
    expect(commitOf(page)).toBe(C2);
    const ticked = Object.entries(checksOf(page)).filter(([, c]) => c.ticked).map(([id]) => id);
    expect(ticked).toEqual([MODEL]);
  });

  describe('and a review of another commit than the one its checks were shown for', () => {
    /** The form as a browser sends it, with the boxes and the hidden field of the page. */
    const sent = (page: string, commitSha: string) => ({
      _csrf: formValue(page, '_csrf'),
      requestToken: formValue(page, 'requestToken'),
      checksFor: formValue(page, 'checksFor'),
      commitSha,
      checks: Object.entries(checksOf(page)).filter(([, c]) => c.ticked).map(([id]) => CHECK_CATALOG.find((c) => c.ref.id === id)!).map((c) => `${c.ref.id}@${c.ref.version}`),
    });

    /** A repository in whose newest commit fewer checks can run than in the one before. */
    async function changed() {
      const at = await projectWith(TEAM_NOTES.id, 'available');
      const { github } = at.world.services;
      const contents = github.commitContents!.bind(github);
      const newest = TEAM_NOTES.commits.at(-1)!.sha;
      const older = TEAM_NOTES.commits.at(-2)!.sha;
      github.commitContents = async (user, repo, sha, ...names) => (sha === newest ? { files: ['README.md'], complete: true, root: new Map() } : contents(user, repo, sha, ...names));
      return { ...at, newest, older, runs: () => at.world.services.store.listRuns(userIdOf(at.world, at.alex), at.projectId) };
    }

    it('starts nothing, and shows that commit with its own checks ticked', async () => {
      const { alex, url, newest, older, runs } = await changed();
      const page = (await alex.get(url)).body;
      expect(formValue(page, 'checksFor')).toBe(newest);
      expect(checksOf(page)[SESSION]).toMatchObject({ ticked: false });

      const res = await alex.post(`${url}/reviews`, sent(page, older));
      expect(res.status).toBe(409);
      expect(runs()).toEqual([]);
      expect(res.body).toContain(`No review was started: you chose commit ${older.slice(0, 7)}, and the checks you were shown were for commit ${newest.slice(0, 7)}.`);
      expect(commitOf(res.body)).toBe(older);
      expect(formValue(res.body, 'checksFor')).toBe(older);
      expect(res.body).toContain(`<option value="${older}" selected>`);
      expect(Object.values(checksOf(res.body)).every((c) => c.ticked)).toBe(true);

      // Sent again from there, it starts with what that page shows.
      expect((await alex.post(`${url}/reviews`, sent(res.body, older))).status).toBe(303);
      expect(runs()).toHaveLength(1);
      expect(runs()[0]).toMatchObject({ commitSha: older });
      expect(runs()[0]!.checksRequested).toHaveLength(CHECK_CATALOG.length);
    });

    it('starts when the checks are those of the chosen commit, or when nothing was known of any', async () => {
      const { alex, url, newest, older, runs } = await changed();
      const page = (await alex.get(url)).body;
      expect((await alex.post(`${url}/reviews`, sent(page, newest))).status).toBe(303);
      expect(runs()[0]).toMatchObject({ commitSha: newest, checksRequested: [{ id: SECRETS }, { id: MODEL }] });
      // The API and the buttons that name their checks send no such field.
      const { checksFor: _, ...bare } = sent((await alex.get(url)).body, older);
      expect((await alex.post(`${url}/reviews`, bare)).status).toBe(303);
      expect((await alex.post(`${url}/reviews`, { ...sent((await alex.get(url)).body, older), checksFor: '' })).status).toBe(303);
      expect(runs()).toHaveLength(3);
    });

    it('has in the page what the script needs to prevent it', async () => {
      const { alex, url } = await changed();
      const page = (await alex.get(url)).body;
      const list = /<fieldset class="checks" id="review-checks"[\s\S]*?<\/fieldset>/.exec(page)![0];
      // Inside the list, so that it is replaced together with the boxes.
      expect(list).toContain('<input type="hidden" name="checksFor"');
      expect(page).toContain('id="review-start" data-can-start>');
      const script = (await alex.get('/static/review-preview.js')).body;
      for (const name of ['review-checks', 'review-start', 'review-preview-status', 'data-can-start', 'data-commit']) expect(script).toContain(name);
    });
  });

  it('says nothing while the lab is offline, and is not shown to anyone else', async () => {
    const { world, alex, url } = await projectWith(SHOP.id);
    const blake = await signIn(world.app, 'fixture-blake');
    expect((await blake.get(`${url}?commit=${C2}`)).status).toBe(404);
    expect((await blake.post(`${url}/reviews/preview`, { _csrf: await blake.csrf(), commitSha: C2 })).status).toBe(404);
    world.services.lab.health = async () => ({ online: false, detail: 'off' });
    const page = (await alex.get(url)).body;
    expect(commitOf(page)).toBe('');
    expect(page).not.toContain('review-preview.js');
  });
});
