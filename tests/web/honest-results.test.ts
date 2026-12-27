import { afterEach, describe, expect, it } from 'vitest';
import type { CheckRef, CheckResultV1 } from '../../src/lab/contract.ts';
import { cookieResult, SESSION_CONFIRMED } from '../reviews/helpers.ts';
import { C1, NOTES, SHOP, addProject, closeWorlds, finishRun, makeWorld, signIn, startReview, userIdOf } from './helpers.ts';
import type { Client, World } from './helpers.ts';

afterEach(closeWorlds);

const COOKIE: CheckRef = { id: 'session-cookie-httponly', version: '1' };
const SOURCE: CheckRef = { id: 'cookie-flags-source', version: '1' };
const MODEL: CheckRef = { id: 'model-source-review', version: '1' };
const INPUT: CheckRef = { id: 'input-not-logged', version: '4' };
const FOUR = [COOKIE, INPUT, SOURCE, MODEL];

function silent(check: CheckRef, outcome: 'skipped' | 'unsupported' | 'error', reason: string): CheckResultV1 {
  const kind = check === COOKIE || check === INPUT ? 'assertion' : 'source_review';
  return { check, kind, outcome, summary: 'No verdict.', reason, observations: [], duration_ms: 5 };
}
const nothingFlagged: CheckResultV1 = { check: SOURCE, kind: 'source_review', outcome: 'nothing_flagged', summary: 'Read 3 files.', reason: null, observations: [], duration_ms: 5 };
function cookiePass(confirmed: boolean): CheckResultV1 {
  const result = cookieResult('pass');
  result.observations[0]!.evidence[0]!.data = confirmed ? SESSION_CONFIRMED : {};
  return result;
}

const NONE = [silent(COOKIE, 'unsupported', 'package.json lists 1 dependency, and the lab never installs packages.'), silent(INPUT, 'unsupported', 'There is no bugfinder.json.'), silent(MODEL, 'skipped', 'No model is configured.')];

let count = 0;
/** A stored run; `results` null leaves it running, 'failed' ends it as incomplete. */
function addRun(world: World, client: Client, projectId: string, checks: CheckRef[], results: CheckResultV1[] | null | 'failed'): string {
  count += 1;
  const { store } = world.services;
  const run = store.createRun({ projectId, userId: userIdOf(world, client), mode: 'fixture', commitSha: C1, commitSummary: `stored ${count}`, commitCommittedAt: null, checksRequested: checks, idempotencyKey: `honest-${count}`, snapshotId: 'a'.repeat(64), commitRelations: {} });
  if (results === 'failed') store.updateRun(run.id, { state: 'failed', reconciled: true, failure: { code: 'timeout', message: 'Out of time.' } });
  else if (results) {
    store.saveRunResults(run.id, results);
    store.updateRun(run.id, { state: 'complete', reconciled: true });
  }
  return run.id;
}

/** The page as a reader sees it: without tags, with single spaces. */
const text = (body: string) => body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

async function shopWorld() {
  const world = makeWorld();
  const client = await signIn(world.app);
  return { world, client, projectId: await addProject(client, SHOP.id) };
}

