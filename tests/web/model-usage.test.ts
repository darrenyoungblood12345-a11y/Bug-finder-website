import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_REPOS } from '../../fixtures/manifest.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { ModelUsage, Run, RunReport } from '../../src/core/types.ts';
import { openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { createHttpLabAdapter } from '../../src/lab/adapters.ts';
import type { ModelUsageV1 } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import { createTrafficWriters } from '../../src/lab/traffic.ts';
import { createWorkerServer } from '../../src/lab/worker-server.ts';
import { formatShare } from '../../src/web/labels.ts';
import { renderRun } from '../../src/web/views/run.ts';
import { SECRET, deferred, quietLogger, waitFor } from '../lab-core/helpers.ts';
import { C1 as SHOP_SHA, COOKIE, cookieResult, scriptedLab, service, token, world } from '../reviews/helpers.ts';
import { NOTES, addProject, closeWorlds, makeWorld, signIn, startReview } from './helpers.ts';

const TEAM_NOTES = FIXTURE_REPOS.find((repo) => repo.fullName === 'fixture-lab/team-notes')!;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  await closeWorlds();
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** The words of the page's Model block, without markup. */
function modelBlock(page: string): string {
  const section = /<h2>Model<\/h2>([\s\S]*?)<\/section>/.exec(page)?.[1];
  if (section === undefined) throw new Error('no Model block');
  return section.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}

/** A stand-in OpenAI-compatible server. Each answer waits for the gate; no model runs. */
async function standInModels(usageFor: (model: string) => unknown, gate: Promise<void>) {
  let asked = 0;
  const server = http.createServer((req, res) => {
    // The project page has the lab ask whether the server is there.
    if (req.method === 'GET') return void res.end('{"data":[]}');
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      asked += 1;
      const { model } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
      await gate;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content: `A note ${asked}` }, finish_reason: 'stop' }], usage: usageFor(model) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { asked: () => asked, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

/** The website talking over HTTP to a worker that runs the real fixture executor. */
async function siteAndWorker(modelBaseUrl: string, names: string[]) {
  const trafficWriters = createTrafficWriters({ baseUrl: modelBaseUrl, apiKey: null, name: 'main-model', contextTokens: 10_000, maxOutputTokens: null, timeoutMs: 20_000 }, names);
  const engine = createLabEngine({
    executor: createFixtureExecutor({ trafficWriters }),
    jobs: createMemoryJobStore(),
    workerId: 'usage-test',
    maxAttempts: 2,
    jobTimeoutMs: 60_000,
    logger: quietLogger,
  });
  engine.start();
  const worker = createWorkerServer({ engine, sharedSecret: SECRET });
  await worker.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(async () => {
    await worker.close();
    await engine.stop();
  });
  const lab = createHttpLabAdapter({ baseUrl: `http://127.0.0.1:${(worker.server.address() as AddressInfo).port}`, sharedSecret: SECRET, timeoutMs: 5000 });
  const site = makeWorld({ lab });
  const client = await signIn(site.app);
  return { engine, client, projectId: await addProject(client, TEAM_NOTES.id) };
}

describe('model usage from the model server to the run page', () => {
  it('shows the open call as an estimate, then the exact numbers of every model', async () => {
    const gate = deferred();
    const model = await standInModels(
      (name) => (name === 'main-model' ? { prompt_tokens: 1200, completion_tokens: 50, total_tokens: 1250, prompt_tokens_details: { cached_tokens: 1000 } } : undefined),
      gate.promise,
    );
    const { engine, client, projectId } = await siteAndWorker(model.baseUrl, ['main-model', 'second-model']);
    const runId = await startReview(client, projectId, TEAM_NOTES.commits[0]!.sha, [`${CHECK_INPUT_NOT_LOGGED.id}@${CHECK_INPUT_NOT_LOGGED.version}`]);
    await waitFor(() => model.asked() === 1, 10_000);

    const live = modelBlock((await client.get(`/runs/${runId}`)).body);
    expect(live).toMatch(/^main-model Right now Waiting for the model's reply since \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC\. Prompt: about \d+ tokens, \d% of the configured context window \(estimate\)\. Answered calls 0 /);
    expect(live).toContain('No reply from this model yet, so there are no token counts.');
    expect(live).not.toContain('Input tokens');
    const running = (await client.get(`/api/v1/runs/${runId}`)).json<RunReport>().run;
    expect(running.modelUsage).toEqual([expect.objectContaining({ model: 'main-model', calls: 0, inFlight: { promptTokensEstimate: expect.any(Number), startedAt: expect.any(String) } })]);

    gate.resolve();
    await engine.idle();
    const done = (await client.get(`/runs/${runId}`)).body;
    expect(done).toContain('Finished');
    const block = modelBlock(done);
    expect(block).toContain('main-model Answered calls 4 Configured context window 1,200 of 10,000 tokens, 12% (largest prompt) Input tokens 4,800, of which 4,000 reported as cached Output tokens 200 Total tokens 5,000');
    expect(block).toContain('second-model Answered calls 4 Not counted 4 of 4 answered calls: the model server sent no token counts with those replies.');
    expect(block).not.toMatch(/estimate|Waiting|Right now|reasoning/);

    const { run } = (await client.get(`/api/v1/runs/${runId}`)).json<RunReport>();
    const main: ModelUsage = { model: 'main-model', contextTokens: 10_000, calls: 4, callsWithoutUsage: 0, inputTokens: 4800, outputTokens: 200, totalTokens: 5000, cachedInputTokens: 4000, reasoningTokens: null, largestPromptTokens: 1200, inFlight: null };
    expect(run.modelUsage).toEqual([
      main,
      { ...main, model: 'second-model', contextTokens: null, callsWithoutUsage: 4, inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: null, largestPromptTokens: 0 },
    ]);
  }, 40_000);

  it('says that no model was used when the checks asked none', async () => {
    const site = makeWorld();
    const client = await signIn(site.app);
    const runId = await startReview(client, await addProject(client, NOTES.id), NOTES.commits[0]!.sha, ['cookie-flags-source@1']);
    await site.services.labEngine!.idle();
    expect(modelBlock((await client.get(`/runs/${runId}`)).body)).toBe('No model was used by the checks of this review.');
    expect((await client.get(`/api/v1/runs/${runId}`)).json<RunReport>().run.modelUsage).toEqual([]);
  }, 20_000);
});

describe('model usage stored with a run', () => {
  const reported = (extra: Partial<ModelUsageV1> = {}): ModelUsageV1 => ({
    model: 'main-model', context_tokens: 1000, calls: 2, calls_without_usage: 0, input_tokens: 100, output_tokens: 10, total_tokens: 110,
    cached_input_tokens: null, reasoning_tokens: null, largest_prompt_tokens: 60, in_flight: { prompt_tokens_estimate: 70, started_at: '2026-12-19T12:00:02.000Z' }, ...extra,
  });

  /** A run on a scripted lab whose answers this test changes step by step. */
  async function followed() {
    const w = world();
    cleanups.push(() => w.store.close());
    const shop = FIXTURE_REPOS[0]!;
    const project = w.store.createProject({ mode: 'fixture', installationId: null, defaultBranch: 'main', userId: w.alex.id, repoId: shop.id, repoFullName: shop.fullName });
    const lab = scriptedLab();
    let answer: { usage?: ModelUsageV1[]; attempt?: number } = {};
    const inner = lab.status.bind(lab);
    lab.status = async (jobId) => {
      const status = await inner(jobId);
      return status && { ...status, attempt: answer.attempt ?? status.attempt, ...(answer.usage ? { model_usage: answer.usage } : {}) };
    };
    lab.nextScript = { kind: 'status', state: 'running' };
    const reviews = service(w, lab);
    const { run } = await reviews.startReview(w.alex, project.id, { commitSha: SHOP_SHA, checks: [COOKIE], requestToken: token() });
    const jobId = w.store.getRunUnscoped(run.id)!.labJobId!;
    return {
      lab,
      jobId,
      async sync(next: typeof answer): Promise<Run> {
        answer = next;
        return (await reviews.syncRun(w.alex.id, run.id))!;
      },
    };
  }

  it('replaces the numbers of an interrupted attempt with those of the retry', async () => {
    const { sync, lab, jobId } = await followed();
    expect((await sync({ usage: [reported()] })).modelUsage).toEqual([expect.objectContaining({ calls: 2, totalTokens: 110 })]);
    // The retry has reported nothing yet: the old numbers are not its numbers.
    expect(await sync({ attempt: 2 })).toMatchObject({ attempt: 2, modelUsage: null });
    lab.script.set(jobId, { kind: 'complete', results: [cookieResult('pass')] });
    const done = await sync({ attempt: 2, usage: [reported({ calls: 1, total_tokens: 55, in_flight: null })] });
    expect(done).toMatchObject({ state: 'complete', modelUsage: [{ calls: 1, totalTokens: 55, inFlight: null }] });
  });

  it('keeps the last numbers of a run that fails without any, and clears the open call', async () => {
    const lost = await followed();
    await lost.sync({ usage: [reported()] });
    lost.lab.script.set(lost.jobId, { kind: 'mismatch', results: [cookieResult('pass')] });
    expect(await lost.sync({})).toMatchObject({ state: 'failed', modelUsage: [{ calls: 2, totalTokens: 110, inFlight: null }] });

    const interrupted = await followed();
    await interrupted.sync({ usage: [reported()] });
    interrupted.lab.script.set(interrupted.jobId, { kind: 'failed', failure: { code: 'worker_interrupted', message: 'stopped' } });
    expect(await interrupted.sync({ attempt: 1 })).toMatchObject({ state: 'failed', modelUsage: [{ calls: 2, totalTokens: 110, inFlight: null }] });
  });

  it('stays "not reported" with a worker that does not send it', async () => {
    const { sync, lab, jobId } = await followed();
    expect((await sync({})).modelUsage).toBeNull();
    lab.script.set(jobId, { kind: 'complete', results: [cookieResult('pass')] });
    expect(await sync({})).toMatchObject({ state: 'complete', modelUsage: null });
  });

  it('a run stored before the column existed is read, and its page says there are no numbers', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-usage-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'store.sqlite');
    const before = MIGRATIONS.findIndex((sql) => sql.includes('ADD COLUMN model_usage'));
    const raw = new Database(file);
    for (const sql of MIGRATIONS.slice(0, before)) raw.exec(sql);
    raw.pragma(`user_version = ${before}`);
    raw.exec(`
      INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at)
        VALUES ('usr_old0000000000', NULL, 'old', 'Old', 1, '2026-01-01T00:00:00.000Z');
      INSERT INTO projects (id, user_id, mode, repo_id, repo_full_name, installation_id, default_branch, access_state, access_checked_at, created_at)
        VALUES ('prj_old0000000000', 'usr_old0000000000', 'fixture', 1, 'demo/shop', NULL, 'main', 'ok', NULL, '2026-01-01T00:00:00.000Z');
      INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, commit_committed_at, checks_requested,
          idempotency_key, snapshot_id, lab_job_id, state, attempt, progress, failure, commit_relations, lab_runner,
          lab_worker_id, lab_unreachable_since, reconciled, created_at, started_at, finished_at)
        VALUES ('run_old0000000000', 'prj_old0000000000', 'usr_old0000000000', 'fixture', '${SHOP_SHA}', 'Old run', NULL,
          '[{"id":"session-cookie-httponly","version":"1"}]', 'rv_old', '${'a'.repeat(64)}', NULL, 'complete', 1, NULL, NULL, '{}', NULL,
          NULL, NULL, 1, '2026-01-01T00:00:00.000Z', NULL, NULL);
    `);
    raw.close();
    const store = openStore({ path: file });
    cleanups.push(() => store.close());
    const report = store.getRunReport('usr_old0000000000', 'run_old0000000000')!;
    expect(report.run.modelUsage).toBeNull();
    expect(modelBlock(page(report))).toBe('The lab did not report model use for this review, so there are no numbers to show.');
  });
});

describe('a stored value that is not a list of usage entries', () => {
  const good: ModelUsage = { model: 'm', contextTokens: null, calls: 1, callsWithoutUsage: 0, inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: null, reasoningTokens: null, largestPromptTokens: 1, inFlight: null };

  it('reads as not reported and breaks no page', async () => {
    const site = makeWorld();
    const client = await signIn(site.app);
    const projectId = await addProject(client, NOTES.id);
    const runId = await startReview(client, projectId, NOTES.commits[0]!.sha, ['cookie-flags-source@1']);
    await site.services.labEngine!.idle();
    await client.get(`/runs/${runId}`);
    const raw = new Database(site.services.config.databasePath);
    const store = (value: string) => raw.prepare('UPDATE runs SET model_usage = ? WHERE id = ?').run(value, runId);
    const bad = ['not json', '', '{}', '"x"', '5', '[1]', '[null]', '[{}]', '[{"model":"m"}]', JSON.stringify([good, { ...good, calls: -1 }]), JSON.stringify([{ ...good, inFlight: {} }]), JSON.stringify([{ ...good, totalTokens: '2' }])];
    try {
      for (const value of bad) {
        store(value);
        for (const url of [`/runs/${runId}`, `/runs/${runId}/export`, `/projects/${projectId}`, '/projects']) expect((await client.get(url)).status, `${url} with ${value}`).toBe(200);
        expect((await client.get(`/api/v1/runs/${runId}`)).json<RunReport>().run.modelUsage, value).toBeNull();
      }
      store(JSON.stringify([good]));
      expect((await client.get(`/api/v1/runs/${runId}`)).json<RunReport>().run.modelUsage).toEqual([good]);
    } finally {
      raw.close();
    }
  }, 20_000);
});

describe('a share of the context window', () => {
  it('is exact, rounded down, and full only when it is full', () => {
    const shares: Array<[number, number, string]> = [
      [29, 100, '29%'], [57, 100, '57%'], [58, 100, '58%'], [2_900, 10_000, '29%'], [37_120, 128_000, '29%'], [299, 1000, '29%'],
      [0, 1000, '0%'], [1, 1000, 'less than 1%'], [999, 1000, '99%'], [1000, 1000, '100%'], [1001, 1000, 'over 100%'], [5000, 1000, 'over 100%'],
      [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER, '99%'], [0, 0, '0%'], [5, 0, 'over 100%'],
    ];
    for (const [part, whole, shown] of shares) expect(formatShare(part, whole), `${part} of ${whole}`).toBe(shown);
    for (let n = 1; n < 100; n++) expect(formatShare(n, 100)).toBe(`${n}%`);
  });
});

function page(report: RunReport, syncFailed = false): string {
  return renderRun({ mode: 'fixture', user: null, csrfToken: null }, { report, syncFailed, events: [], previousRunId: null });
}

describe('the Model block', () => {
  const usage: ModelUsage = {
    model: 'main-model', contextTokens: 1_048_576, calls: 3, callsWithoutUsage: 1, inputTokens: 445_170, outputTokens: 2100, totalTokens: 447_270,
    cachedInputTokens: null, reasoningTokens: 900, largestPromptTokens: 445_120, inFlight: { promptTokensEstimate: 3000, startedAt: '2026-12-19T12:00:02.000Z' },
  };
  const block = (run: Partial<Run>, syncFailed = false) => {
    const base = { id: 'run_x', commitSha: SHOP_SHA, commitSummary: 's', mode: 'fixture', checksRequested: [], progress: null, attempt: 1, labUnreachableSince: null, state: 'running', createdAt: '2026-12-19T12:00:00.000Z' };
    return modelBlock(page({ run: { ...base, ...run }, project: { id: 'prj_x', repoFullName: 'demo/shop' }, checks: [] } as unknown as RunReport, syncFailed));
  };

  it('shows sums next to an open call, each named for what it is', () => {
    const text = block({ modelUsage: [usage] });
    expect(text).toContain('Prompt: about 3,000 tokens, less than 1% of the configured context window (estimate).');
    expect(text).toContain('Configured context window 445,120 of 1,048,576 tokens, 42% (largest prompt so far)');
    expect(text).toContain('Output tokens 2,100, of which 900 reported as reasoning');
    expect(text).toContain('Not counted 1 of 3 answered calls: the model server sent no token counts with that reply.');
  });

  it('never shows an open call on a run that is over, and says when its counts are partial', () => {
    const text = block({ state: 'failed', attempt: 2, modelUsage: [usage] });
    expect(text).not.toContain('Waiting');
    expect(text).toContain('The review did not finish, so these are the last counts the lab reported.');
    expect(text).toContain('This is attempt 2: what earlier, interrupted attempts used is not included.');
  });

  it('does not say "right now" when the lab could not be asked', () => {
    expect(block({ modelUsage: [usage] })).toContain('Right now');
    expect(block({ modelUsage: [usage] }, true)).not.toContain('Right now');
    expect(block({ modelUsage: [usage], labUnreachableSince: '2026-12-19T12:00:03.000Z' })).toContain('When last reported');
  });

  it('a window of unknown size gets no percentage, and a model that never answered no zeros', () => {
    expect(block({ modelUsage: [{ ...usage, contextTokens: null, inFlight: null }] })).not.toContain('%');
    const silent = block({ state: 'complete', modelUsage: [{ ...usage, calls: 0, callsWithoutUsage: 0, inFlight: null }] });
    expect(silent).toContain('This model was asked but gave no answer, so there are no token counts.');
    expect(silent).not.toContain('Input tokens');
  });

  it('says where the counts and the size of the window come from', () => {
    const text = block({ modelUsage: [usage] });
    expect(text).not.toContain("the model server's own");
    expect(text).toContain('When a reply gives no total, its input plus its output is used.');
    expect(text).toContain('The context window is the size the lab is configured with, not something the model reported.');
  });

  it('adds up several models in one line, without the numbers nobody reported', () => {
    expect(block({ modelUsage: [usage] })).not.toContain('together');
    const silent = { ...usage, model: 'silent', calls: 4, callsWithoutUsage: 4, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    expect(block({ modelUsage: [usage, { ...usage, model: 'b' }, silent] })).toContain(
      'All 3 models together (sum of the lines above): 10 answered calls, 890,340 input tokens, 4,200 output tokens, 894,540 in total. The token sums cover only the 4 of 10 calls that came with token counts.',
    );
  });

  it('says why there is nothing to show, by state', () => {
    expect(block({ state: 'queued', modelUsage: null })).toBe('The checks have not started, so no model has been asked yet.');
    expect(block({ state: 'running', modelUsage: [] })).toBe('No model has been asked yet.');
    expect(block({ state: 'complete' })).toContain('The lab did not report model use');
  });

  it('escapes a model name', () => {
    expect(page({ run: { id: 'r', commitSha: SHOP_SHA, checksRequested: [], state: 'complete', attempt: 1, modelUsage: [{ ...usage, model: '<b>x</b>' }] }, project: {}, checks: [] } as unknown as RunReport)).toContain('<h3>&lt;b&gt;x&lt;/b&gt;</h3>');
  });
});
