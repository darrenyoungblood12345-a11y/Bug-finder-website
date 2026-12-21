import { describe, expect, it } from 'vitest';
import { OUTPUT_QUIET_MS, OUTPUT_WAIT_MAX_MS, readWhenQuiet } from '../../src/lab/executors/common.ts';

const never = new AbortController().signal;

describe('app output is read once it stops growing', () => {
  it('reads again while the output grows, and returns the first read that matches the one before', async () => {
    const sizes = [10, 25, 40, 40, 99];
    let reads = 0;
    const last = await readWhenQuiet(async () => sizes[reads++]!, (n) => n, never, { quietMs: 20, maxMs: 2000 });
    expect(last).toBe(40);
    expect(reads).toBe(4);
  });

  it('gives up growing output after the most it waits', async () => {
    let reads = 0;
    const started = performance.now();
    const last = await readWhenQuiet(async () => ++reads, (n) => n, never, { quietMs: 20, maxMs: 200 });
    const took = performance.now() - started;
    expect(took).toBeGreaterThanOrEqual(190);
    expect(took).toBeLessThan(1000);
    expect(last).toBe(reads);
  });

  it('stops at once when told to, and when the job is stopped', async () => {
    let reads = 0;
    await readWhenQuiet(async () => ++reads, (n) => n, never, { quietMs: 10, stop: () => true });
    expect(reads).toBe(1);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('job stopped')), 20);
    await expect(readWhenQuiet(async () => ++reads, (n) => n, controller.signal, { quietMs: 10_000 })).rejects.toThrow('job stopped');
  });

  it('waits for half a second of quiet, a few seconds at most', () => {
    expect(OUTPUT_QUIET_MS).toBe(500);
    expect(OUTPUT_WAIT_MAX_MS).toBeLessThanOrEqual(5000);
  });
});
