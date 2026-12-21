import { afterEach, describe, expect, it } from 'vitest';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createMemoryJobStore } from '../../src/lab/job-store.ts';
import type { JobStore } from '../../src/lab/job-store.ts';
import type { LabEngine } from '../../src/lab/ports.ts';
import { fixedClock } from '../../src/core/clock.ts';
import { fakeExecutor, makeRequest, quietLogger } from './helpers.ts';

const engines: LabEngine[] = [];
afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
});

/** A memory store whose saves fail while `failing` is above zero, counting down per failed save. */
function brieflyFailingStore(): { store: JobStore; failNext(n: number): void } {
  const inner = createMemoryJobStore();
  let failing = 0;
  return {
    store: {
      ...inner,
      save(job) {
        if (failing > 0) {
          failing -= 1;
          throw new Error('EIO: simulated');
        }
        inner.save(job);
      },
    },
    failNext(n) {
      failing = n;
    },
  };
}

describe('a job whose start could not be saved', () => {
  it('holds the queue until its outcome is saved, so a brief disk fault fails only that job', async () => {
    const { store, failNext } = brieflyFailingStore();
    const executor = fakeExecutor();
    const engine = createLabEngine({
      executor,
      jobs: store,
      workerId: 'lab-test',
      maxAttempts: 2,
      jobTimeoutMs: 5000,
      clock: fixedClock(),
      logger: quietLogger,
    });
    engines.push(engine);
    engine.start();
    // Submitted in one go: the queue is pumped only after this synchronous block.
    const ids = [makeRequest(), makeRequest(), makeRequest()].map((r) => engine.submit(r).job_id);
    // The disk fails for the first job's start and its first two save attempts, then recovers.
    failNext(3);
    await engine.idle();

    const states = ids.map((id) => engine.status(id)?.state);
    expect(states).toEqual(['failed', 'complete', 'complete']);
    expect(executor.calls).toHaveLength(2);
  });
});
