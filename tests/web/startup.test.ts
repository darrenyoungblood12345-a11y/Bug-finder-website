import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { composeServices, silentLogger } from '../../src/compose.ts';
import type { ServiceOverrides } from '../../src/compose.ts';
import type { AppConfig } from '../../src/config.ts';
import { ConfigError } from '../../src/config.ts';
import type { LockProbe } from '../../src/core/process-lock.ts';
import type { LabAdapter } from '../../src/core/ports.ts';
import { openStore } from '../../src/db/index.ts';
import { agentNameFor } from '../../src/hermes/names.ts';
import type { TrafficWriter } from '../../src/lab/traffic.ts';
import { WebsiteStartError, startWebsite } from '../../src/startup.ts';
import type { RunningWebsite } from '../../src/startup.ts';
import { buildApp } from '../../src/web/app.ts';
import { FIXTURE_REPOS } from '../../fixtures/manifest.ts';
import { fakeHost, hermesConfig } from '../hermes/helpers.ts';
import type { FakeHost } from '../hermes/helpers.ts';
import { COOKIE, COOKIE_KEY, cookieResult } from '../reviews/helpers.ts';
import { addProject, fixtureConfig, liveConfig, signIn, startReview, userIdOf } from './helpers.ts';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function dataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-startup-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The lock's view of the machine from a process of its own: the tests start two sites in one process. */
const asProcess = (pid: number, running: number[] = [1001, 1002]): LockProbe => ({
  pid,
  bootId: () => 'boot',
  procStart: () => '1',
  pidExists: (other) => running.includes(other),
});

/** Port 0: any free one. */
async function started(config: AppConfig, overrides: ServiceOverrides, lockProbe: LockProbe): Promise<RunningWebsite> {
  const site = await startWebsite({ ...config, port: 0 }, { overrides: { logger: silentLogger, ...overrides }, lockProbe });
  cleanups.push(() => stop(site));
  return site;
}
async function stop(site: RunningWebsite): Promise<void> {
  await site.app.close();
  await site.close();
}
const portOf = (site: Pick<RunningWebsite, 'app'>) => (site.app.server.address() as AddressInfo).port;

/** A site as it was before the lock: it serves its port and works on the database, and nothing else says so. */
async function startedWithoutLock(config: AppConfig, overrides: ServiceOverrides): Promise<Pick<RunningWebsite, 'app' | 'services'>> {
  const services = composeServices(config, { logger: silentLogger, ...overrides });
  services.start();
  const app = buildApp(services);
  await app.listen({ host: config.host, port: 0 });
  cleanups.push(async () => {
    await app.close();
    await services.close();
  });
  return { app, services };
}

