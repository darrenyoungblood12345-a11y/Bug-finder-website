import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_REPOS } from '../../fixtures/manifest.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { createInProcessLabAdapter } from '../../src/lab/adapters.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import type { Run } from '../../src/core/types.ts';
import { createTrafficWriters, USER_TYPES, WRITER_SYSTEM_PROMPT, type TrafficWriter } from '../../src/lab/traffic.ts';
import { fakeWriters } from '../lab-checks/traffic-helpers.ts';
import { quietLogger, service, token, world } from './helpers.ts';

const TEAM_NOTES = FIXTURE_REPOS.find((repo) => repo.fullName === 'fixture-lab/team-notes')!;
const [T1, T2, T3] = TEAM_NOTES.commits.map((c) => c.sha) as [string, string, string];
const INPUT = { ...CHECK_INPUT_NOT_LOGGED };

const engines: LabEngine[] = [];
const servers: http.Server[] = [];
const stores: ReturnType<typeof world>['store'][] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
  for (const store of stores.splice(0)) store.close();
});

function setup(writers: readonly TrafficWriter[] = fakeWriters().writers) {
  const w = world();
  stores.push(w.store);
  const project = w.store.createProject({ mode: 'fixture', installationId: null, defaultBranch: 'main', userId: w.alex.id, repoId: TEAM_NOTES.id, repoFullName: TEAM_NOTES.fullName });
  const engine = createLabEngine({
    executor: createFixtureExecutor({ startupTimeoutMs: 5000, trafficWriters: writers }),
    jobs: createMemoryJobStore(),
    workerId: 'test',
    maxAttempts: 2,
    jobTimeoutMs: 30000,
    logger: quietLogger,
  });
  engine.start();
  engines.push(engine);
  const reviews = service(w, createInProcessLabAdapter(engine));
  async function runOn(sha: string): Promise<Run> {
    const run = (await reviews.startReview(w.alex, project.id, { commitSha: sha, checks: [INPUT], requestToken: token() })).run;
    await engine.idle();
    const synced = await reviews.syncRun(w.alex.id, run.id);
    expect(synced?.state).toBe('complete');
    return synced as Run;
  }
  const outcome = (runId: string) => w.store.getRunReport(w.alex.id, runId)?.checks.find((c) => c.checkId === INPUT.id)?.outcome;
  return { w, project, reviews, runOn, outcome };
}

/** A simulated OpenAI-compatible server; it never forwards requests or runs inference. */
async function simulatedModelServer() {
  type RequestBody = { model: string; stream: boolean; messages: { role: string; content: string }[] };
  const calls: { method: string | undefined; url: string | undefined; body: RequestBody }[] = [];
  let fail = false;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RequestBody;
      calls.push({ method: req.method, url: req.url, body });
      res.setHeader('content-type', 'application/json');
      if (fail) {
        res.writeHead(503).end(JSON.stringify({ error: 'simulated outage' }));
      } else {
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: `Simulated note ${calls.length}` }, finish_reason: 'stop' }] }));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  const writers = createTrafficWriters({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: null, name: 'unused', contextTokens: 8192, maxOutputTokens: null, timeoutMs: 5000 }, ['simulated-a', 'simulated-b']);
  return { calls, writers, setFailure: () => { fail = true; } };
}

