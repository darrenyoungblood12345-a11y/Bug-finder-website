import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { create } from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_COOKIE_FLAGS_SOURCE } from '../../src/checks/catalog.ts';
import { cookieFlagsSourceResult } from '../../src/lab/checks/cookie-flags-source.ts';
import { createDockerExecutor } from '../../src/lab/executors/docker.ts';
import { readSourceFiles } from '../../src/lab/snapshots.ts';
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
