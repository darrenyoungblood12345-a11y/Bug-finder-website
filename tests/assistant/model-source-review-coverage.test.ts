import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { checkResultSchema } from '../../src/lab/contract.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import type { SourceFile, SourceReviewInput } from '../../src/lab/ports.ts';
import { fakeModel } from './helpers.ts';

// Regression: the model review only said in its summary that files were left out to fit the
// prompt or that its reply was cut off. Its verdict now states that in structured coverage.

const SERVER = { path: 'server.js', content: "app.post('/login', (req, res) => {\n  res.cookie('session', makeToken(), { httpOnly: false });\n});" };
const UTIL = { path: 'lib/util.js', content: 'export function add(a, b) {\n  return a + b;\n}' };
const FINDING = {
  path: 'server.js',
  line: 2,
  category: 'cookie',
  title: 'Cookie readable by scripts',
  explanation: 'httpOnly is off.',
  quote: "res.cookie('session', makeToken(), { httpOnly: false });",
  severity: 'medium',
  remediation: 'Set httpOnly: true.',
};

function input(files: SourceFile[], omitted: SourceReviewInput['omitted'] = []): SourceReviewInput {
  return { check: CHECK_MODEL_SOURCE_REVIEW, files, omitted, signal: new AbortController().signal };
}

function valid(result: CheckResultV1): CheckResultV1 {
  expect(checkResultSchema.safeParse(result).success).toBe(true);
  return result;
}

describe('model source review coverage', () => {
  it('every file in the prompt and a whole reply -> complete', async () => {
    const model = fakeModel({ reply: () => JSON.stringify({ findings: [] }) });
    const result = valid(await createModelSourceReviewer({ model })(input([SERVER, UTIL])));
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.coverage).toEqual({ complete: true, unreviewed_paths: [], indeterminate: false });
  });

  it('files left out by the reader are listed; skipped directories, lock files and binary assets are out of scope', async () => {
    const model = fakeModel({ reply: () => JSON.stringify({ findings: [FINDING] }) });
    const omitted = [
      { path: 'big.js', reason: 'larger than 256 KB' },
      { path: 'logo.png', reason: 'binary file' },
      { path: 'node_modules', reason: 'node_modules directory skipped' },
      { path: 'package-lock.json', reason: 'lock file' },
    ];
    const result = valid(await createModelSourceReviewer({ model })(input([SERVER, UTIL], omitted)));
    expect(result.outcome).toBe('flagged');
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['big.js'], indeterminate: false });
  });

  it('files dropped to fit the prompt are listed', async () => {
    const big = { path: 'big.js', content: 'const filler = 1;\n'.repeat(2000) };
    const model = fakeModel({ contextTokens: 256 + 2000 + 1500, maxOutputTokens: 256, reply: () => JSON.stringify({ findings: [FINDING] }) });
    const result = valid(await createModelSourceReviewer({ model })(input([SERVER, UTIL, big])));
    expect(model.requests[0]!.messages[0]!.content).not.toContain('big.js');
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['big.js'], indeterminate: false });
  });

  it('a reply that was cut off but still parsed -> indeterminate, and the summary says so', async () => {
    const model = fakeModel();
    model.chat = async (request) => {
      model.requests.push(request);
      return { content: JSON.stringify({ findings: [] }), model: 'fake-local-model', usage: null, truncated: true };
    };
    const result = valid(await createModelSourceReviewer({ model })(input([SERVER, UTIL])));
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: [], indeterminate: true });
    expect(result.summary).toContain('cut off');
  });

  it('verified suspicions over the report cap -> indeterminate', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `document.cookie = "tracking_${i}=value";`);
    const model = fakeModel({
      reply: () => JSON.stringify({ findings: lines.map((quote, i) => ({ ...FINDING, path: 'many.js', line: i + 1, quote })) }),
    });
    const result = valid(await createModelSourceReviewer({ model })(input([{ path: 'many.js', content: lines.join('\n') }])));
    expect(result.observations).toHaveLength(25);
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: [], indeterminate: true });
  });
});
