import { afterEach, expect, it } from 'vitest';
import { CHECK_CATALOG } from '../../src/checks/catalog.ts';
import { formatTime } from '../../src/web/labels.ts';
import { createFixtureGitHubProvider } from '../../src/github/index.ts';
import { GitHubAccessInconclusiveError, GitHubAuthRequiredError, RepoNotApprovedError } from '../../src/core/errors.ts';
import { C1, C2, SHOP, addProject, closeWorlds, finishRun, makeWorld, signIn, startReview, userIdOf } from './helpers.ts';

afterEach(closeWorlds);

it('distinguishes recorded access from the current lookup and dates the latest run', async () => {
  const github = createFixtureGitHubProvider();
  let inconclusive = false;
  const world = makeWorld({ github: {
    ...github,
    async checkRepoAccess(userId, repoId) {
      if (inconclusive) throw new GitHubAccessInconclusiveError();
      return github.checkRepoAccess(userId, repoId);
    },
  } });
  const client = await signIn(world.app);
  const id = await addProject(client, SHOP.id);
  const runId = await startReview(client, id, C2);
  const userId = userIdOf(world, client);
  const recorded = world.services.store.getProject(userId, id)!;
  const run = world.services.store.getRun(userId, runId)!;
  inconclusive = true;
  const page = (await client.get(`/projects/${id}`)).body;
  const overview = page.slice(page.indexOf('id="project-overview-heading"'), page.indexOf('</section>', page.indexOf('id="project-overview-heading"')));
  expect(overview).toContain('<dt>Last-recorded access</dt><dd>Confirmed');
  expect(overview).toContain(`checked ${formatTime(recorded.accessCheckedAt!)}`);
  expect(overview).toContain('access to this repository could not be confirmed');
  expect(overview).not.toContain('Revoked');
  expect(overview).toContain(`(created ${formatTime(run.createdAt)})`);
  expect(world.services.store.getProject(userId, id)!.accessState).toBe('ok');
});

it('shows distinct current lookup warnings without changing recorded access', async () => {
  const github = createFixtureGitHubProvider();
  let result: 'ok' | 'no_access' | 'auth' | 'approval' | 'unavailable' = 'ok';
  const world = makeWorld({ github: {
    ...github,
    async checkRepoAccess(userId, repoId) {
      if (result === 'no_access') return null;
      if (result === 'auth') throw new GitHubAuthRequiredError();
      if (result === 'approval') throw new RepoNotApprovedError();
      if (result === 'unavailable') throw new Error('offline');
      return github.checkRepoAccess(userId, repoId);
    },
  } });
  const client = await signIn(world.app);
  const id = await addProject(client, SHOP.id);
  world.services.store.setProjectAccess(id, 'ok', '2026-12-24T00:00:00.000Z');
  for (const [state, warning] of [
    ['no_access', 'GitHub does not list this repository'],
    ['auth', 'Your GitHub sign-in has expired'],
    ['approval', 'not on the operator&#39;s approved list'],
    ['unavailable', 'GitHub is unavailable right now'],
  ] as const) {
    result = state;
    const page = (await client.get(`/projects/${id}`)).body;
    const start = page.indexOf('id="project-overview-heading"');
    const overview = page.slice(start, page.indexOf('</section>', start));
    expect(overview, state).toContain(warning);
    expect(overview, state).toContain('<dt>Last-recorded access</dt><dd>Confirmed');
    expect(overview, state).not.toContain('Revoked');
    expect(world.services.store.getProject(userIdOf(world, client), id)!.accessState).toBe('ok');
  }
  world.services.store.setProjectAccess(id, 'revoked', '2026-12-25T00:00:00.000Z');
  const revokedPage = (await client.get(`/projects/${id}`)).body;
  const start = revokedPage.indexOf('id="project-overview-heading"');
  const overview = revokedPage.slice(start, revokedPage.indexOf('</section>', start));
  expect(overview).toContain('<dt>Last-recorded access</dt><dd>Revoked');
  expect(overview).not.toContain('GitHub is unavailable right now');
});

it('keeps resolved findings in a closed but accessible disclosure', async () => {
  const world = makeWorld();
  const client = await signIn(world.app);
  const id = await addProject(client, SHOP.id);
  await finishRun(world, client, await startReview(client, id, C1));
  await finishRun(world, client, await startReview(client, id, C2));
  const resolved = world.services.store.listFindings(userIdOf(world, client), id).find((f) => f.status === 'no_longer_flagged');
  expect(resolved).toBeDefined();
  const page = (await client.get(`/projects/${id}`)).body;
  const section = page.slice(page.indexOf('<h2>Resolved findings</h2>'), page.indexOf('id="start-review"'));
  expect(section).toContain('<details class="evidence-disclosure">');
  expect(section).toContain('<summary>Show resolved findings');
  expect(section).toContain(`href="/findings/${resolved!.id}"`);
});

