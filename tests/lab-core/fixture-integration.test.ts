import { afterEach, describe, expect, it } from 'vitest';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import { CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import { checkRefKey } from '../../src/lab/contract.ts';
import { findFixtureRepo, fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { makeRequest, quietLogger } from './helpers.ts';

const engines: LabEngine[] = [];
afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
});

const repo = findFixtureRepo('fixture-lab/demo-shop');

describe('engine + real fixture executor on fixture-lab/demo-shop', () => {
  const expected = [
    { index: 0, outcome: 'fail' },
    { index: 1, outcome: 'pass' },
    { index: 2, outcome: 'error' },
  ] as const;

  for (const { index, outcome } of expected) {
    it(`commit ${index + 1} completes with session-cookie ${outcome}`, async () => {
      expect(repo).not.toBeNull();
      const commit = repo!.commits[index]!;
      const engine = createLabEngine({
        executor: createFixtureExecutor({ startupTimeoutMs: 5000 }),
        jobs: createMemoryJobStore(),
        workerId: 'lab-test',
        maxAttempts: 1,
        jobTimeoutMs: 30_000,
        logger: quietLogger,
      });
      engines.push(engine);
      engine.start();
      const { job_id } = engine.submit(
        makeRequest({
          source: { repository: repo!.fullName, commit_sha: commit.sha, snapshot_id: fixtureSnapshotId(repo!.fullName, commit.sha) },
          checks: [CHECK_SESSION_COOKIE_HTTPONLY],
        }),
      );
      await engine.idle();
      const status = engine.status(job_id);
      expect(status?.failure ?? null).toBeNull();
      expect(status?.state).toBe('complete');
      const result = status?.results?.find((r) => checkRefKey(r.check) === checkRefKey(CHECK_SESSION_COOKIE_HTTPONLY));
      expect(result?.outcome).toBe(outcome);
    }, 40_000);
  }
});
