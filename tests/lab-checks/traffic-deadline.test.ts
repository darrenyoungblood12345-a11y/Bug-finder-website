import { describe, expect, it } from 'vitest';
import { FIXTURE_REPOS, fixtureSnapshotId } from '../../fixtures/manifest.ts';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { DeclaredInput } from '../../src/lab/checks/input-manifest.ts';
import { createFixtureExecutor } from '../../src/lab/executors/fixture.ts';
import { DEFAULT_TRAFFIC_DEADLINE_MS, trafficDeadlineMs, writeTraffic } from '../../src/lab/traffic.ts';
import { expectValidResult, makeContext, makeJob } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const INPUTS: DeclaredInput[] = [{ path: '/notes', label: 'New note', fields: ['title', 'body'] }];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('writing traffic has its own deadline', () => {
  it('stops with no verdict and a plain reason when slow models use up the deadline', async () => {
    // Every model answers, just slowly: 8 calls of 60 ms do not fit in 150 ms.
    const { writers, calls } = fakeWriters(['example-model-a', 'example-model-b'], async () => {
      await sleep(60);
      return 'a note';
    });
    const started = performance.now();
    const outcome = await writeTraffic(writers, INPUTS, new AbortController().signal, 150);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(outcome).toMatchObject({ ok: false, timedOut: true });
    if (outcome.ok) return;
    expect(outcome.reason).toMatch(/^The local models had not written all of the input after 0 seconds \(\d of 8 entries were written\)/);
    expect(calls.length).toBeLessThan(8);
  });

  it('stops at the deadline even when a model never answers and ignores its signal', async () => {
    const { writers } = fakeWriters(['example-model-a'], () => new Promise<string>(() => {}));
    const started = performance.now();
    const outcome = await writeTraffic(writers, INPUTS, new AbortController().signal, 100);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(outcome).toMatchObject({ ok: false, timedOut: true });
  });

  it('still rejects when the job itself is stopped', async () => {
    const controller = new AbortController();
    const { writers } = fakeWriters(['example-model-a'], () => new Promise<string>(() => {}));
    setTimeout(() => controller.abort(new Error('job stopped')), 20);
    await expect(writeTraffic(writers, INPUTS, controller.signal, 60_000)).rejects.toThrow('job stopped');
  });

  it('is well inside the job time limit', () => {
    expect(trafficDeadlineMs(900_000)).toBe(DEFAULT_TRAFFIC_DEADLINE_MS);
    expect(trafficDeadlineMs(3_600_000)).toBe(DEFAULT_TRAFFIC_DEADLINE_MS);
    expect(trafficDeadlineMs(120_000)).toBe(40_000);
    expect(trafficDeadlineMs(1000)).toBe(1000);
  });

  it('leaves half of what its own check has left for running the app', () => {
    expect(trafficDeadlineMs(900_000, 705_000)).toBe(DEFAULT_TRAFFIC_DEADLINE_MS);
    expect(trafficDeadlineMs(6000, 3000)).toBe(1500);
    expect(trafficDeadlineMs(1000, 0)).toBe(1);
  });

  it('ends only this check: the job finishes and the other checks keep their results', async () => {
    const { writers } = fakeWriters(['example-model-a'], () => new Promise<string>(() => {}));
    const executor = createFixtureExecutor({ startupTimeoutMs: 5000, trafficWriters: writers });
    const repo = FIXTURE_REPOS.find((r) => r.commits.some((c) => c.revisionDir === 'team-notes/rev-1-logs-input'))!;
    const commit = repo.commits.find((c) => c.revisionDir === 'team-notes/rev-1-logs-input')!;
    const job = makeJob({ repository: repo.fullName, commitSha: commit.sha, snapshotId: fixtureSnapshotId(repo.fullName, commit.sha), checks: [CHECK_INPUT_NOT_LOGGED, CHECK_COOKIE_FLAGS_SOURCE] });
    const [input, source] = await executor.execute(job, { ...makeContext().ctx, timeLeftMs: () => 3000 });
    expectValidResult(input!);
    expect(input?.outcome).toBe('error');
    expect(input?.summary).toBe('The local models took too long to write the input, so the check did not run.');
    expect(input?.reason).toContain('left the job time for its other checks');
    expectValidResult(source!);
    expect(source?.check.id).toBe(CHECK_COOKIE_FLAGS_SOURCE.id);
    expect(source?.outcome).not.toBe('error');
  });
});
