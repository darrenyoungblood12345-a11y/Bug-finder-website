import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fixedClock } from '../../src/core/clock.ts';
import type { ModelChatResponse, ModelClient } from '../../src/core/ports.ts';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import type { ModelUsageV1 } from '../../src/lab/contract.ts';
import { createLabEngine } from '../../src/lab/engine.ts';
import { createFileJobStore } from '../../src/lab/job-store.ts';
import { createModelMeter } from '../../src/lab/model-meter.ts';
import type { JobExecutor, LabEngine } from '../../src/lab/ports.ts';
import { deferred, fakeExecutor, makeRequest, passResult, quietLogger, tempDir, untilAborted, waitFor } from './helpers.ts';

type Usage = ModelChatResponse['usage'];
const NOW = '2026-12-19T12:00:00.000Z';

function clientOf(name: string, answer: () => Promise<Usage> | Usage): ModelClient {
  return {
    describe: () => ({ configured: true, model: name, contextTokens: 1000, maxOutputTokens: null, replyReserveTokens: 100 }),
    available: async () => true,
    estimateTokens: (text) => text.length,
    chat: async () => ({ content: '{"findings":[]}', model: 'name/the/server/uses', usage: await answer() }),
  };
}

function meter() {
  const seen: ModelUsageV1[][] = [];
  return { seen, last: () => seen.at(-1)!, meter: createModelMeter((usage) => seen.push(usage), fixedClock(NOW)) };
}

const ASK = { system: '12345', messages: [{ role: 'user' as const, content: '1234567' }] };

describe('model meter', () => {
  it('reports an empty list before any call, so "asked none" differs from "not reported"', () => {
    expect(meter().seen).toEqual([[]]);
  });

  it('marks a call as in flight with the estimated prompt size, then adds what was reported', async () => {
    const m = meter();
    const gate = deferred<Usage>();
    const client = m.meter.wrap(clientOf('model-a', () => gate.promise), 1000);
    const pending = client.chat(ASK);
    expect(m.last()).toEqual([
      expect.objectContaining({ model: 'model-a', context_tokens: 1000, calls: 0, input_tokens: 0, in_flight: { prompt_tokens_estimate: 12, started_at: NOW } }),
    ]);
    gate.resolve({ promptTokens: 300, completionTokens: 20, totalTokens: 330, cachedPromptTokens: 200 });
    expect((await pending).content).toBe('{"findings":[]}');
    expect(m.last()).toEqual([
      {
        model: 'model-a',
        context_tokens: 1000,
        calls: 1,
        calls_without_usage: 0,
        input_tokens: 300,
        output_tokens: 20,
        total_tokens: 330,
        cached_input_tokens: 200,
        reasoning_tokens: null,
        largest_prompt_tokens: 300,
        in_flight: null,
      },
    ]);
  });

  it('sums calls per model, keeps the largest prompt, and counts replies without usage apart', async () => {
    const m = meter();
    const replies: Usage[] = [{ promptTokens: 50, completionTokens: 5, reasoningTokens: 2 }, null, { promptTokens: 40, completionTokens: 6, reasoningTokens: 3 }];
    const a = m.meter.wrap(clientOf('model-a', () => replies.shift()!), 1000);
    const b = m.meter.wrap(clientOf('model-b', () => ({ promptTokens: 7, completionTokens: 1 })), null);
    await a.chat(ASK);
    await b.chat(ASK);
    await a.chat(ASK);
    await a.chat(ASK);
    expect(m.last()).toEqual([
      expect.objectContaining({ model: 'model-a', calls: 3, calls_without_usage: 1, input_tokens: 90, output_tokens: 11, total_tokens: 101, reasoning_tokens: 5, largest_prompt_tokens: 50 }),
      expect.objectContaining({ model: 'model-b', context_tokens: null, calls: 1, calls_without_usage: 0, total_tokens: 8 }),
    ]);
  });

  it('a failed call clears its mark, adds nothing and fails as before', async () => {
    const m = meter();
    const failure = new Error('cancelled');
    const client = m.meter.wrap(clientOf('model-a', () => Promise.reject(failure)), 1000);
    await expect(client.chat(ASK)).rejects.toBe(failure);
    expect(m.seen.at(-2)![0]!.in_flight).not.toBeNull();
    expect(m.last()).toEqual([expect.objectContaining({ calls: 0, calls_without_usage: 0, total_tokens: 0, in_flight: null })]);
  });

  it('counts the model source review', async () => {
    const m = meter();
    const review = createModelSourceReviewer({ model: { ...clientOf('model-a', () => ({ promptTokens: 80, completionTokens: 4 })), describe: () => ({ configured: true, model: 'model-a', contextTokens: 100_000, maxOutputTokens: null, replyReserveTokens: 100 }) } });
    const input = { check: { ...CHECK_MODEL_SOURCE_REVIEW }, files: [{ path: 'a.js', content: 'let a = 1;\n' }], omitted: [], signal: new AbortController().signal };
    const { duration_ms: _a, ...counted } = await review({ ...input, meter: m.meter });
    expect(m.last()).toEqual([expect.objectContaining({ model: 'model-a', context_tokens: 100_000, calls: m.last()[0]!.calls, input_tokens: 80 * m.last()[0]!.calls })]);
    expect(m.last()[0]!.calls).toBeGreaterThan(0);
    // Counting changes nothing about the result.
    const { duration_ms: _b, ...uncounted } = await review(input);
    expect(counted).toEqual(uncounted);
  });
});

