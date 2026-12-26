import { afterEach, describe, expect, it } from 'vitest';
import { scriptedLab } from '../reviews/helpers.ts';
import type { Client, World } from './helpers.ts';
import { ALL_CHECK_VALUES, C1, C2, C3, SHOP, addProject, closeWorlds, finishRun, formValue, makeWorld, signIn, startReview, userIdOf } from './helpers.ts';

afterEach(closeWorlds);

const COOKIE = 'session-cookie-httponly';
const SOURCE = 'cookie-flags-source';

/** Moves the default branch: the newest commit is `sha` from now on. */
function setNewest(world: World, sha: string): void {
  const listCommits = world.services.github.listCommits.bind(world.services.github);
  world.services.github.listCommits = async (userId, repo) => {
    const all = await listCommits(userId, repo);
    return all.slice(all.findIndex((c) => c.sha === sha));
  };
}

function findingOf(world: World, client: Client, projectId: string, checkId: string) {
  return world.services.store.listFindings(userIdOf(world, client), projectId).find((f) => f.checkId === checkId)!;
}

async function press(client: Client, findingId: string, form?: Record<string, string>) {
  const page = await client.get(`/findings/${findingId}`);
  return client.post(`/findings/${findingId}/check-fix`, form ?? { _csrf: formValue(page.body, '_csrf'), requestToken: formValue(page.body, 'requestToken') });
}

const runsOf = (world: World, client: Client, projectId: string) => world.services.store.listRuns(userIdOf(world, client), projectId);

async function reviewed(sha = C1) {
  const world = makeWorld();
  const alex = await signIn(world.app);
  const projectId = await addProject(alex, SHOP.id);
  await finishRun(world, alex, await startReview(alex, projectId, sha));
  return { world, alex, projectId };
}

describe('the "Check the fix" button', () => {
  it('runs only the check of the finding on the newest commit, and closes the finding when the fix is there', async () => {
    const { world, alex, projectId } = await reviewed();
    setNewest(world, C2);
    const finding = findingOf(world, alex, projectId, COOKIE);
    const res = await press(alex, finding.id);
    expect(res.status).toBe(303);
    const run = runsOf(world, alex, projectId)[0]!;
    expect(res.location).toBe(`/runs/${run.id}`);
    expect(run.commitSha).toBe(C2);
    expect(run.checksRequested).toEqual([{ id: COOKIE, version: '1' }]);

    expect((await finishRun(world, alex, run.id)).body).toContain('Verified fixed');
    expect(findingOf(world, alex, projectId, COOKIE)).toMatchObject({ status: 'verified_fixed', resolvedRunId: run.id });
    expect(findingOf(world, alex, projectId, SOURCE).status).toBe('open');
    // Nothing is left to check on this one.
    expect((await alex.get(`/findings/${finding.id}`)).body).not.toContain('/check-fix');
  });

  it('leaves the finding open when the check gets no verdict', async () => {
    const { world, alex, projectId } = await reviewed();
    const finding = findingOf(world, alex, projectId, COOKIE);
    const res = await press(alex, finding.id); // the newest commit does not start
    const page = await finishRun(world, alex, res.location!.slice('/runs/'.length));
    expect(page.body).toContain('Error (no verdict)');
    expect(findingOf(world, alex, projectId, COOKIE).status).toBe('open');
  });

  it('says that there is no fix yet while the newest commit is one the problem was seen on', async () => {
    const { world, alex, projectId } = await reviewed();
    setNewest(world, C1);
    const res = await press(alex, findingOf(world, alex, projectId, COOKIE).id);
    expect(res.status).toBe(400);
    expect(res.body).toContain(`There is no fix to check yet: this was seen on ${C1.slice(0, 7)}, which is still the newest commit on main.`);
    expect(runsOf(world, alex, projectId)).toHaveLength(1);
  });

  it('the same form sent twice starts one review, also after its result closed the finding', async () => {
    const { world, alex, projectId } = await reviewed();
    setNewest(world, C2);
    const finding = findingOf(world, alex, projectId, COOKIE);
    const page = await alex.get(`/findings/${finding.id}`);
    const form = { _csrf: formValue(page.body, '_csrf'), requestToken: formValue(page.body, 'requestToken') };
    const [a, b] = await Promise.all([press(alex, finding.id, form), press(alex, finding.id, form)]);
    expect(a.status).toBe(303);
    expect(b.location).toBe(a.location);
    await finishRun(world, alex, a.location!.slice('/runs/'.length));
    expect(findingOf(world, alex, projectId, COOKIE).status).toBe('verified_fixed');
    expect((await press(alex, finding.id, form)).location).toBe(a.location);
    expect(runsOf(world, alex, projectId)).toHaveLength(2);

    // A fresh form for a finding that is closed meanwhile starts nothing.
    const late = await press(alex, finding.id, { ...form, requestToken: 'fresh-token-000000000001' });
    expect(late.status).toBe(400);
    expect(late.body).toContain('already resolved');
    expect(runsOf(world, alex, projectId)).toHaveLength(2);
  });

  it('opens the review that is already checking it instead of starting a second one', async () => {
    const lab = scriptedLab();
    const world = makeWorld({ lab });
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const { store } = world.services;
    const userId = userIdOf(world, alex);
    const first = await startReview(alex, projectId, C1);
    const finding = store.insertFinding({ projectId, checkId: COOKIE, key: 'k', kind: 'failed_assertion', title: 'T', severity: 'high', firstRunId: first, lastSeenRunId: first, lastSeenCommitSha: C1 });
    lab.nextScript = { kind: 'status', state: 'queued' };
    const waiting = await startReview(alex, projectId, C3);
    expect((await press(alex, finding.id)).location).toBe(`/runs/${waiting}`);
    expect(store.listRuns(userId, projectId)).toHaveLength(2);
  });

  it('starts nothing while the lab is offline, and says so', async () => {
    const { world, alex, projectId } = await reviewed();
    world.services.lab.health = async () => ({ online: false, detail: 'down' });
    const res = await press(alex, findingOf(world, alex, projectId, COOKIE).id);
    expect(res.status).toBe(503);
    expect(res.body).toContain('The lab is offline, so the review was not started');
    expect(runsOf(world, alex, projectId)).toHaveLength(1);
  });

  it('needs the CSRF token, and is a 404 for anybody else', async () => {
    const { world, alex, projectId } = await reviewed();
    const finding = findingOf(world, alex, projectId, COOKIE);
    expect((await press(alex, finding.id, { requestToken: 'fresh-token-000000000001' })).status).toBe(403);
    const blake = await signIn(world.app, 'fixture-blake');
    const res = await press(blake, finding.id, { _csrf: await blake.csrf(), requestToken: 'fresh-token-000000000001' });
    expect(res.status).toBe(404);
    expect(runsOf(world, alex, projectId)).toHaveLength(1);
  });

  it('is replaced by a way back while access to the repository is revoked', async () => {
    const { world, alex, projectId } = await reviewed();
    world.services.store.setProjectAccess(projectId, 'revoked', '2026-12-25T00:00:00.000Z');
    const { body } = await alex.get(`/findings/${findingOf(world, alex, projectId, COOKIE).id}`);
    expect(body).toContain('Recheck access on the project page');
    expect(body).not.toContain('/check-fix');
  });
});

