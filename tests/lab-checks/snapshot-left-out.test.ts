import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { create } from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_COOKIE_FLAGS_SOURCE, CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { cookieFlagsSourceResult } from '../../src/lab/checks/cookie-flags-source.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { createDockerExecutor } from '../../src/lab/executors/docker.ts';
import { readSourceFiles } from '../../src/lab/snapshots.ts';
import { fakeModel } from '../assistant/helpers.ts';
import { makeTempDirs, stateDocker, TEST_DOCKER, writeProbeDir } from './docker-fakes.ts';
import { expectValidResult, makeContext, makeJob } from './helpers.ts';

// Regression: symbolic links are dropped while a snapshot is unpacked, and the Docker executor
// did not say so, so its source checks reported complete coverage where the same tree read in
// place (fixture mode) did not.

const temps = makeTempDirs();
afterEach(() => temps.cleanup());

/** Writes a tree of files and links (`-> target`) and returns its directory. */
function tree(entries: Record<string, string>): string {
  const top = path.join(temps.make(), 'owner-repo-0123456');
  for (const [name, content] of Object.entries({ 'app.js': 'export const x = 1;\n', ...entries })) {
    const file = path.join(top, name);
    mkdirSync(path.dirname(file), { recursive: true });
    if (content.startsWith('-> ')) symlinkSync(content.slice(3), file);
    else writeFileSync(file, content);
  }
  return top;
}

/** Runs the cookie source check on the tree as the Docker executor does: from its archive. */
async function throughDocker(top: string) {
  const snapshotDir = temps.make();
  const archive = path.join(snapshotDir, 'tmp.tgz');
  await create({ file: archive, gzip: true, cwd: path.dirname(top) }, [path.basename(top)]);
  const bytes = readFileSync(archive);
  const snapshotId = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(path.join(snapshotDir, `${snapshotId}.tar.gz`), bytes);
  const executor = createDockerExecutor({
    docker: TEST_DOCKER, snapshotDir, workDir: path.join(temps.make(), 'work'), probeDir: writeProbeDir(temps.make()), sourceReviewer: null, run: stateDocker().run,
  });
  const job = makeJob({ repository: 'example-org/shop-app', commitSha: 'a'.repeat(40), snapshotId, checks: [CHECK_COOKIE_FLAGS_SOURCE] });
  const [result] = await executor.execute({ ...job, mode: 'live' }, makeContext().ctx);
  expectValidResult(result!);
  return result!;
}

async function inPlace(top: string) {
  const read = await readSourceFiles(top);
  return cookieFlagsSourceResult(read.files, { omitted: read.omitted });
}

describe('symbolic links left out of an unpacked snapshot', () => {
  it.each([
    ['a link named like a source file is listed', { 'lib/shared.js': '-> ../../elsewhere.js' }, { complete: false, unreviewed_paths: ['lib/shared.js'], indeterminate: false }],
    ['a link that may be a directory makes the coverage indeterminate', { packages: '-> ../elsewhere' }, { complete: false, unreviewed_paths: [], indeterminate: true }],
    // Regression: `CLAUDE.md -> AGENTS.md` kept every source finding of the repository open.
    ['a link to another file of the repository hides nothing', { 'AGENTS.md': '# Notes', 'CLAUDE.md': '-> AGENTS.md', LICENSE: 'MIT', 'packages/a/LICENSE': '-> ../../LICENSE', 'bin/shop': '-> .././app.js' }, { complete: true, unreviewed_paths: [], indeterminate: false }],
    ['a link named like a source file is listed wherever it leads', { 'index.js': '-> app.js' }, { complete: false, unreviewed_paths: ['index.js'], indeterminate: false }],
    ['a link to a directory of the repository', { 'shared/a.js': '', 'app/shared': '-> ../shared' }, { complete: false, unreviewed_paths: [], indeterminate: true }],
    ['a link through another link', { 'shared/deep/a.txt': '', 'b/a.txt': '', link: '-> shared/deep', 'x.txt': '-> link/../a.txt' }, { complete: false, unreviewed_paths: [], indeterminate: true }],
    ['links that lead nowhere, outside or in a circle', { 'no.md': '-> gone.md', 'out.md': '-> ../../AGENTS.md', 'abs.md': '-> /etc/passwd', a: '-> b', b: '-> a' }, { complete: false, unreviewed_paths: [], indeterminate: true }],
    ['links inside node_modules are out of scope', { 'node_modules/.bin/tool': '-> ../tool/cli' }, { complete: true, unreviewed_paths: [], indeterminate: false }],
  ])('%s, unpacked or read in place', async (_, entries, coverage) => {
    const top = tree(entries);
    const docker = await throughDocker(top);
    const direct = await inPlace(top);
    expect(direct.coverage).toEqual(coverage);
    expect(docker.coverage).toEqual(coverage);
    expect(docker.summary).toBe(direct.summary);
  });
});

// Regression: GitHub's archives leave out files marked export-ignore in .gitattributes, so a
// file that gained the mark was gone from the snapshot while the coverage said it was complete.
describe('files the repository keeps out of its archives', () => {
  const COMPLETE = { complete: true, unreviewed_paths: [], indeterminate: false };
  const UNKNOWN = { complete: false, unreviewed_paths: [], indeterminate: true };
  it.each([
    ['one source file by its path', '/src/login.js export-ignore', { complete: false, unreviewed_paths: ['src/login.js'], indeterminate: false }],
    ['a name that counts in every directory', 'login.js export-ignore', UNKNOWN],
    ['a directory', '/tests export-ignore', UNKNOWN],
    ['a pattern', 'src/*.js text export-ignore', UNKNOWN],
    ['a quoted pattern', '"src/my file.js" export-ignore', UNKNOWN],
    ['a macro', '[attr]private export-ignore\nsrc/login.js private', UNKNOWN],
    ["git's own files", '.gitattributes export-ignore\r\n/.gitignore export-ignore', COMPLETE],
    ['other attributes, a comment and a mark that is not set', '*.js text eol=lf\n# /src export-ignore\n/src -export-ignore', COMPLETE],
  ])('%s', async (_, attributes, coverage) => {
    const result = await throughDocker(tree({ '.gitattributes': `${attributes}\n` }));
    expect(result.coverage).toEqual(coverage);
    expect(result.summary.includes('export-ignore')).toBe(coverage !== COMPLETE);
    expect(result.summary).not.toContain('were left out when the snapshot was read');
  });

  it('a .gitattributes in a directory speaks for that directory', async () => {
    const result = await throughDocker(tree({ 'web/.gitattributes': 'src/login.ts export-ignore\n' }));
    expect(result.coverage).toEqual({ complete: false, unreviewed_paths: ['web/src/login.ts'], indeterminate: false });
  });

  it('the model review says so too, and does not count a pattern as a file', async () => {
    const read = await readSourceFiles(tree({ '.gitattributes': '/tests export-ignore\n' }));
    const model = fakeModel({ reply: () => JSON.stringify({ findings: [] }) });
    const result = await createModelSourceReviewer({ model })({ check: CHECK_MODEL_SOURCE_REVIEW, ...read, signal: new AbortController().signal });
    expectValidResult(result);
    expect(result.coverage).toEqual(UNKNOWN);
    expect(result.summary).toContain('0 files were left out of the review. The repository\'s .gitattributes keeps some files out');
  });
});