describe('model usage of a job', () => {
  const engines: LabEngine[] = [];
  afterEach(async () => {
    for (const engine of engines.splice(0)) await engine.stop();
  });
  function engineOn(dir: string, executor: JobExecutor, options: { maxAttempts?: number; jobTimeoutMs?: number } = {}): LabEngine {
    const engine = createLabEngine({ executor, jobs: createFileJobStore(dir), workerId: 'w', maxAttempts: 2, jobTimeoutMs: 5000, logger: quietLogger, ...options });
    engine.start();
    engines.push(engine);
    return engine;
  }
  /** Makes one counted call, then optionally leaves a second one open while `then` runs. */
  const counting = (openCall: boolean, then: Parameters<typeof fakeExecutor>[0]) =>
    fakeExecutor(async (job, ctx) => {
      const m = createModelMeter((usage) => ctx.onModelUsage?.(usage));
      let first = true;
      const client = m.wrap(clientOf('model-a', () => (first ? ((first = false), { promptTokens: 10, completionTokens: 1 }) : new Promise(() => {}))), 1000);
      await client.chat(ASK);
      if (openCall) void client.chat(ASK);
      return then!(job, ctx);
    });
  const pass = async (job: ReturnType<typeof makeRequest>) => job.checks.map(passResult);

  it('is kept with a finished job across a restart', async () => {
    const dir = tempDir();
    const a = engineOn(dir, counting(false, pass));
    const { job_id } = a.submit(makeRequest());
    await a.idle();
    const usage = a.status(job_id)!.model_usage;
    expect(usage).toEqual([expect.objectContaining({ calls: 1, total_tokens: 11 })]);
    await a.stop();
    expect(engineOn(dir, fakeExecutor()).status(job_id)!.model_usage).toEqual(usage);
  });

  it('a retry after a restart starts counting anew instead of adding to the interrupted attempt', async () => {
    const dir = tempDir();
    const a = engineOn(dir, counting(true, untilAborted));
    const { job_id } = a.submit(makeRequest());
    await waitFor(() => a.status(job_id)?.model_usage?.[0]?.in_flight != null);
    expect(a.status(job_id)!.model_usage).toEqual([expect.objectContaining({ calls: 1, total_tokens: 11 })]);
    await a.stop();
    const b = engineOn(dir, counting(false, pass));
    expect(b.status(job_id)).toMatchObject({ attempt: 2 });
    expect(b.status(job_id)).not.toHaveProperty('model_usage');
    await b.idle();
    expect(b.status(job_id)).toMatchObject({ attempt: 2, state: 'complete', model_usage: [{ calls: 1, total_tokens: 11, in_flight: null }] });
  });

  it('an interrupted last attempt is reported without usage, not as if no model was asked', async () => {
    const dir = tempDir();
    const a = engineOn(dir, counting(true, untilAborted), { maxAttempts: 1 });
    const { job_id } = a.submit(makeRequest());
    await waitFor(() => a.status(job_id)?.model_usage?.[0]?.in_flight != null);
    await a.stop();
    const status = engineOn(dir, fakeExecutor(), { maxAttempts: 1 }).status(job_id)!;
    expect(status.failure?.code).toBe('worker_interrupted');
    expect(status).not.toHaveProperty('model_usage');
  });

  it('a job that timed out keeps its counts and is not left waiting for a model', async () => {
    const engine = engineOn(tempDir(), counting(true, untilAborted), { jobTimeoutMs: 60 });
    const { job_id } = engine.submit(makeRequest());
    await engine.idle();
    expect(engine.status(job_id)).toMatchObject({ state: 'failed', failure: { code: 'timeout' }, model_usage: [{ calls: 1, total_tokens: 11, in_flight: null }] });
  });

  it('reads a job file from before the field existed, and ignores an invalid report', async () => {
    const dir = tempDir();
    const a = engineOn(dir, fakeExecutor(async (job, ctx) => {
      ctx.onModelUsage?.([{ model: '' } as ModelUsageV1]);
      return pass(job);
    }));
    const { job_id } = a.submit(makeRequest());
    await a.idle();
    await a.stop();
    expect(JSON.parse(fs.readFileSync(path.join(dir, `${job_id}.json`), 'utf8'))).not.toHaveProperty('model_usage');
    expect(engineOn(dir, fakeExecutor()).status(job_id)?.state).toBe('complete');
  });
});