describe('the notice of new commits on the project page', () => {
  const project = async (client: Client, projectId: string) => (await client.get(`/projects/${projectId}`)).body;

  it('says nothing before the first review', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    expect(await project(alex, await addProject(alex, SHOP.id))).not.toContain('since your last review');
  });

  it('counts the commits, and repeats the last review on the newest one', async () => {
    const { world, alex, projectId } = await reviewed();
    const body = await project(alex, projectId);
    expect(body).toContain('<strong>2 commits since your last review</strong>');
    expect(body).toContain('Review the newest commit</button>');
    // The first form of the page is the one of the notice.
    const res = await alex.post(`/projects/${projectId}/reviews`, { _csrf: formValue(body, '_csrf'), requestToken: formValue(body, 'requestToken'), commitSha: formValue(body, 'commitSha'), checks: ALL_CHECK_VALUES });
    expect(res.status).toBe(303);
    expect(runsOf(world, alex, projectId)[0]!.commitSha).toBe(C3);
    await finishRun(world, alex, res.location!.slice('/runs/'.length));
    const after = await project(alex, projectId);
    expect(after).toContain('No new commits since your last review');
    expect(after).not.toContain('Review the newest commit</button>');
  });

  it('uses the singular for one commit', async () => {
    const { alex, projectId } = await reviewed(C2);
    expect(await project(alex, projectId)).toContain('<strong>1 commit since your last review</strong>');
  });

  it('offers the checks of the last review only', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    await finishRun(world, alex, await startReview(alex, projectId, C1, [`${SOURCE}@1`]));
    const body = await project(alex, projectId);
    expect(body).toContain(`<input type="hidden" name="checks" value="${SOURCE}@1">`);
    expect(body).not.toContain(`<input type="hidden" name="checks" value="${COOKIE}@1">`);
  });

  it('a "Check the fix" run does not pass for a review with every check', async () => {
    const { world, alex, projectId } = await reviewed();
    const res = await press(alex, findingOf(world, alex, projectId, COOKIE).id);
    await finishRun(world, alex, res.location!.slice('/runs/'.length));
    const body = await project(alex, projectId);
    expect(body).toContain('<strong>2 commits since your last review with these 3 checks</strong>');
    expect(body).toContain('It has only had <a href="' + res.location + '">a review</a> with: Session cookie is HttpOnly.');
    expect(body).not.toContain('No new commits');
  });

  it('does not count a review that failed', async () => {
    const lab = scriptedLab();
    const world = makeWorld({ lab });
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    lab.nextScript = { kind: 'failed', failure: { code: 'internal', message: 'No.' } };
    await alex.get(`/runs/${await startReview(alex, projectId, C3)}`);
    expect(await project(alex, projectId)).not.toContain('since your last review');
  });

  it('says when the reviewed commit is not on the branch any more, and when GitHub cannot count', async () => {
    const { world, alex, projectId } = await reviewed();
    world.services.github.commitsSince = async () => ({ relation: 'diverged', count: 4 });
    const rewritten = await project(alex, projectId);
    expect(rewritten).toContain('is not on main any more');
    expect(rewritten).not.toContain('4 commits');
    world.services.github.commitsSince = async () => {
      throw new Error('compare failed');
    };
    const uncounted = await alex.get(`/projects/${projectId}`);
    expect(uncounted.status).toBe(200);
    expect(uncounted.body).toContain('GitHub did not say how many commits came after your last review');
    expect(uncounted.body).toContain('Review the newest commit</button>');
  });
});
