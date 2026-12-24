import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { checkResultSchema } from '../../src/lab/contract.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { fakeModel } from '../assistant/helpers.ts';
import { withinMs } from './time-limit.ts';

// Regression: every claim in the model's reply was verified and given scrubbed prose before the
// duplicate check and the report cap, and each scrub re-sorted the file's whole list of removed
// values and split the text once per value. A file with tens of thousands of hard-coded values
// and a reply repeating one claim a thousand times held the worker for many seconds.

/** About 256 KB of `pw='v0000'` lines: one removed value per line. */
function manyValues(bytes: number): { content: string; lines: string[] } {
  const lines: string[] = [];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const line = `pw='v${String(i).padStart(4, '0')}'`;
    lines.push(line);
    size += line.length + 1;
  }
  return { content: lines.join('\n'), lines };
}

function claim(quote: string, line: number, category = 'hard-coded-password') {
  return {
    path: 'a.js',
    line,
    category,
    title: `Hard-coded password ${quote}`,
    explanation: `The value in ${quote} is a password written into the code.`,
    quote,
    severity: 'high',
    remediation: `Move ${quote} to the environment.`,
  };
}

async function review(content: string, findings: unknown[]): Promise<{ result: CheckResultV1; ms: number }> {
  const model = fakeModel({ reply: () => JSON.stringify({ findings }) });
  const started = performance.now();
  const result = await createModelSourceReviewer({ model })({
    check: CHECK_MODEL_SOURCE_REVIEW,
    files: [{ path: 'a.js', content }],
    omitted: [],
    signal: new AbortController().signal,
  });
  const ms = performance.now() - started;
  expect(checkResultSchema.safeParse(result).success).toBe(true);
  return { result, ms };
}

describe('model source review: cost of claims', () => {
  it('handles one claim repeated 1,000 times against 256 KB of hard-coded values quickly', async () => {
    const { content, lines } = manyValues(256 * 1024);
    expect(lines.length).toBeGreaterThan(20_000);
    const { result, ms } = await review(content, Array.from({ length: 1000 }, () => claim(lines[7]!, 8)));
    expect(ms).toBeLessThan(withinMs(1500));
    expect(result.outcome).toBe('flagged');
    expect(result.observations).toHaveLength(1);
    const text = JSON.stringify(result.observations);
    expect(text).not.toContain('v0007');
    expect(result.observations[0]!.title).toContain('[redacted]');
  });

  it('handles 2,000 distinct claims that all match far into the file quickly', async () => {
    const { content, lines } = manyValues(256 * 1024);
    // Claims for the last lines of the file, each claimed on line 1: every lookup searches the whole file.
    const findings = Array.from({ length: 2000 }, (_, i) => claim(lines[lines.length - 1 - i]!, 1));
    const { result, ms } = await review(content, findings);
    expect(ms).toBeLessThan(withinMs(1500));
    expect(result.observations).toHaveLength(25);
    expect(result.observations[0]!.location).toMatchObject({ line_start: lines.length });
    expect(result.summary).toContain('1975 further verified suspicions were left out');
    expect(result.summary).not.toContain('not checked');
  });

  it('handles 20,000 distinct claims against the same file quickly, keeping the cap', async () => {
    const { content, lines } = manyValues(256 * 1024);
    const findings = Array.from({ length: 20_000 }, (_, i) => claim(lines[i]!, i + 1));
    const { result, ms } = await review(content, findings);
    expect(ms).toBeLessThan(withinMs(1500));
    expect(result.observations).toHaveLength(25);
    // At most 2,000 distinct claims are looked up: 25 kept, 1,975 over the cap, the rest not checked.
    expect(result.summary).toContain('1975 further verified suspicions were left out');
    expect(result.summary).toContain('18000 further model claims were not checked');
    expect(result.coverage?.indeterminate).toBe(true);
    expect(JSON.stringify(result.observations)).not.toMatch(/v\d{4}/);
  });

  it('handles 25 claims about one line of 240 KB with 24,000 literals quickly', async () => {
    const line = `f('ab1cd2', "x9y8");`.repeat(12_000);
    const findings = Array.from({ length: 25 }, (_, i) => claim(line.slice(0, 200), 1, `concern-${i}`));
    const { result, ms } = await review(line, findings);
    expect(ms).toBeLessThan(withinMs(1500));
    expect(result.observations).toHaveLength(25);
    expect(JSON.stringify(result.observations)).not.toMatch(/ab1cd2|x9y8/);
  });
});
