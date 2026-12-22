import { expect, it } from 'vitest';
import { FIXTURE_REPOS, fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import { trafficDeadlineMs } from '../../src/lab/traffic.ts';
import { makeJob } from '../lab-checks/helpers.ts';
import { fakeWriters } from '../lab-checks/traffic-helpers.ts';
import { quietLogger } from './helpers.ts';

it('models too slow for the job time limit cost only their own check; the job completes with the other results', async () => {
  const jobTimeoutMs = 6000;
  const { writers } = fakeWriters(['example-model-a'], () => new Promise<string>(() => {}));
  const engine = createLabEngine({
    executor: createFixtureExecutor({ trafficWriters: writers, trafficDeadlineMs: trafficDeadlineMs(jobTimeoutMs) }),
    jobs: createMemoryJobStore(),
    workerId: 'lab-test',
    maxAttempts: 1,
    jobTimeoutMs,
    logger: quietLogger,
  });
  engine.start();
  try {
    const repo = FIXTURE_REPOS.find((r) => r.commits.some((c) => c.revisionDir === 'team-notes/rev-1-logs-input'))!;
    const { sha } = repo.commits.find((c) => c.revisionDir === 'team-notes/rev-1-logs-input')!;
    const job = makeJob({ repository: repo.fullName, commitSha: sha, snapshotId: fixtureSnapshotId(repo.fullName, sha), checks: [CHECK_INPUT_NOT_LOGGED, CHECK_COOKIE_FLAGS_SOURCE] });
    const { job_id } = engine.submit(job);
    await engine.idle();
    const status = engine.status(job_id);
    expect(status?.state).toBe('complete');
    expect(status?.results?.[0]?.outcome).toBe('error');
    expect(['flagged', 'nothing_flagged']).toContain(status?.results?.[1]?.outcome);
  } finally {
    await engine.stop();
  }
}, 15_000);
