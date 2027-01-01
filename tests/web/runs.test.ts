import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_CATALOG } from '../../src/checks/catalog.ts';
import { fixedClock } from '../../src/core/clock.ts';
import { LabUnavailableError } from '../../src/core/errors.ts';
import type { LabAdapter } from '../../src/core/ports.ts';
import { createFixtureGitHubProvider } from '../../src/github/index.ts';
import { createInProcessLabAdapter } from '../../src/lab/adapters.ts';
import type { JobRequestV1, JobStatusV1 } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import { cookieResult, scriptedLab } from '../reviews/helpers.ts';
import { C1, C2, C3, NOTES, SHOP, addProject, closeWorlds, finishRun, formValue, makeWorld, reviewForm, signIn, startReview, userIdOf } from './helpers.ts';

const engines: LabEngine[] = [];

afterEach(async () => {
  await closeWorlds();
  for (const engine of engines.splice(0)) await engine.stop();
});

function ownEngine(): LabEngine {
  const engine = createLabEngine({
    executor: createFixtureExecutor(),
    jobs: createMemoryJobStore(),
    workerId: 'web-test',
    maxAttempts: 2,
    jobTimeoutMs: 30_000,
    logger: { info() {}, warn() {}, error() {} },
  });
  engine.start();
  engines.push(engine);
  return engine;
}

/** A lab adapter that can be switched offline. */
function switchableLab(engine: LabEngine): LabAdapter & { offline: boolean } {
  const inner = createInProcessLabAdapter(engine);
  const lab = {
    offline: false,
    async health() {
      if (lab.offline) return { online: false as const, detail: 'The lab cannot be reached.' };
      return inner.health();
    },
    async submit(request: JobRequestV1) {
      if (lab.offline) throw new LabUnavailableError();
      return inner.submit(request);
    },
    async status(jobId: string) {
      if (lab.offline) throw new LabUnavailableError();
      return inner.status(jobId);
    },
    async cancel(jobId: string) {
      if (lab.offline) throw new LabUnavailableError();
      return inner.cancel(jobId);
    },
  };
  return lab;
}

/** A lab whose every job ends as failed: the worker was interrupted too often. */
function interruptedLab(): LabAdapter {
  const jobs = new Map<string, JobRequestV1>();
  let n = 0;
  return {
    async health() {
      return { online: true, health: { contract_version: '1', ok: true, worker_id: 'fake', runner: 'fixture', checks: CHECK_CATALOG.map((c) => c.ref), queued: 0, running: 0, detail: null } };
    },
    async submit(request) {
      n += 1;
      const jobId = `job_interrupted${String(n).padStart(4, '0')}`;
      jobs.set(jobId, request);
      return { contract_version: '1', job_id: jobId, state: 'queued', duplicate: false };
    },
    async status(jobId): Promise<JobStatusV1 | null> {
      const request = jobs.get(jobId);
      if (!request) return null;
      return {
        contract_version: '1',
        job_id: jobId,
        idempotency_key: request.idempotency_key,
        mode: request.mode,
        state: 'failed',
        attempt: 2,
        max_attempts: 2,
        source: request.source,
        checks_requested: request.checks,
        progress: { phase: 'failed', checks_done: 0, checks_total: request.checks.length },
        results: null,
        failure: { code: 'worker_interrupted', message: 'The worker stopped twice while running this job.' },
        accepted_at: request.submitted_at,
        started_at: request.submitted_at,
        finished_at: request.submitted_at,
        lab: { worker_id: 'fake', runner: 'fixture' },
      };
    },
    cancel: async () => null,
  };
}