it('explains comparison direction while retaining base and head selection', async () => {
  const world = makeWorld();
  const client = await signIn(world.app);
  const id = await addProject(client, SHOP.id);
  const base = await startReview(client, id, C1);
  await finishRun(world, client, base);
  const head = await startReview(client, id, C2);
  const page = (await client.get(`/projects/${id}`)).body;
  expect(page).toContain('Changes are shown from the base run to the head run');
  expect(page).toContain('name="base"');
  expect(page).toContain('name="head"');
  expect(page).toContain(`/compare?base=${base}&head=${head}`);
});

it('labels project-list access as recorded and links quietly to the personal agent', async () => {
  const world = makeWorld();
  const client = await signIn(world.app);
  const id = await addProject(client, SHOP.id);
  world.services.store.setProjectAccess(id, 'revoked', '2026-12-25T00:00:00.000Z');
  const page = (await client.get('/projects')).body;
  expect(page).toContain('Last-recorded access: revoked');
  expect(page).toContain('<p class="muted">Ask across projects in the <a href="/agent">Personal agent</a>.</p>');
  expect(page).toContain(`href="/projects/${id}"`);
});

it('links repository actions and shows the actual latest run', async () => {
  const world = makeWorld();
  const client = await signIn(world.app);
  const empty = (await client.get('/projects')).body;
  expect(empty).toContain('<a class="button button--primary" href="#add-repository">+ Add repository</a>');
  expect(empty).not.toContain('class="stone-action"');
  expect(empty).toContain('href="#add-repository"');
  expect(empty).toContain('id="add-repository"');
  expect(empty).toContain('No repositories added yet.');
  expect(empty).toContain(`aria-label="Add ${SHOP.fullName}"`);
  expect(empty).toContain('name="_csrf"');
  const id = await addProject(client, SHOP.id);
  const run = await startReview(client, id, C2);
  const projects = (await client.get('/projects')).body;
  expect(projects).toContain(`href="/projects/${id}"`);
  expect(projects).toContain(`href="/runs/${run}"`);
  expect(projects).toContain('<th scope="col">Latest run</th>');
  expect(projects).toContain('<table class="table table--projects" role="table">');
  for (const label of ['Repository', 'Latest run', 'Open findings', 'Verification required']) {
    expect(projects).toContain(`<span class="project-cell-label" aria-hidden="true">${label}</span>`);
  }
  const project = (await client.get(`/projects/${id}`)).body;
  expect(project).not.toContain('class="specimen-control');
  expect(project).toContain('<nav class="project-actions" aria-label="Project shortcuts">');
  for (const fragment of ['start-review', 'open-findings', 'runs']) {
    expect(project).toContain(`href="#${fragment}"`);
    expect(project).toContain(`id="${fragment}"`);
  }
  expect(project).toContain(`href="/runs/${run}"`);
  expect(project).toContain(`action="/projects/${id}/reviews"`);
  expect(project).toContain('name="requestToken"');
  expect(project.indexOf('id="verification-heading"')).toBeLessThan(project.indexOf('id="start-review-heading"'));
});

it('keeps check options and unavailable warnings visible while disclosing coverage', async () => {
  const world = makeWorld();
  const health = world.services.lab.health.bind(world.services.lab);
  world.services.lab.health = async () => {
    const result = await health();
    return result.online ? { ...result, health: { ...result.health, checks: [] } } : result;
  };
  const client = await signIn(world.app);
  const id = await addProject(client, SHOP.id);
  const page = (await client.get(`/projects/${id}`)).body;
  const options = page.split('<div class="check-option">').slice(1);
  expect(options).toHaveLength(CHECK_CATALOG.length);
  for (const [index, check] of CHECK_CATALOG.entries()) {
    const option = options[index]!;
    expect(option).toContain(`name="checks" value="${check.ref.id}@${check.ref.version}" disabled`);
    expect(option.indexOf('Not available:')).toBeLessThan(option.indexOf('<details'));
    expect(option.indexOf(check.description)).toBeGreaterThan(-1);
    expect(option.indexOf(check.description)).toBeLessThan(option.indexOf('<details'));
    expect(option).toContain(`<summary>About ${check.title}: coverage and limitations</summary>`);
    expect(option).toContain('Not tested:');
    expect(option).toContain('Supported:');
  }
});
