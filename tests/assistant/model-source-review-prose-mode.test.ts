import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { fakeModel } from './helpers.ts';

// Regression: the model's own text was redacted as source code, where an unquoted value is an
// expression, so `token=abc123xyz` in its explanation was kept. Model prose is output.

describe('model source review prose', () => {
  it('removes an unquoted value after a secret-like name in the model text, and keeps paths and commits', async () => {
    const model = fakeModel({
      reply: () =>
        JSON.stringify({
          findings: [
            {
              path: 'src/server/AuthMiddlewareV3.ts',
              line: 1,
              category: 'insecure-cookie',
              title: 'Session cookie without HttpOnly',
              explanation:
                'The app logs token=abc123xyz on sign-in. See src/components/UserProfileSettingsPanel2.tsx line 12, added in commit 3f9a1c2b4d5e6f708192a3b4c5d6e7f8091a2b3c.',
              quote: "res.cookie('sid', id, { httpOnly: false });",
              severity: 'medium',
              remediation: 'Stop logging it: pw=hunter2x is visible in the log too.',
            },
          ],
        }),
    });
    const result = await createModelSourceReviewer({ model })({
      check: CHECK_MODEL_SOURCE_REVIEW,
      files: [{ path: 'src/server/AuthMiddlewareV3.ts', content: "res.cookie('sid', id, { httpOnly: false });\n" }],
      omitted: [],
      signal: new AbortController().signal,
    });
    expect(result.outcome).toBe('flagged');
    const observation = result.observations[0]!;
    expect(observation.observed).toBe(
      'The app logs token=[redacted] on sign-in. See src/components/UserProfileSettingsPanel2.tsx line 12, added in commit 3f9a1c2b4d5e6f708192a3b4c5d6e7f8091a2b3c.',
    );
    expect(observation.remediation).toBe('Stop logging it: pw=[redacted] is visible in the log too.');
    expect(JSON.stringify(result)).not.toContain('abc123xyz');
    expect(JSON.stringify(result)).not.toContain('hunter2x');
  });
});