describe('run pages', () => {
  it('shows an error outcome for the commit that does not start, and leaves the finding alone', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    await finishRun(world, alex, await startReview(alex, projectId, C1));
    const userId = userIdOf(world, alex);
    const before = world.services.store.listFindings(userId, projectId).find((f) => f.checkId === 'session-cookie-httponly')!;

    const run3 = await startReview(alex, projectId, C3);
    const page = await finishRun(world, alex, run3);
    expect(page.body).toContain(C3);
    expect(page.body).toContain('Error (no verdict)');
    expect(page.body).not.toContain('Passed');
    const after = world.services.store.getFinding(userId, before.id)!;
    expect(after.finding.status).toBe(before.status);
    expect(after.finding.status).toBe('open');
  });

  it('keeps two projects of one account apart, and shows unsupported for the Python repo', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const shop = await addProject(alex, SHOP.id);
    const notes = await addProject(alex, NOTES.id);
    expect(notes).not.toBe(shop);

    const shopRun = await startReview(alex, shop, C1);
    await finishRun(world, alex, shopRun);
    const notesRun = await startReview(alex, notes, NOTES.commits[0]!.sha);
    const notesPage = await finishRun(world, alex, notesRun);
    expect(notesPage.body).toContain('Unsupported (did not run)');
    expect(notesPage.body).not.toContain('Passed');

    const csrf = await alex.csrf();
    await alex.post(`/projects/${shop}/assistant/ask`, { _csrf: csrf, question: 'What are the open findings?' });
    await alex.post(`/projects/${notes}/notes`, { _csrf: csrf, body: 'notes-project-only note' });

    const shopProject = await alex.get(`/projects/${shop}`);
    const notesProject = await alex.get(`/projects/${notes}`);
    expect(shopProject.body).toContain(`/runs/${shopRun}`);
    expect(shopProject.body).not.toContain(`/runs/${notesRun}`);
    expect(notesProject.body).toContain(`/runs/${notesRun}`);
    expect(notesProject.body).not.toContain(`/runs/${shopRun}`);
    expect(notesProject.body).not.toContain('/findings/');

    const shopAssistant = await alex.get(`/projects/${shop}/assistant`);
    const notesAssistant = await alex.get(`/projects/${notes}/assistant`);
    expect(shopAssistant.body).toContain('What are the open findings?');
    expect(notesAssistant.body).not.toContain('What are the open findings?');
    expect(notesAssistant.body).toContain('notes-project-only note');
    expect(shopAssistant.body).not.toContain('notes-project-only note');

    // A run of one project cannot be compared through the other.
    expect((await alex.get(`/projects/${notes}/compare?base=${shopRun}&head=${notesRun}`)).status).toBe(404);
  });

  it('turns a double submit of the start-review form into one run', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const form = await reviewForm(alex, projectId, C1);
    const first = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    const second = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    expect(first.status).toBe(303);
    expect(second.location).toBe(first.location);
    await world.services.labEngine!.idle();
    const page = await alex.get(`/projects/${projectId}`);
    expect(new Set(page.body.match(/\/runs\/run_[0-9a-z]+/g)).size).toBe(1);
  });

  it('shows the lab offline state, refuses new reviews and keeps reports readable', async () => {
    const engine = ownEngine();
    const lab = switchableLab(engine);
    const world = makeWorld({ lab });
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const runId = await startReview(alex, projectId, C1);
    await engine.idle();
    expect((await alex.get(`/runs/${runId}`)).body).toContain('>Failed<');

    lab.offline = true;
    const page = await alex.get(`/projects/${projectId}`);
    expect(page.body).toContain('The lab is offline. Reports stay readable; new reviews cannot start until it is back.');
    expect(page.body).toMatch(/<button type="submit" class="button button--primary" id="review-start" disabled>Start review<\/button>/);

    const form = await reviewForm(alex, projectId, C2);
    const res = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    expect(res.status).toBe(503);
    expect(res.body).toContain('The lab is offline, so the review was not started');
    // The last run, the notice of new commits and the list of runs: no other run is named.
    expect(res.body.match(/href="\/runs\/run_[0-9a-z]+"/g)).toEqual(Array(3).fill(`href="/runs/${runId}"`));
    const userId = userIdOf(world, alex);
    expect(world.services.store.listRuns(userId, projectId).map((r) => r.id)).toEqual([runId]);

    const report = await alex.get(`/runs/${runId}`);
    expect(report.status).toBe(200);
    expect(report.body).toContain('>Failed<');
  });

  it('shows the revoked state with a recheck button, and brings the form back after a recheck', async () => {
    const github = createFixtureGitHubProvider();
    const world = makeWorld({ github });
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    const runId = await startReview(alex, projectId, C1);
    await finishRun(world, alex, runId);

    github.setAccess(userId, SHOP.id, false);
    const form = await reviewForm(alex, projectId, C2);
    const refused = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    expect(refused.status).toBe(409);
    expect(refused.body).toContain('Access to this repository was revoked, so the review was not started');
    expect(world.services.store.listRuns(userId, projectId)).toHaveLength(1);

    const page = await alex.get(`/projects/${projectId}`);
    expect(page.body).toContain('Recheck access');
    expect(page.body).toContain(`action="/projects/${projectId}/access/refresh"`);
    expect(page.body).not.toContain('name="requestToken"');
    expect((await alex.get(`/runs/${runId}`)).status).toBe(200);

    github.setAccess(userId, SHOP.id, true);
    const recheck = await alex.post(`/projects/${projectId}/access/refresh`, { _csrf: formValue(page.body, '_csrf') });
    expect(recheck.status).toBe(303);
    const back = await alex.get(`/projects/${projectId}`);
    expect(back.body).toContain('name="requestToken"');
    expect(back.body).not.toContain('Recheck access');
  });

  it('shows a failed lab job as incomplete, never as passed', async () => {
    const world = makeWorld({ lab: interruptedLab() });
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const runId = await startReview(alex, projectId, C1);
    const page = await alex.get(`/runs/${runId}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('Incomplete: the lab did not finish this run');
    expect(page.body).toContain('worker_interrupted');
    expect(page.body).toContain('No result (the run did not finish)');
    expect(page.body).not.toContain('Passed');
    expect(page.body).not.toContain('http-equiv="refresh"');
  });

  it('refreshes a run page only while the run is active', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const runId = await startReview(alex, projectId, C1);
    const userId = userIdOf(world, alex);
    if (world.services.store.getRun(userId, runId)!.state !== 'complete') {
      const page = await alex.get(`/runs/${runId}`);
      if (/Queued|Running/.test(page.body)) expect(page.body).toContain('<meta http-equiv="refresh" content="3">');
    }
    const done = await finishRun(world, alex, runId);
    expect(done.body).not.toContain('http-equiv="refresh"');
  });
});

describe('what a run changed in findings', () => {
  async function shop() {
    const clock = fixedClock();
    const lab = scriptedLab();
    const github = createFixtureGitHubProvider();
    const compare = github.compareCommits.bind(github);
    const world = makeWorld({ clock, lab, github });
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const changes = async (runId: string) => {
      const { body } = await alex.get(`/runs/${runId}`);
      return body.slice(body.indexOf('What this run changed in findings')).split('</section>')[0]!.match(/<li>.*?<\/li>/gs) ?? [];
    };
    return {
      changes,
      store: world.services.store,
      get: async (url: string) => (await alex.get(url)).body,
      findingPage: async () => (await alex.get(`/findings/${world.services.store.listFindings(userIdOf(world, alex), projectId)[0]!.id}`)).body,
      finding: () => world.services.store.listFindings(userIdOf(world, alex), projectId)[0]!,
      relationsKnown(known: boolean) {
        github.compareCommits = known ? compare : async () => { throw new Error('compare failed'); };
      },
      async review(sha: string, outcome: 'pass' | 'fail', result = cookieResult(outcome)) {
        lab.nextResults = [result];
        const runId = await startReview(alex, projectId, sha, ['session-cookie-httponly@1']);
        await changes(runId);
        clock.advance(60_000);
        return runId;
      },
    };
  }

  it('is one statement per finding when a pass that did not count at first counts later', async () => {
    const { review, changes, relationsKnown } = await shop();
    await review(C1, 'fail');
    relationsKnown(false);
    const late = await review(C2, 'pass');
    const [before] = await changes(late);
    expect(before).toContain('the finding stays open. <span class="muted">Recorded 2026-12-19 12:01:00 UTC. State now: Open.</span>');
    relationsKnown(true);
    await review(C2, 'pass');
    const after = await changes(late);
    expect(after).toHaveLength(1);
    expect(after[0]).toContain('</a>: Verified fixed. ');
    expect(after[0]).toContain('Recorded 2026-12-19 12:02:00 UTC. State now: Verified fixed.');
    expect(after[0]).toContain('Recorded before that: 2026-12-19 12:01:00 UTC, Check passed on a commit that is not newer (not counted as a fix).');
    expect(after[0]).not.toContain('stays open');
  });

  it('says the state now where a later run changed it', async () => {
    const { review, changes } = await shop();
    const first = await review(C1, 'fail');
    const fixed = await review(C2, 'pass');
    expect((await changes(first))[0]).toContain(`State now: Verified fixed, by <a href="/runs/${fixed}">another run</a>.`);
    expect((await changes(fixed))[0]).toContain('State now: Verified fixed.');
    await review(C3, 'fail');
    const [withdrawn] = await changes(fixed);
    expect(withdrawn).toContain('</a>: Verified fixed. ');
    expect(withdrawn).toContain('Recorded 2026-12-19 12:01:00 UTC. State now: Open.');
  });

  it('names a finding that older records credit to this run without an event, as its export does', async () => {
    const { review, changes, store, finding } = await shop();
    await review(C1, 'fail');
    await review(C2, 'pass');
    const later = await review(C3, 'pass');
    expect(await changes(later)).toEqual([]);
    store.updateFinding(finding().id, { resolvedRunId: later });
    const [item] = await changes(later);
    expect(item).toContain('</a>: Verified fixed. The records name this run as the one that settled it, but not when.');
  });

  it('shows on every page that a finding requires verification once the evidence on record turns out not to show the fix', async () => {
    const { review, changes, store, finding, findingPage, get } = await shop();
    await review(C1, 'fail');
    const unconfirmed = cookieResult('pass');
    unconfirmed.observations[0]!.evidence[0]!.data = { attributes: ['Path=/'] };
    const old = await review(C2, 'pass', unconfirmed);
    const { id, projectId } = finding();
    // As the site of that time closed it. A new relation is one of the things that have it looked at again.
    store.updateFinding(id, { status: 'verified_fixed', resolvedRunId: old });
    store.addFindingEvent({ findingId: id, projectId, runId: old, observationId: null, type: 'verified_fixed', detail: 'The check passed, so this is verified fixed.' });
    store.putCommitRelation(projectId, C1, 'd'.repeat(40), 'ahead');

    const label = 'Verification withdrawn (not a new failure)';
    const page = await findingPage(); // the first page anybody opens is right already
    expect(page).toContain('<strong>Status:</strong> <span class="badge badge--noverdict">Verification required</span>');
    expect(page).not.toContain('<dt>Resolved by</dt>');
    expect(page).toContain(`<strong>${label}</strong>`);
    expect(page).toContain('does not show that the sign-in was confirmed');
    const [item] = await changes(old);
    expect(item).toContain(`</a>: ${label}. `);
    expect(item).toMatch(/State now: Verification required\.<\/span> <span class="muted">Recorded before that: .*Verified fixed \(invalidated\)/);
    expect(await get(`/projects/${projectId}`)).not.toContain('Verified fixed');
    expect(JSON.parse(await get(`/api/v1/findings/${id}`))).toMatchObject({ finding: { status: 'verification_required', resolvedRunId: null } });
    expect(await get(`/projects/${projectId}/export.md`)).toMatch(/\*\*State now:\*\* Verification required$/m);

    const confirmed = await review(C3, 'pass');
    expect((await changes(confirmed))[0]).toContain('</a>: Verified fixed. ');
    expect(await findingPage()).toContain(`<dt>Resolved by</dt><dd><a href="/runs/${confirmed}">`);
  });
});