describe('input-logging check through the review service', () => {
  it('uses simulated HTTP model replies to detect and then verify fixes in the fixture', async () => {
    const model = await simulatedModelServer();
    const { w, project, reviews, runOn, outcome } = setup(model.writers);
    const first = await runOn(T1);
    expect(outcome(first.id)).toBe('fail');
    const open = w.store.listFindings(w.alex.id, project.id, { status: 'open' }).filter((f) => f.checkId === INPUT.id);
    expect(open.map((f) => f.key).sort()).toEqual(['input:/notes:body', 'input:/notes:title', 'sign-in-password']);
    const firstReport = w.store.getRunReport(w.alex.id, first.id)!;
    const title = firstReport.checks.find((c) => c.checkId === INPUT.id)!.observations.find((o) => o.key === 'input:/notes:title')!;
    expect(title.status).toBe('violated');
    expect(title.evidence.some((e) => e.type === 'note' && String(e.data.text).startsWith('Simulated note '))).toBe(true);
    expect(model.calls).toHaveLength(USER_TYPES.length * 2);
    expect(new Set(model.calls.map((c) => c.body.model))).toEqual(new Set(['simulated-a', 'simulated-b']));
    for (const call of model.calls) {
      expect(call.method).toBe('POST');
      expect(call.url).toBe('/v1/chat/completions');
      expect(call.body.messages[0]).toEqual({ role: 'system', content: WRITER_SYSTEM_PROMPT });
      expect(call.body.messages[1]?.content).toMatch(/Field: "(title|body)"/);
      expect(call.body.stream).toBe(false);
    }

    const second = await runOn(T2);
    expect(outcome(second.id)).toBe('pass');
    expect(model.calls).toHaveLength(USER_TYPES.length * 4);
    for (const finding of open) {
      const persisted = w.store.getFinding(w.alex.id, finding.id)!;
      expect(persisted.finding.status).toBe('verified_fixed');
      expect(persisted.finding.resolvedRunId).toBe(second.id);
      expect(persisted.events.map((e) => e.type)).toEqual(['opened', 'verified_fixed']);
    }
    const comparison = reviews.compareRuns(w.alex.id, first.id, second.id)!;
    expect(comparison.relation).toBe('ahead');
    const check = comparison.checks.find((c) => c.check.id === INPUT.id)!;
    expect(check.base?.outcome).toBe('fail');
    expect(check.head?.outcome).toBe('pass');
    for (const finding of open) expect(check.observations.find((o) => o.findingId === finding.id)?.change).toBe('fixed');
  }, 30000);

  it('leaves findings unresolved when the simulated HTTP model returns an error', async () => {
    const model = await simulatedModelServer();
    const { w, project, reviews, runOn, outcome } = setup(model.writers);
    const first = await runOn(T1);
    expect(outcome(first.id)).toBe('fail');
    const open = w.store.listFindings(w.alex.id, project.id, { status: 'open' }).filter((f) => f.checkId === INPUT.id);
    expect(open).toHaveLength(3);
    expect(model.calls).toHaveLength(USER_TYPES.length * 2);
    model.setFailure();
    const second = await runOn(T2);
    expect(model.calls).toHaveLength(USER_TYPES.length * 2 + 1);
    expect(outcome(second.id)).toBe('error');
    const result = w.store.getRunReport(w.alex.id, second.id)!.checks.find((c) => c.checkId === INPUT.id)!;
    expect(result.reason).toContain('status 503');
    expect(result.observations).toHaveLength(0);
    for (const finding of open) {
      const persisted = w.store.getFinding(w.alex.id, finding.id)!;
      expect(persisted.finding.status).toBe('open');
      expect(persisted.finding.resolvedRunId).toBeNull();
      expect(persisted.events.map((e) => e.type)).toEqual(['opened', 'not_evaluated']);
    }
    const check = reviews.compareRuns(w.alex.id, first.id, second.id)!.checks.find((c) => c.check.id === INPUT.id)!;
    expect(check.head?.outcome).toBe('error');
    for (const finding of open) expect(check.observations.find((o) => o.findingId === finding.id)?.change).toBe('not_evaluated');
  }, 30000);

  it('opens a finding per leaked field and for the password, and verifies them fixed on the next commit', async () => {
    const { w, project, runOn, outcome } = setup();
    const first = await runOn(T1);
    expect(outcome(first.id)).toBe('fail');
    const open = w.store.listFindings(w.alex.id, project.id, { status: 'open' }).filter((f) => f.checkId === INPUT.id);
    expect(open).toHaveLength(3);
    expect(open.every((f) => f.kind === 'failed_assertion')).toBe(true);

    const report = w.store.getRunReport(w.alex.id, first.id)!;
    const violated = report.checks.find((c) => c.checkId === INPUT.id)!.observations.filter((o) => o.status === 'violated');
    expect(violated.map((o) => o.key).sort()).toEqual(['input:/notes:body', 'input:/notes:title', 'sign-in-password']);

    const second = await runOn(T2);
    expect(outcome(second.id)).toBe('pass');
    for (const finding of open) {
      const after = w.store.getFinding(w.alex.id, finding.id)!;
      expect(after.finding.status).toBe('verified_fixed');
      expect(after.events.map((e) => e.type)).toEqual(['opened', 'verified_fixed']);
    }
  });

  it('does not count an app that cannot start as a fix', async () => {
    const { w, project, runOn, outcome } = setup();
    await runOn(T1);
    const third = await runOn(T3);
    expect(outcome(third.id)).toBe('error');
    const findings = w.store.listFindings(w.alex.id, project.id).filter((f) => f.checkId === INPUT.id);
    expect(findings).toHaveLength(3);
    expect(findings.every((f) => f.status === 'open')).toBe(true);
  });
});