describe('a review in which no check gave a verdict', () => {
  it('says so on the run page, with the reason of each check, before anything else', async () => {
    const { world, client, projectId } = await shopWorld();
    const id = addRun(world, client, projectId, FOUR, NONE);
    const { body } = await client.get(`/runs/${id}`);
    const page = text(body);
    expect(page).toContain('0 of 4 checks gave a verdict. This review says nothing about whether the commit has bugs.');
    expect(page).toContain('Session cookie is HttpOnly could not run (unsupported): package.json lists 1 dependency, and the lab never installs packages.');
    expect(page).toContain('Model source review was skipped: No model is configured.');
    // Asked for, but the finished run holds nothing for it.
    expect(page).toContain('Cookie settings in source has no result, although the run finished.');
    expect(page).toContain('State Finished, no verdict 0 of 4 checks gave a verdict');
    expect(page.indexOf('0 of 4 checks')).toBeLessThan(page.indexOf('Repository'));
    expect(body).not.toContain('<span class="badge badge--neutral">Finished</span>');
  });

  it('says so in every list that shows the review next to its number of open findings', async () => {
    const { world, client, projectId } = await shopWorld();
    addRun(world, client, projectId, FOUR, NONE);
    const project = text((await client.get(`/projects/${projectId}`)).body);
    expect(project.match(/Finished, no verdict 0 of 4 checks gave a verdict/g)).toHaveLength(2); // last run, and the list of runs
    expect(project).toContain('No open findings. In the latest finished review, 0 of 4 checks gave a verdict, so it says nothing about whether its commit has bugs.');
    const projects = text((await client.get('/projects')).body);
    expect(projects).toContain('Finished, no verdict 0 of 4 checks gave a verdict');
    expect(projects).toContain('0 (no verdict in the latest finished review)');
    const agent = text((await client.get('/agent')).body);
    expect(agent).toContain('Finished, no verdict 0 of 4 checks gave a verdict , 0 open findings (no verdict in the latest finished review)');
    expect(text((await client.get(`/projects/${projectId}/export`)).body)).toContain('State: Finished. 0 of 4 checks gave a verdict');
  });

  it('happens in the demo: a Python app that no check can run', async () => {
    const world = makeWorld();
    const client = await signIn(world.app);
    const projectId = await addProject(client, NOTES.id);
    const page = await finishRun(world, client, await startReview(client, projectId, NOTES.commits[0]!.sha));
    expect(text(page.body)).toContain('0 of 3 checks gave a verdict. This review says nothing about whether the commit has bugs.');
  });
});

it('the line that the newest commit has been reviewed says when that review had checks without a verdict', async () => {
  const world = makeWorld();
  const client = await signIn(world.app);
  const projectId = await addProject(client, NOTES.id);
  const sha = NOTES.commits.at(-1)!.sha;
  await finishRun(world, client, await startReview(client, projectId, sha));
  const line = `No new commits since your last review: ${sha.slice(0, 7)} , the newest on main, has been reviewed`;
  expect(text((await client.get(`/projects/${projectId}`)).body)).toContain(`${line}, but 0 of 3 checks gave a verdict.`);
  // Also when that review is not on the page of runs shown.
  const oldest = world.services.store.listRuns(userIdOf(world, client), projectId)[0]!.id;
  expect(text((await client.get(`/projects/${projectId}?runs_before=${oldest}`)).body)).toContain(`${line}, but 0 of 3 checks gave a verdict.`);
});

it('keeps the lists with the longer state inside a narrow screen: they scroll in a box of their own', async () => {
  const { world, client, projectId } = await shopWorld();
  addRun(world, client, projectId, FOUR, NONE);
  expect((await client.get('/projects')).body).toContain('<div class="table-scroll" role="region" aria-label="Your projects" tabindex="0"><table class="table">');
  expect((await client.get(`/projects/${projectId}`)).body).toContain('<div class="table-scroll" role="region" aria-label="Runs" tabindex="0"><table class="table">');
});

it('keeps every list of findings on a project inside a narrow screen too', async () => {
  const { world, client, projectId } = await shopWorld();
  await finishRun(world, client, await startReview(client, projectId, C1));
  const page = (await client.get(`/projects/${projectId}`)).body;
  expect(page).toContain('<div class="table-scroll" role="region" aria-label="Open findings" tabindex="0"><table class="table">');
  // The choices of runs to compare hold commit titles of any length.
  expect((await client.get('/static/style.css')).body).toMatch(/\.form-row select \{ max-width: 100%; \}/);
  // No table stands outside a box that scrolls.
  expect(page.match(/<table/g)!.length).toBe(page.match(/<div class="table-scroll"[^>]*>\s*<table/g)!.length);
});

describe('a review in which some checks gave a verdict', () => {
  it('counts them and names the others', async () => {
    const { world, client, projectId } = await shopWorld();
    const id = addRun(world, client, projectId, FOUR, [...NONE, nothingFlagged]);
    const run = text((await client.get(`/runs/${id}`)).body);
    expect(run).toContain('1 of 4 checks gave a verdict. It reported no problem on this commit. That is not proof that there are none.');
    expect(run).toContain('Nothing is known from the others: Session cookie is HttpOnly could not run');
    expect(run).toContain('State Finished 1 of 4 checks gave a verdict');
    expect(text((await client.get(`/projects/${projectId}`)).body)).toContain('No open findings. In the latest finished review, 1 of 4 checks gave a verdict. The others say nothing about its commit.');
    expect((await client.get('/projects')).body).toContain('<td>0</td>');
  });

  it('says how many problems they reported', async () => {
    const { world, client, projectId } = await shopWorld();
    const page = await finishRun(world, client, await startReview(client, projectId, C1));
    expect(text(page.body)).toContain('2 of 3 checks gave a verdict. They reported 2 problems on this commit.');
  });

  it('does not count a stored pass that proves nothing, on any page', async () => {
    const { world, client, projectId } = await shopWorld();
    const id = addRun(world, client, projectId, [COOKIE], [cookiePass(false)]);
    const run = text((await client.get(`/runs/${id}`)).body);
    expect(run).toContain('0 of 1 check gave a reliable verdict. This review says nothing');
    expect(run).toContain('Session cookie is HttpOnly passed, but this version of the check could pass without proving it.');
    expect(text((await client.get(`/projects/${projectId}`)).body)).toContain('Finished, no verdict 0 of 1 check gave a reliable verdict');
  });
});

