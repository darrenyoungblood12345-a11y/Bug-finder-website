import { expect } from 'vitest';
import { FIXTURE_REPOS } from '../../fixtures/manifest.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { openStore } from '../../src/db/index.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import { createInProcessLabAdapter } from '../../src/lab/adapters.ts';
import { checkResultSchema } from '../../src/lab/contract.ts';
import type { JobExecutor } from '../../src/lab/ports.ts';
import { createReviewService } from '../../src/reviews/index.ts';
import { fakeGitHub, quietLogger } from '../reviews/helpers.ts';
import { writeSnapshot } from './docker-fakes.ts';

const repo = FIXTURE_REPOS.find((entry) => entry.fullName === 'fixture-lab/team-notes')!;
const [t1, t2, t3] = repo.commits;
const expectedKeys = ['input:/notes:body', 'input:/notes:title', 'sign-in-password'];

/** The only double is fixture GitHub: known synthetic commits, ancestry and local archives. */
export async function runRealLifecycle(options: { executor: JobExecutor; snapshotDir: string; secrets: () => string[]; onRevision?: (revision: string) => void }) {
  const store = openStore({ path: ':memory:' });
  const engine = createLabEngine({ executor: options.executor, jobs: createMemoryJobStore(), workerId: 'acceptance', maxAttempts: 1, jobTimeoutMs: 240_000, logger: quietLogger });
  try {
    const user = store.ensureFixtureUser({ login: 'fixture-alex', displayName: 'Synthetic user' });
    const project = store.createProject({ mode: 'live', userId: user.id, repoId: repo.id, repoFullName: repo.fullName, installationId: null, defaultBranch: repo.defaultBranch });
    const github = fakeGitHub();
    const provider = { ...github, mode: 'live' as const,
      async prepareSnapshot(_userId: string, ref: { id: number }, sha: string) {
        const commit = repo.commits.find((entry) => entry.sha === sha);
        if (ref.id !== repo.id || !commit) throw new Error('unknown fixture revision');
        options.onRevision?.(commit.revisionDir);
        return { snapshotId: await writeSnapshot(options.snapshotDir, commit.revisionDir) };
      },
    };
    const lab = createInProcessLabAdapter(engine);
    const reviews = createReviewService({ store, github: provider, lab, mode: 'live', logger: quietLogger });
    engine.start();
    const runs = [];
    const outcomes: string[] = [];
    for (const [commit, outcome] of [[t1!, 'fail'], [t3!, 'error'], [t2!, 'pass']] as const) {
      const startedAt = performance.now();
      const started = await reviews.startReview(user, project.id, { commitSha: commit.sha, checks: [CHECK_INPUT_NOT_LOGGED], requestToken: `fixture-request-${runs.length}-abcdef` });
      await engine.idle();
      expect(started.run.labJobId).not.toBeNull();
      const status = engine.status(started.run.labJobId!);
      expect(status?.state).toBe('complete');
      expect(status?.mode).toBe('live');
      expect(status?.lab.runner).toBe('docker');
      expect(status?.source.commit_sha).toBe(commit.sha);
      expect(status?.results).toHaveLength(1);
      const raw = status!.results![0]!;
      expect(checkResultSchema.safeParse(raw).success).toBe(true);
      expect(raw.outcome).toBe(outcome);
      const serialized = JSON.stringify(status);
      expect(options.secrets().every((secret) => !secret || !serialized.includes(secret))).toBe(true);
      expect(/bfm-[0-9a-f]+/i.test(serialized)).toBe(false);
      if (outcome === 'error') {
        expect(raw.observations).toHaveLength(0);
        expect(raw.reason?.includes('exited with code 1')).toBe(true);
      }
      else expect(raw.observations.map((o) => o.key).sort()).toEqual(expectedKeys);
      if (outcome !== 'error') expect(raw.observations.every((o) => o.status === (outcome === 'fail' ? 'violated' : 'satisfied'))).toBe(true);
      if (outcome === 'fail') { expect(serialized.includes('[marker]')).toBe(true); expect(serialized.includes('[password]')).toBe(true); }
      if (outcome === 'pass') expect(serialized.includes('not proof about all user input')).toBe(true);
      const synced = await reviews.syncRun(user.id, started.run.id);
      expect(synced?.state).toBe('complete');
      expect(synced?.mode).toBe('live');
      const report = store.getRunReport(user.id, started.run.id);
      expect(report?.checks.find((check) => check.checkId === CHECK_INPUT_NOT_LOGGED.id)?.outcome).toBe(outcome);
      const persistedText = JSON.stringify(report);
      expect(options.secrets().every((secret) => !secret || !persistedText.includes(secret))).toBe(true);
      expect(/bfm-[0-9a-f]+/i.test(persistedText)).toBe(false);
      const findings = store.listFindings(user.id, project.id).filter((finding) => finding.checkId === CHECK_INPUT_NOT_LOGGED.id);
      expect(findings.map((finding) => finding.key).sort()).toEqual(expectedKeys);
      for (const finding of findings) {
        const persisted = store.getFinding(user.id, finding.id)!;
        expect(persisted.finding.firstRunId).toBe(runs[0]?.id ?? started.run.id);
        expect(persisted.finding.lastSeenCommitSha).toBe(t1!.sha);
        expect(persisted.finding.status).toBe(outcome === 'pass' ? 'verified_fixed' : 'open');
        expect(persisted.finding.resolvedRunId).toBe(outcome === 'pass' ? started.run.id : null);
        expect(persisted.events.map((event) => event.type)).toEqual(outcome === 'fail' ? ['opened'] : outcome === 'error' ? ['opened', 'not_evaluated'] : ['opened', 'not_evaluated', 'verified_fixed']);
        expect(persisted.events.map((event) => event.runId)).toEqual([...runs.map((run) => run.id), started.run.id]);
        const findingText = JSON.stringify(persisted);
        expect(options.secrets().every((secret) => !secret || !findingText.includes(secret))).toBe(true);
        expect(/bfm-[0-9a-f]+/i.test(findingText)).toBe(false);
      }
      runs.push(started.run);
      outcomes.push(outcome);
      console.log(`Revision ${commit.revisionDir}: ${Math.round(performance.now() - startedAt)} ms`);
    }
    expect(store.getCommitRelation(project.id, t1!.sha, t2!.sha)).toBe('ahead');
    expect(store.getCommitRelation(project.id, t1!.sha, t3!.sha)).toBe('ahead');
    const fixed = reviews.compareRuns(user.id, runs[0]!.id, runs[2]!.id);
    const broken = reviews.compareRuns(user.id, runs[0]!.id, runs[1]!.id);
    expect(fixed?.relation).toBe('ahead');
    expect(broken?.relation).toBe('ahead');
    const fixedCheck = fixed?.checks.find((check) => check.check.id === CHECK_INPUT_NOT_LOGGED.id);
    const brokenCheck = broken?.checks.find((check) => check.check.id === CHECK_INPUT_NOT_LOGGED.id);
    expect(fixedCheck?.base?.outcome).toBe('fail');
    expect(fixedCheck?.head?.outcome).toBe('pass');
    expect(brokenCheck?.base?.outcome).toBe('fail');
    expect(brokenCheck?.head?.outcome).toBe('error');
    const fixedChanges = expectedKeys.map((key) => fixedCheck?.observations.find((item) => item.key === key)?.change);
    const brokenChanges = expectedKeys.map((key) => brokenCheck?.observations.find((item) => item.key === key)?.change);
    expect(fixedChanges).toEqual(['fixed', 'fixed', 'fixed']);
    expect(brokenChanges).toEqual(['not_evaluated', 'not_evaluated', 'not_evaluated']);
    expect(reviews.compareRuns(user.id, runs[2]!.id, runs[1]!.id)?.relation).toBe('ahead');
    return { outcomes, findings: 3, comparisons: { fixed: fixedChanges, broken: brokenChanges } };
  } finally {
    await engine.stop();
    store.close();
  }
}
