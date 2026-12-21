import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_REPOS } from '../../fixtures/manifest.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { createInProcessLabAdapter } from '../../src/lab/adapters.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import type { Run } from '../../src/core/types.ts';
import { fakeWriters } from '../lab-checks/traffic-helpers.ts';
import { quietLogger, service, token, world } from './helpers.ts';

const TEAM_NOTES = FIXTURE_REPOS.find((repo) => repo.fullName === 'fixture-lab/team-notes')!;
const [T1, T2, T3] = TEAM_NOTES.commits.map((c) => c.sha) as [string, string, string];
const INPUT = { ...CHECK_INPUT_NOT_LOGGED };

const engines: LabEngine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

function setup() {
  const w = world();
  const project = w.store.createProject({ mode: 'fixture', installationId: null, defaultBranch: 'main', userId: w.alex.id, repoId: TEAM_NOTES.id, repoFullName: TEAM_NOTES.fullName });
  const engine = createLabEngine({
    executor: createFixtureExecutor({ startupTimeoutMs: 5000, trafficWriters: fakeWriters().writers }),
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
  return { w, project, runOn, outcome };
}

describe('input-logging check through the review service', () => {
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