describe('a review in which every check gave a verdict', () => {
  it('adds no caveat', async () => {
    const { world, client, projectId } = await shopWorld();
    const id = addRun(world, client, projectId, [COOKIE, SOURCE], [cookiePass(true), nothingFlagged]);
    const { body } = await client.get(`/runs/${id}`);
    expect(text(body)).toContain('2 of 2 checks gave a verdict. They reported no problem on this commit.');
    expect(body).toContain('<div class="notice notice--info" role="status"><p><strong>2 of 2 checks');
    expect((await client.get(`/projects/${projectId}`)).body).toContain('<p class="muted">No open findings.</p>');
  });
});

describe('the newest review has no results', () => {
  it('no review yet, then one that is running or did not finish: no count, and no claim about bugs', async () => {
    const { world, client, projectId } = await shopWorld();
    const none = 'No open findings. No review has finished yet, so this says nothing about whether there are bugs.';
    expect(text((await client.get(`/projects/${projectId}`)).body)).toContain(none);
    const failed = addRun(world, client, projectId, FOUR, 'failed');
    expect(text((await client.get(`/projects/${projectId}`)).body)).toContain(none);
    expect(text((await client.get('/projects')).body)).toContain('0 (no finished review)');
    expect(text((await client.get(`/runs/${failed}`)).body)).not.toContain('gave a verdict');
  });

  it('the caveat then comes from the newest review that finished, also from another page of the history', async () => {
    const { world, client, projectId } = await shopWorld();
    addRun(world, client, projectId, FOUR, NONE);
    for (let i = 0; i < 51; i += 1) addRun(world, client, projectId, [COOKIE], 'failed');
    const page = text((await client.get(`/projects/${projectId}`)).body);
    expect(page).toContain('Older runs');
    expect(page).toContain('No open findings. In the latest finished review, 0 of 4 checks gave a verdict');
    expect(page).not.toContain('Finished, no verdict');
  });
});

it('the answer to a question about open findings carries the same caveat', async () => {
  const { world, client, projectId } = await shopWorld();
  addRun(world, client, projectId, FOUR, NONE);
  const [reply] = await world.services.assistant.ask({ id: userIdOf(world, client) } as never, projectId, 'Any open findings?');
  expect(reply!.content).toContain('There are no open findings for this project.\nIn the latest finished review, 0 of 4 checks gave a verdict, so it says nothing about whether its commit has bugs.');
});

it('the store gives outcomes and the latest finished run to their owner only', async () => {
  const { world, client, projectId } = await shopWorld();
  const { store } = world.services;
  const finished = addRun(world, client, projectId, [COOKIE], [cookiePass(true)]);
  const running = addRun(world, client, projectId, [COOKIE], null);
  const alex = userIdOf(world, client);
  const blake = userIdOf(world, await signIn(world.app, 'fixture-blake'));
  expect(store.getLatestFinishedRun(alex, projectId)?.id).toBe(finished);
  expect(store.getLatestFinishedRun(blake, projectId)).toBeNull();
  expect([...store.listRunOutcomes(alex, [finished, running, 'run_unknown'])]).toEqual([
    [finished, [{ checkId: COOKIE.id, checkVersion: '1', outcome: 'pass', observations: [expect.objectContaining({ status: 'satisfied', sessionCheck: SESSION_CONFIRMED.session_check })] }]],
  ]);
  expect(store.listRunOutcomes(blake, [finished]).size).toBe(0);
  expect(store.listRunOutcomes(alex, []).size).toBe(0);
});
