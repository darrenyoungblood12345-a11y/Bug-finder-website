import { describe, expect, it } from 'vitest';
import { checkOutcomeClaims } from '../../src/assistant/citations.ts';
import { runRecord, RECORD_RULES } from '../../src/assistant/prompt.ts';
import { buildChangeSummary, runOutcomeLine } from '../../src/assistant/summary.ts';
import { createAssistantService } from '../../src/assistant/index.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { addRun, fakeModel, fakeReviews, world } from './helpers.ts';

function result(version: string): CheckResultV1 {
  return { check: { id: 'input-not-logged', version }, kind: 'assertion', outcome: 'pass', summary: 'Input was not logged.', reason: null, duration_ms: 1, observations: [] };
}

describe.each(['1', '2', '3'])('legacy input pass v%s', (version) => {
  it('warns in raw records and record-based summaries even without a finding', () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [result(version)] });
    const record = runRecord(w.store.getRunReport(w.alice.id, run.id)!);
    expect(record.checks[0]!.outcome).toBe('pass');
    expect(JSON.stringify(record.checks[0])).toMatch(/unreliable/i);
    expect(runOutcomeLine(w.store, w.alice.id, run, 'Latest').text).toMatch(/pass.*unreliable/i);
    expect(RECORD_RULES.join(' ')).toMatch(/unreliable/i);
    addRun(w.store, w.project, { results: [result(version)] });
    expect(buildChangeSummary(w.store, fakeReviews(w.store), w.alice.id, w.project.id).lines.map((l) => l.text).join(' ')).toMatch(/unreliable/i);
  });

  it('rejects unqualified check and run passes but permits a qualified historical statement', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [result(version)] });
    const supplied = { reports: [w.store.getRunReport(w.alice.id, run.id)!], findings: [] };
    for (const text of [`Generated input not in captured output passed in [${run.id}].`, `[${run.id}] passed.`, `[${run.id}] is clean.`, `Nothing failed in [${run.id}].`]) {
      expect(checkOutcomeClaims(text, supplied).contradicted, text).toBeGreaterThan(0);
      const assistant = createAssistantService({ store: w.store, model: fakeModel({ reply: () => text }), reviews: fakeReviews(w.store), mode: 'live' });
      expect((await assistant.ask(w.alice, w.project.id, 'How did it go?'))[0]!.source).toBe('records');
    }
    const qualified = `The check historically reported a pass in [${run.id}], but this result is unreliable.`;
    expect(checkOutcomeClaims(qualified, supplied).contradicted).toBe(0);
    expect(checkOutcomeClaims(`The input check historically passed in [${run.id}], but the result is unreliable.`, supplied).contradicted).toBe(0);
  });
});

it('continues to verify a v4 input pass', () => {
  const w = world();
  const run = addRun(w.store, w.project, { results: [result('4')] });
  const report = w.store.getRunReport(w.alice.id, run.id)!;
  expect(checkOutcomeClaims(`Generated input not in captured output passed in [${run.id}].`, { reports: [report], findings: [] })).toEqual({ contradicted: 0, unverified: 0 });
  expect(JSON.stringify(runRecord(report).checks[0])).not.toMatch(/unreliable/i);
});
