import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { checkResultSchema } from '../../src/lab/contract.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { fakeModel } from './helpers.ts';

// Regression: the model source review kept the cited source line verbatim as evidence, and the
// model's own text about it (which tends to repeat a hard-coded value) as the observation.

const SECRET = 'prod-db-Pa55word-do-not-store';
const CONFIG = [
  "const { Pool } = require('pg');",
  `const DB_PASSWORD = process.env.DB_PASSWORD || '${SECRET}';`,
  'module.exports = new Pool({ password: DB_PASSWORD });',
].join('\n');

describe('model source review redaction', () => {
  it('keeps neither the hard-coded value from the line nor the model repeating it', async () => {
    const model = fakeModel({
      reply: () =>
        JSON.stringify({
          findings: [
            {
              path: 'config.js',
              line: 2,
              category: 'hard-coded-secret',
              title: `Hard-coded password ${SECRET}`,
              explanation: `The fallback "${SECRET}" is a real database password committed to the repository.`,
              quote: `const DB_PASSWORD = process.env.DB_PASSWORD || '${SECRET}';`,
              severity: 'high',
              remediation: `Remove '${SECRET}' and require DB_PASSWORD to be set.`,
            },
          ],
        }),
    });
    const result = await createModelSourceReviewer({ model })({
      check: CHECK_MODEL_SOURCE_REVIEW,
      files: [{ path: 'config.js', content: CONFIG }],
      omitted: [],
      signal: new AbortController().signal,
    });
    expect(checkResultSchema.safeParse(result).success).toBe(true);
    expect(result.outcome).toBe('flagged');
    expect(JSON.stringify(result)).not.toContain(SECRET);
    const observation = result.observations[0]!;
    expect(observation.location).toMatchObject({ path: 'config.js', line_start: 2 });
    expect(observation.observed).toContain('is a real database password');
    const evidence = observation.evidence[0]!;
    expect(evidence.data.text).toBe("const DB_PASSWORD = process.env.DB_PASSWORD || '[redacted]';");
    expect(evidence.redactions).toEqual(['1 value of a secret-like name', "secret-like values in the model's text about this line"]);
  });
});
