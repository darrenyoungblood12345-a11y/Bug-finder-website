import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { cookieFlagsSourceResult } from '../../src/lab/checks/cookie-flags-source.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import type { SourceReviewInput } from '../../src/lab/ports.ts';
import { fakeModel } from '../assistant/helpers.ts';
import { expectValidResult } from './helpers.ts';

// Regression: a symbolic link whose name looked like it had an extension (`.storybook`, `v1.2`)
// was taken for a file, so files behind a linked directory were never reviewed and coverage did
// not say so. And the model review listed every omitted image and font as unreviewed, so a
// repository with more than 200 of them got indeterminate coverage on every run.

const LINK = 'symbolic link (not followed)';
const CLEAN = { path: 'a.js', content: 'export const x = 1;\n' };

async function modelReview(omitted: SourceReviewInput['omitted']) {
  const model = fakeModel({ reply: () => JSON.stringify({ findings: [] }) });
  const result = await createModelSourceReviewer({ model })({ check: CHECK_MODEL_SOURCE_REVIEW, files: [CLEAN], omitted, signal: new AbortController().signal });
  expectValidResult(result);
  return result;
}

describe('a symbolic link counts as a file only by a source extension', () => {
  it.each(['.storybook', 'packages/v1.2', 'docs/api.v2'])('cookie source check: a link named %s -> indeterminate', async (path) => {
    const result = await cookieFlagsSourceResult([CLEAN], { omitted: [{ path, reason: LINK }] });
    expectValidResult(result);
    expect(result.coverage?.indeterminate).toBe(true);
    expect(result.coverage?.complete).toBe(false);
  });

  it.each(['.storybook', 'packages/v1.2'])('model review: a link named %s -> indeterminate', async (path) => {
    const result = await modelReview([{ path, reason: LINK }]);
    expect(result.coverage?.indeterminate).toBe(true);
  });

  it('a link named like a source file is a file: listed, and coverage stays determinate', async () => {
    const cookie = await cookieFlagsSourceResult([CLEAN], { omitted: [{ path: 'lib/shared.ts', reason: LINK }] });
    expect(cookie.coverage).toEqual({ complete: false, unreviewed_paths: ['lib/shared.ts'], indeterminate: false });
    const model = await modelReview([{ path: 'lib/shared.py', reason: LINK }]);
    expect(model.coverage).toEqual({ complete: false, unreviewed_paths: ['lib/shared.py'], indeterminate: false });
  });
});

describe('model review: binary assets are out of scope', () => {
  it('more than 200 images, fonts and archives leave the coverage complete', async () => {
    const assets = ['png', 'JPG', 'woff2', 'ttf', 'zip', 'tar.gz', 'mp4', 'pdf', 'pyc', 'wasm'];
    const omitted = Array.from({ length: 300 }, (_, i) => ({ path: `assets/f${i}.${assets[i % assets.length]}`, reason: i % 2 ? 'binary file' : 'larger than 256 KB' }));
    const result = await modelReview(omitted);
    expect(result.coverage).toEqual({ complete: true, unreviewed_paths: [], indeterminate: false });
  });

  it('a binary or oversized file with any other extension is still listed', async () => {
    const result = await modelReview([
      { path: 'data/dump.sql', reason: 'larger than 256 KB' },
      { path: 'icons/logo.svg', reason: 'larger than 256 KB' },
      { path: 'bin/tool', reason: 'binary file' },
      { path: 'weird.dat', reason: 'binary file' },
      { path: 'png', reason: 'binary file' },
      { path: 'logo.png', reason: 'binary file' },
    ]);
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['bin/tool', 'data/dump.sql', 'icons/logo.svg', 'png', 'weird.dat'], indeterminate: false });
  });
});