/** The guard beside each one stays, so that it is always the same file. */
const lockFiles = (dir: string) => fs.readdirSync(dir).filter((name) => name.endsWith('.lock'));
const moment = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
async function until(what: string, test: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (test()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waited in vain for: ${what}`);
}

const lab: LabAdapter = {
  health: async () => ({ online: false, detail: 'not reachable in tests' }),
  submit: async () => {
    throw new Error('not used');
  },
  status: async () => null,
  cancel: async () => null,
};
const live = (dir: string): AppConfig => ({ ...liveConfig(dir), hermes: hermesConfig() });

/** A question that its agent is answering, until `finish` is called. */
async function askedOn(site: Pick<RunningWebsite, 'services'>, host: FakeHost) {
  let finish!: (answer: string) => void;
  host.answer = () => new Promise<string>((resolve) => (finish = resolve));
  const { store, assistant } = site.services;
  const user = store.upsertGitHubUser({ githubUserId: 4242, login: 'example-user', displayName: 'Example' });
  const project = store.createProject({ userId: user.id, mode: 'live', repoId: 1, repoFullName: 'example-user/api', installationId: 7, defaultBranch: 'main' });
  const answers = assistant.ask(user, project.id, 'How are we doing?');
  await until('the run to be recorded', () => store.listAgentRuns().some((run) => run.runId !== null));
  return { answers, finish: () => finish('We are doing fine.'), recorded: store.listAgentRuns() };
}

/** A review in the demo's in-process lab that is at work until `finish` is called. */
async function reviewing(start: (config: AppConfig, overrides: ServiceOverrides) => Promise<Pick<RunningWebsite, 'app' | 'services'>>, dir: string) {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => (finish = resolve));
  const asked = { first: 0, second: 0 };
  const writer = (who: keyof typeof asked): TrafficWriter => ({
    model: 'stand-in',
    write: async () => {
      asked[who]++;
      await gate;
      return JSON.stringify({ values: ['hello there my friend'] });
    },
  });
  const site = await start(fixtureConfig(dir), { trafficWriters: [writer('first')] });
  const client = await signIn(site.app);
  const repo = FIXTURE_REPOS[2]!;
  const runId = await startReview(client, await addProject(client, repo.id), repo.commits[0]!.sha, [`${CHECK_INPUT_NOT_LOGGED.id}@${CHECK_INPUT_NOT_LOGGED.version}`]);
  await until('the lab to be at work', () => asked.first > 0);
  const jobsDir = path.join(dir, 'fixture-lab-jobs');
  const jobs = () => fs.readdirSync(jobsDir).sort().map((name) => fs.readFileSync(path.join(jobsDir, name), 'utf8'));
  expect(jobs().map((job) => JSON.parse(job))).toMatchObject([{ state: 'running', attempt: 1 }]);
  return {
    site,
    asked,
    jobs,
    second: { trafficWriters: [writer('second')], logger: silentLogger },
    async ends(): Promise<unknown> {
      finish();
      await site.services.labEngine!.idle();
      await site.services.reviews.syncActiveRuns();
      return site.services.store.getRunReport(userIdOf({ ...site, dir }, client), runId)!.run;
    },
  };
}

describe('starting a website after one that stopped while it was submitting a review', () => {
  it('takes the review up as one whose answer was lost', async () => {
    const dir = dataDir();
    const config = fixtureConfig(dir);
    const store = openStore({ path: config.databasePath });
    const user = store.ensureFixtureUser({ login: 'fixture-alex', displayName: 'Alex' });
    const project = store.createProject({ userId: user.id, mode: 'fixture', repoId: 1, repoFullName: 'demo/shop', installationId: null, defaultBranch: 'main' });
    const run = store.createRun({
      projectId: project.id,
      userId: user.id,
      mode: 'fixture',
      commitSha: 'a'.repeat(40),
      commitSummary: 'x',
      commitCommittedAt: null,
      checksRequested: [{ id: 'cookie-flags-source', version: '1' }],
      idempotencyKey: 'rv_interrupted-submission',
      snapshotId: 'b'.repeat(64),
      commitRelations: {},
    });
    store.beginSubmission(run.id);
    store.close();

    const site = await started(config, { lab }, asProcess(1001));
    expect(site.services.store.listSubmissions(run.id)).toEqual([]);
    expect(site.services.store.getRunUnscoped(run.id)).toMatchObject({ state: 'queued', labUnreachableSince: expect.any(String) });
  });
});

describe('starting a website on findings that an earlier version recorded', () => {
  it('brings them in line before the first request, and asks GitHub for the rest while it runs', async () => {
    const config = fixtureConfig(dataDir());
    const repo = FIXTURE_REPOS[0]!;
    const store = openStore({ path: config.databasePath });
    const user = store.ensureFixtureUser({ login: 'fixture-alex', displayName: 'Alex' });
    const project = store.createProject({ userId: user.id, mode: 'fixture', repoId: repo.id, repoFullName: repo.fullName, installationId: null, defaultBranch: 'main' });
    const [failed, passed] = (['fail', 'pass'] as const).map((outcome, i) => {
      const run = store.createRun({
        projectId: project.id,
        userId: user.id,
        mode: 'fixture',
        commitSha: repo.commits[i]!.sha,
        commitSummary: 'x',
        commitCommittedAt: null,
        checksRequested: [COOKIE],
        idempotencyKey: `rv_${outcome}`,
        snapshotId: 'b'.repeat(64),
        commitRelations: {},
      });
      store.saveRunResults(run.id, [cookieResult(outcome)]);
      return store.updateRun(run.id, { state: 'complete', reconciled: true });
    });
    // Closed, though nothing on record says that the commit it passed on is newer.
    const { id } = store.insertFinding({ projectId: project.id, checkId: COOKIE.id, key: COOKIE_KEY, kind: 'failed_assertion', title: 'x', severity: 'high', firstRunId: failed!.id, lastSeenRunId: failed!.id, lastSeenCommitSha: failed!.commitSha });
    store.updateFinding(id, { status: 'verified_fixed', resolvedRunId: passed!.id });
    store.close();

    const { services } = await started({ ...config, lab: { ...config.lab, pollIntervalMs: 10 } }, { lab }, asProcess(1001));
    const finding = () => services.store.getFinding(user.id, id)!.finding;
    expect(finding()).toMatchObject({ status: 'verification_required', resolvedRunId: null });
    services.startPolling();
    await until('GitHub to be asked how the two commits relate', () => finding().status !== 'verification_required');
    expect(finding()).toMatchObject({ status: 'verified_fixed', resolvedRunId: passed!.id });
  });
});

describe('starting a second website on a database that one is serving', () => {
  it('touches neither the answer in progress nor the database, and says what to do', async () => {
    const dir = dataDir();
    const host = fakeHost();
    const first = await started(live(dir), { lab, fetch: host.fetch }, asProcess(1001));
    const { answers, finish, recorded } = await askedOn(first, host);
    const calls = host.calls.length;

    const second = startWebsite({ ...live(dir), port: 0 }, { overrides: { lab, fetch: host.fetch, logger: silentLogger }, lockProbe: asProcess(1002) });
    await expect(second).rejects.toThrow(WebsiteStartError);
    await expect(second).rejects.toThrow(/Another website \(process 1001\) holds .*app\.db\.lock.*stop it first, or give this one a DATA_DIR of its own/);
    await moment();
    expect(host.calls.slice(calls).filter((call) => call.method !== 'GET')).toEqual([]);
    expect(first.services.store.listAgentRuns()).toEqual(recorded);

    finish();
    expect((await answers).map((m) => m.source)).toContain('agent');
    expect(lockFiles(dir)).toEqual(['app.db.lock']); // still the first one's
    await stop(first);
    expect(lockFiles(dir)).toEqual([]);
  });

  it('does not run the review again that the demo\'s own lab is working on', async () => {
    const dir = dataDir();
    const { asked, jobs, second, ends } = await reviewing((config, overrides) => started(config, overrides, asProcess(1001)), dir);
    const before = jobs();
    await expect(startWebsite({ ...fixtureConfig(dir), port: 0 }, { overrides: second, lockProbe: asProcess(1002) })).rejects.toThrow(/Another website/);
    await moment();
    expect(jobs()).toEqual(before);
    expect(asked.second).toBe(0);
    expect(await ends()).toMatchObject({ state: 'complete' });
  });

  it('starts a demo and a live site on one data folder, since each has its own database', async () => {
    const dir = dataDir();
    await started(live(dir), { lab, fetch: fakeHost().fetch }, asProcess(1001));
    await started(fixtureConfig(dir), {}, asProcess(1002));
    expect(lockFiles(dir).sort()).toEqual(['app.db.lock', 'fixture.db.lock']);
  });

  it('knows a database by the file it is, also through a link', async () => {
    const dir = dataDir();
    const other = dataDir();
    await started(fixtureConfig(dir), {}, asProcess(1001));
    fs.symlinkSync(path.join(dir, 'fixture.db'), path.join(other, 'fixture.db'));
    await expect(startWebsite({ ...fixtureConfig(other), port: 0 }, { overrides: { logger: silentLogger }, lockProbe: asProcess(1002) })).rejects.toThrow(/Another website/);
  });
});

describe('starting the website on a port that is taken', () => {
  it('has not ended the answer of a site from before the lock, which holds only the port', async () => {
    const dir = dataDir();
    const host = fakeHost();
    const first = await startedWithoutLock(live(dir), { lab, fetch: host.fetch });
    const { answers, finish, recorded } = await askedOn(first, host);

    const second = startWebsite({ ...live(dir), port: portOf(first) }, { overrides: { lab, fetch: host.fetch, logger: silentLogger }, lockProbe: asProcess(1002) });
    await expect(second).rejects.toThrow(WebsiteStartError);
    await expect(second).rejects.toThrow(/Could not listen on port \d+/);
    await moment();
    expect(host.stops).toEqual([]);
    expect(host.deletedSessions).toEqual([]);
    expect(first.services.store.listAgentRuns()).toEqual(recorded);
    expect(lockFiles(dir)).toEqual([]);

    finish();
    expect((await answers).map((m) => m.source)).toContain('agent');
  });

  it('has not run the review again that such a site\'s own lab is working on', async () => {
    const dir = dataDir();
    const { site, asked, jobs, second, ends } = await reviewing(startedWithoutLock, dir);
    const before = jobs();
    await expect(startWebsite({ ...fixtureConfig(dir), port: portOf(site) }, { overrides: second, lockProbe: asProcess(1002) })).rejects.toThrow(/Could not listen/);
    await moment();
    expect(jobs()).toEqual(before);
    expect(asked.second).toBe(0);
    expect(await ends()).toMatchObject({ state: 'complete' });
  });
});

describe('starting the website beside one that the lock does not know of', () => {
  it('leaves the answer in progress to the site that is giving it, and cleans up once that site is gone', async () => {
    const dir = dataDir();
    const host = fakeHost();
    const services = composeServices(live(dir), { lab, fetch: host.fetch, logger: silentLogger });
    cleanups.push(() => services.close());
    const { answers, finish, recorded } = await askedOn({ services }, host);

    // Another port, so nothing keeps the second one from starting.
    const second = await started(live(dir), { lab, fetch: host.fetch }, asProcess(1002));
    await moment();
    expect(host.stops).toEqual([]);
    expect(host.deletedSessions).toEqual([]);
    expect(second.services.store.listAgentRuns()).toEqual(recorded);
    finish();
    expect((await answers).map((m) => m.source)).toContain('agent');
    await until('the first site to end its own run', () => second.services.store.listAgentRuns().length === 0);

    // This time it is killed while the agent answers.
    services.store.setAgentRunId(services.store.beginAgentRun(recorded[0]!.agentName), 'run_left0001');
    host.runs.set('run_left0001', { id: 'run_left0001', agent: recorded[0]!.agentName, body: {}, status: 'running', stopRequested: false });
    await stop(second);
    const third = await started(live(dir), { lab, fetch: host.fetch }, asProcess(1002));
    await moment();
    expect(host.stops).toEqual([]);
    services.store.close();
    await until('the run to be cleaned up', () => third.services.store.listAgentRuns().length === 0);
    expect(host.stops).toEqual(['run_left0001']);
    expect(host.deletedSessions).toContain('run_left0001');
  });

  it('knows a run by the process that recorded it, whoever else reads the database', async () => {
    const dir = dataDir();
    const host = fakeHost();
    const agent = agentNameFor('usr_alice', 'prj_shop');
    host.homes.add(agent);
    host.served.add(agent);
    for (const [id, pid] of [['run_gone0001', 1001], ['run_here0001', 1003]] as const) {
      const owner = JSON.stringify({ pid, token: 'a'.repeat(32), bootId: 'boot', procStart: '1', startedAt: '' });
      const store = openStore({ path: path.join(dir, 'app.db'), owner });
      host.runs.set(id, { id, agent, body: {}, status: 'running', stopRequested: false });
      store.setAgentRunId(store.beginAgentRun(agent), id);
      store.close();
    }
    const reader = openStore({ path: path.join(dir, 'app.db') });
    cleanups.push(() => reader.close());
    const site = await started(live(dir), { lab, fetch: host.fetch }, asProcess(1002, [1002, 1003]));
    await until('the run of the process that is gone to be cleaned up', () => site.services.store.listAgentRuns().length === 1);
    expect(host.stops).toEqual(['run_gone0001']);
    expect(site.services.store.listAgentRuns()).toMatchObject([{ runId: 'run_here0001' }]);
  });
});

describe('the lock of the website', () => {
  it('is taken over from a site that is gone, whose run is then cleaned up', async () => {
    const dir = dataDir();
    const host = fakeHost();
    const config = live(dir);
    fs.writeFileSync(path.join(dir, 'app.db.lock'), JSON.stringify({ pid: 1001, token: 'a'.repeat(32), bootId: 'boot', procStart: '1', startedAt: '' }));
    const before = composeServices(config, { lab, fetch: host.fetch, logger: silentLogger });
    const agent = agentNameFor('usr_alice', 'prj_shop');
    host.homes.add(agent);
    host.served.add(agent);
    host.runs.set('run_left0001', { id: 'run_left0001', agent, body: {}, status: 'running', stopRequested: false });
    before.store.setAgentRunId(before.store.beginAgentRun(agent), 'run_left0001');
    await before.close();
    expect(host.stops).toEqual([]);

    const site = await started(config, { lab, fetch: host.fetch }, asProcess(1002, [1002]));
    await until('the run to be cleaned up', () => site.services.store.listAgentRuns().length === 0);
    expect(host.stops).toEqual(['run_left0001']);
  });

  it('is given up when the start fails for another reason', async () => {
    const dir = dataDir();
    await stop(await startWebsite({ ...live(dir), port: 0 }, { overrides: { lab, logger: silentLogger }, lockProbe: asProcess(1001) }));
    const elsewhere = live(dir);
    elsewhere.github = { ...elsewhere.github, apiBaseUrl: 'https://api.other.example.com' };
    await expect(startWebsite({ ...elsewhere, port: 0 }, { overrides: { lab, logger: silentLogger }, lockProbe: asProcess(1001) })).rejects.toThrow(ConfigError);
    expect(lockFiles(dir)).toEqual([]);
  });

  it('stops a start that lost it to another starter before anything is cleaned up', async () => {
    const dir = dataDir();
    const host = fakeHost();
    const config = live(dir);
    const before = composeServices(config, { lab, fetch: host.fetch, logger: silentLogger });
    before.store.setAgentRunId(before.store.beginAgentRun(agentNameFor('usr_alice', 'prj_shop')), 'run_left0001');
    await before.close();

    const starting = startWebsite({ ...config, port: 0 }, { overrides: { lab, fetch: host.fetch, logger: silentLogger }, lockProbe: asProcess(1001) });
    const theirs = JSON.stringify({ pid: 1002, token: 'b'.repeat(32), bootId: 'boot', procStart: '1', startedAt: '' });
    fs.writeFileSync(path.join(dir, 'app.db.lock'), theirs); // while the port is being bound
    await expect(starting).rejects.toThrow(/took over the lock/);
    await moment();
    expect(host.calls).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'app.db.lock'), 'utf8')).toBe(theirs);
  });
});
