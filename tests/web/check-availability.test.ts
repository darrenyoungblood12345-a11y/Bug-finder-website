import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_CATALOG, CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { CheckRef } from '../../src/lab/contract.ts';
import { FIXTURE_REPOS } from '../../fixtures/manifest.ts';
import { C1, SHOP, addProject, closeWorlds, makeWorld, reviewForm, signIn } from './helpers.ts';

afterEach(closeWorlds);

const COOKIE: CheckRef = { id: 'session-cookie-httponly', version: '1' };
const SOURCE: CheckRef = { id: 'cookie-flags-source', version: '1' };
const MODEL: CheckRef = { id: 'model-source-review', version: '1' };
/** What a worker from before input logging version 3, and before the check for committed secrets, accepts. */
const OLDER_WORKER = [COOKIE, SOURCE, MODEL, { id: 'input-not-logged', version: '2' }];

async function projectWithLab(checks: CheckRef[], repoId = SHOP.id) {
  const world = makeWorld();
  const { lab } = world.services;
  const health = lab.health.bind(lab);
  // What is ticked also depends on what can run (see review-preview.test.ts): here the models are there.
  lab.models = async () => ({ contract_version: '1', checks: CHECK_CATALOG.filter((c) => c.needsModel).map((c) => ({ check: c.ref, state: 'available' as const })) });
  lab.health = async () => {
    const answer = await health();
    return answer.online ? { online: true, health: { ...answer.health, checks } } : answer;
  };
  const alex = await signIn(world.app);
  return { alex, projectId: await addProject(alex, repoId) };
}

/** Every check box of the page: its value, and whether it is checked and disabled. */
function boxes(body: string) {
  return [...body.matchAll(/<input type="checkbox" name="checks" value="([^"]+)"([^>]*)>/g)].map((m) => ({ value: m[1]!, checked: m[2]!.includes('checked'), disabled: m[2]!.includes('disabled') }));
}
const startButton = (body: string) => /<button type="submit" class="button button--primary"([^>]*)>Start review/.exec(body)![1]!;

describe('the review form with a worker on another release', () => {
  it('preselects what the worker offers and says why the rest cannot be chosen', async () => {
    const { alex, projectId } = await projectWithLab(OLDER_WORKER);
    const page = (await alex.get(`/projects/${projectId}`)).body;
    expect(boxes(page)).toEqual(
      CHECK_CATALOG.map(({ ref }) => {
        const offered = OLDER_WORKER.some((check) => check.id === ref.id && check.version === ref.version);
        return { value: `${ref.id}@${ref.version}`, checked: offered, disabled: !offered };
      }),
    );
    expect(page).toContain(`the connected lab does not offer version ${CHECK_INPUT_NOT_LOGGED.version} of this check`);
    expect(startButton(page)).not.toContain('disabled');

    // What a browser sends for the page as it was opened is accepted.
    const defaults = boxes(page).filter((b) => b.checked && !b.disabled).map((b) => b.value);
    const form = await reviewForm(alex, projectId, C1, defaults);
    expect((await alex.post(`/projects/${projectId}/reviews`, { ...form })).status).toBe(303);
  });

  it('explains a selection the worker does not offer, from a page opened before the worker changed', async () => {
    const { alex, projectId } = await projectWithLab(OLDER_WORKER);
    const form = await reviewForm(alex, projectId, C1, ['cookie-flags-source@1', `${CHECK_INPUT_NOT_LOGGED.id}@${CHECK_INPUT_NOT_LOGGED.version}`]);
    const res = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    expect(res.status).toBe(400);
    expect(res.body).toContain('The connected lab does not offer');
    expect(res.body).toContain('nothing was recorded');
    expect(res.body).toContain('No runs yet');
    // The rest of the selection is kept.
    expect(boxes(res.body).filter((b) => b.checked).map((b) => b.value)).toEqual(['cookie-flags-source@1']);
  });

  it('cannot start a review when the worker offers none of the checks', async () => {
    const { alex, projectId } = await projectWithLab([{ id: 'some-later-check', version: '1' }]);
    const page = (await alex.get(`/projects/${projectId}`)).body;
    expect(boxes(page).every((b) => b.disabled && !b.checked)).toBe(true);
    expect(startButton(page)).toContain('disabled');
  });

  it('refuses a replaced check version as unknown', async () => {
    const { alex, projectId } = await projectWithLab(OLDER_WORKER);
    const form = await reviewForm(alex, projectId, C1, ['input-not-logged@1']);
    const res = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    expect(res.status).toBe(400);
    expect(res.body).toContain('Unknown check');
  });

  it('with a worker on the same release everything is offered and preselected', async () => {
    const { alex, projectId } = await projectWithLab(CHECK_CATALOG.map((c) => c.ref), FIXTURE_REPOS.find((r) => r.fullName === 'fixture-lab/team-notes')!.id);
    const page = (await alex.get(`/projects/${projectId}`)).body;
    expect(boxes(page).every((b) => b.checked && !b.disabled)).toBe(true);
    expect(page).not.toContain('Not available:');
  });
});
