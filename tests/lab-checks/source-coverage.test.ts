import { describe, expect, it } from 'vitest';
import { FIXTURE_REPOS, fixtureSnapshotId, resolveFixtureSnapshot } from '../../fixtures/manifest.ts';
import { cookieFlagsSourceResult, MAX_LINE_CHARS } from '../../src/lab/checks/cookie-flags-source.ts';
import { omittedCoverage, sourceCoverage } from '../../src/lab/checks/common.ts';
import { readSourceFiles } from '../../src/lab/snapshots.ts';
import { expectValidResult } from './helpers.ts';

// Regression: the cookie source check gave a verdict that only its summary qualified when some
// files were not reviewed, so a finding in a file that later grew past the reader's size limit
// could be shown as no longer flagged. Every verdict now states its coverage.

const FLAGGED_LINE = "res.cookie('sid', id);";
const clean = (path: string) => ({ path, content: 'export const x = 1;\n' });
const flagged = (path: string, lines = 1) => ({ path, content: Array.from({ length: lines }, () => FLAGGED_LINE).join('\n') });

describe('sourceCoverage', () => {
  it('is complete only with nothing listed and nothing unknown', () => {
    expect(sourceCoverage([], false)).toEqual({ complete: true, unreviewed_paths: [], indeterminate: false });
    expect(sourceCoverage(['b.js', 'a.js', 'a.js'], false)).toEqual({ complete: false, unreviewed_paths: ['a.js', 'b.js'], indeterminate: false });
    expect(sourceCoverage([], true)).toEqual({ complete: false, unreviewed_paths: [], indeterminate: true });
  });

  it('cuts the list at 200 paths and then says the list is not the whole story', () => {
    const paths = Array.from({ length: 250 }, (_, i) => `f${String(i).padStart(3, '0')}.js`);
    const coverage = sourceCoverage(paths, false);
    expect(coverage.unreviewed_paths).toHaveLength(200);
    expect(coverage).toMatchObject({ complete: false, indeterminate: true });
  });

  it('a path too long to list makes the coverage indeterminate', () => {
    expect(sourceCoverage([`${'d/'.repeat(300)}x.js`], false)).toEqual({ complete: false, unreviewed_paths: [], indeterminate: true });
  });

  it('classifies what the reader left out', () => {
    const omitted = [
      { path: 'node_modules', reason: 'node_modules directory skipped' },
      { path: 'package-lock.json', reason: 'lock file' },
      { path: 'big.js', reason: 'larger than 256 KB' },
      { path: 'logo.png', reason: 'binary file' },
    ];
    expect(omittedCoverage(omitted, (p) => p.endsWith('.js'))).toEqual({ paths: ['big.js'], indeterminate: false });
    expect(omittedCoverage([{ path: 'lib', reason: 'symbolic link (not followed)' }], () => true).indeterminate).toBe(true);
    expect(omittedCoverage([{ path: 'z.js', reason: 'source budget reached (5000 files or 20 MB); this and later files were not read' }], () => true)).toEqual({
      paths: ['z.js'],
      indeterminate: true,
    });
  });
});

describe('cookie-flags-source coverage', () => {
  it('every file read in full -> complete, for both verdicts', async () => {
    const nothing = await cookieFlagsSourceResult([clean('a.js'), clean('b.ts')], { omitted: [{ path: 'logo.png', reason: 'binary file' }] });
    expectValidResult(nothing);
    expect(nothing.outcome).toBe('nothing_flagged');
    expect(nothing.coverage).toEqual({ complete: true, unreviewed_paths: [], indeterminate: false });

    const some = await cookieFlagsSourceResult([flagged('a.js'), clean('b.js')]);
    expect(some.outcome).toBe('flagged');
    expect(some.coverage).toEqual({ complete: true, unreviewed_paths: [], indeterminate: false });
  });

  it('a source file over the size limit is listed (the reported case)', async () => {
    const result = await cookieFlagsSourceResult([clean('other.js')], { omitted: [{ path: 'small-but-now-large.js', reason: 'larger than 256 KB' }] });
    expectValidResult(result);
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['small-but-now-large.js'], indeterminate: false });
  });

  it('a file with a skipped long line was read only in part', async () => {
    const long = { path: 'gen.js', content: `const table = "${'x'.repeat(MAX_LINE_CHARS + 10)}";\n${FLAGGED_LINE}\n` };
    const result = await cookieFlagsSourceResult([long, clean('ok.js')]);
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['gen.js'], indeterminate: false });
  });

  it.each([
    ['more lines', Array.from({ length: 30 }, (_, i) => `  // reason ${i}`).join('\n')],
    ['more characters', Array.from({ length: 5 }, (_, i) => `  note${i}: '${'x'.repeat(500)}',`).join('\n')],
  ])('a .cookie() call that grew past what the check reads (%s) was not judged', async (_, filler) => {
    const grown = { path: 'login.js', content: `res.cookie('sid', id, {\n${filler}\n});\n` };
    const result = await cookieFlagsSourceResult([grown, clean('ok.js')]);
    expectValidResult(result);
    expect(result.outcome).toBe('nothing_flagged');
    expect(result.summary).toContain('1 .cookie() call(s) in 1 file(s) were not judged');
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['login.js'], indeterminate: false });
  });

  it('a reader that stopped at its source budget -> indeterminate', async () => {
    const result = await cookieFlagsSourceResult([clean('a.js')], {
      omitted: [{ path: 'm.js', reason: 'source budget reached (5000 files or 20 MB); this and later files were not read' }],
    });
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['m.js'], indeterminate: true });
  });

  it('the report cap -> indeterminate, with the file it stopped in and the files after it listed', async () => {
    const result = await cookieFlagsSourceResult([flagged('a.js', 20), flagged('b.js', 10), flagged('c.js', 3)]);
    expectValidResult(result);
    expect(result.observations).toHaveLength(25);
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['b.js', 'c.js'], indeterminate: true });
  });

  it('running out of reading budget lists the files not fully read', async () => {
    const files = [flagged('a.js'), flagged('b.js'), flagged('c.js')];
    const result = await cookieFlagsSourceResult(files, { callScanChars: 10 });
    expectValidResult(result);
    expect(result.outcome).toBe('flagged');
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['b.js', 'c.js'], indeterminate: false });
  });

  it('the demo shop source is covered in full', async () => {
    const repo = FIXTURE_REPOS[0]!;
    const resolved = resolveFixtureSnapshot(fixtureSnapshotId(repo.fullName, repo.commits[0]!.sha))!;
    const read = await readSourceFiles(resolved.dir);
    const result = await cookieFlagsSourceResult(read.files, { omitted: read.omitted });
    expect(result.outcome).toBe('flagged');
    expect(result.coverage).toEqual({ complete: true, unreviewed_paths: [], indeterminate: false });
  });
});
