import { afterEach, expect, it } from 'vitest';
import { CHECK_CATALOG } from '../../src/checks/catalog.ts';
import { C2, SHOP, addProject, closeWorlds, makeWorld, signIn, startReview } from './helpers.ts';

afterEach(closeWorlds);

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
    expect(option).toContain(`<summary>About ${check.title}: coverage and limitations</summary>`);
    expect(option).toContain('Not tested:');
    expect(option).toContain('Supported:');
  }
});
