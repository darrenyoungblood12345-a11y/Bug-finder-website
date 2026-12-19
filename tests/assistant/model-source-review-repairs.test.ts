import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { checkResultSchema } from '../../src/lab/contract.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { createModelSourceReviewer, parseReply } from '../../src/lab/checks/model-source-review.ts';
import type { SourceFile, SourceReviewInput } from '../../src/lab/ports.ts';
import { fakeModel, outage } from './helpers.ts';

function input(files: SourceFile[], signal: AbortSignal = new AbortController().signal): SourceReviewInput {
  return { check: CHECK_MODEL_SOURCE_REVIEW, files, omitted: [], signal };
}

function valid(result: CheckResultV1): CheckResultV1 {
  const parsed = checkResultSchema.safeParse(result);
  if (!parsed.success) throw new Error(`invalid result: ${parsed.error.message}`);
  return result;
}

const QUOTE = "res.cookie('session', token, { httpOnly: false });";
const SERVER = { path: 'server.js', content: ['const app = express();', QUOTE, 'app.listen(3000);'].join('\n') };
const finding = (overrides: Record<string, unknown> = {}) => ({
  path: 'server.js',
  line: 2,
  category: 'cookie-flags',
  title: 'Session cookie without HttpOnly',
  explanation: 'Readable from scripts.',
  quote: QUOTE,
  severity: 'high',
  remediation: 'Set httpOnly: true.',
  ...overrides,
});

describe('model source review: budget', () => {
  it('trims 4,000 files against a small context window quickly', async () => {
    const files = Array.from({ length: 4000 }, (_, i) => ({
      path: `src/file-${String(i).padStart(4, '0')}.js`,
      content: Array.from({ length: 120 }, (_, j) => `export const value_${i}_${j} = ${j}; // padding padding padding`).join('\n'),
    }));
    const model = fakeModel({ contextTokens: 256 + 2000 + 20_000, maxOutputTokens: 256, reply: () => JSON.stringify({ findings: [] }) });
    const started = performance.now();
    const result = valid(await createModelSourceReviewer({ model })(input(files)));
    expect(performance.now() - started).toBeLessThan(2000);
    expect(result.outcome).toBe('nothing_flagged');
    const request = model.requests[0]!;
    const tokens = model.estimateTokens(request.system) + model.estimateTokens(request.messages[0]!.content);
    expect(tokens).toBeLessThanOrEqual(20_000);
    const kept = (request.messages[0]!.content.match(/<file path=/g) ?? []).length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(4000);
    expect(result.summary).toContain(`${4000 - kept} files were left out`);
  });

  it('leaves out the largest files first', async () => {
    const big = { path: 'a-big.js', content: 'const filler = 1;\n'.repeat(3000) };
    const model = fakeModel({ contextTokens: 256 + 2000 + 1500, maxOutputTokens: 256, reply: () => JSON.stringify({ findings: [finding()] }) });
    const result = valid(await createModelSourceReviewer({ model })(input([big, SERVER])));
    const user = model.requests[0]!.messages[0]!.content;
    expect(user).not.toContain('a-big.js');
    expect(user).toContain('<file path="server.js">');
    expect(result.outcome).toBe('flagged');
    expect(result.summary).toContain('1 file was left out');
  });
});

describe('model source review: cancellation', () => {
  it('says the review was cancelled when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const model = fakeModel({ reply: outage });
    const result = valid(await createModelSourceReviewer({ model })(input([SERVER], controller.signal)));
    expect(result.outcome).toBe('error');
    expect(result.reason).toMatch(/cancelled/);
    expect(result.reason).not.toMatch(/unavailable/);
    expect(model.requests).toHaveLength(0);
  });

  it('says the review was cancelled when the abort arrives during the model call', async () => {
    const controller = new AbortController();
    const model = fakeModel({
      reply: () => {
        controller.abort();
        return outage();
      },
    });
    const result = valid(await createModelSourceReviewer({ model })(input([SERVER], controller.signal)));
    expect(result.reason).toMatch(/cancelled/);
  });

  it('honours an abort that arrives while many files are being prepared', async () => {
    const files = Array.from({ length: 3000 }, (_, i) => ({ path: `f${i}.js`, content: 'const x = 1;\n'.repeat(50) }));
    const controller = new AbortController();
    setImmediate(() => controller.abort());
    const model = fakeModel({ reply: () => JSON.stringify({ findings: [] }) });
    const result = valid(await createModelSourceReviewer({ model })(input(files, controller.signal)));
    expect(result.reason).toMatch(/cancelled/);
    expect(model.requests).toHaveLength(0);
  });
});

describe('model source review: cap and parsing', () => {
  it('counts verified findings beyond the cap of 25 and says so', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `document.cookie = "tracking_${i}=value";`);
    const model = fakeModel({
      reply: () => JSON.stringify({ findings: lines.map((quote, i) => finding({ path: 'many.js', line: i + 1, quote, category: 'cookie' })) }),
    });
    const result = valid(await createModelSourceReviewer({ model })(input([{ path: 'many.js', content: lines.join('\n') }])));
    expect(result.observations).toHaveLength(25);
    expect(result.summary).toContain('15 further verified suspicions were left out');
    expect(result.summary).toContain('at most 25');
  });

  it('does not mention the cap when under it', async () => {
    const model = fakeModel({ reply: () => JSON.stringify({ findings: [finding()] }) });
    const result = valid(await createModelSourceReviewer({ model })(input([SERVER])));
    expect(result.summary).not.toContain('further verified');
  });

  it('reads JSON after a fenced non-JSON block', async () => {
    const body = JSON.stringify({ findings: [finding()] });
    const model = fakeModel({ reply: () => `Let me look:\n\`\`\`text\nnot json at all\n\`\`\`\nResult:\n\`\`\`json\n${body}\n\`\`\`` });
    const result = valid(await createModelSourceReviewer({ model })(input([SERVER])));
    expect(result.outcome).toBe('flagged');
    expect(model.requests).toHaveLength(1);
  });

  it('reads the first top-level object from prose', () => {
    const body = JSON.stringify({ findings: [{ quote: 'has } and { inside "quotes"' }] });
    expect(parseReply(`Sure! ${body} Hope that helps {not json}`)).toEqual([{ quote: 'has } and { inside "quotes"' }]);
    expect(parseReply('```\nnope\n```')).toBeNull();
    expect(parseReply('no json here')).toBeNull();
  });
});
