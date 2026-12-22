import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_REPOS_DIR } from '../../fixtures/manifest.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { DRAIN_NODE_ARGS } from '../../src/lab/executors/common.ts';
import { createDockerExecutor } from '../../src/lab/executors/docker.ts';
import type { DockerExecutor, DockerRunResult } from '../../src/lab/executors/docker.ts';
import { runFixtureInputs } from '../../src/lab/executors/fixture.ts';
import { expectValidResult, makeContext, makeJob } from '../lab-checks/helpers.ts';
import { makeTempDirs, ok, stateDocker, TEST_DOCKER, writeProbeDir, writeSnapshot } from '../lab-checks/docker-fakes.ts';
import { fakeWriters } from '../lab-checks/traffic-helpers.ts';

const temps = makeTempDirs();
const executors: DockerExecutor[] = [];
afterEach(() => {
  for (const executor of executors.splice(0)) executor.close();
  temps.cleanup();
});

const SAVED = '    notes.push(note);\n';

/** Runs the check on the quiet demo app, really started, with `onSave` run for every saved note. */
async function runApp(onSave: string, setup = '') {
  const dir = path.join(temps.make(), 'app');
  cpSync(path.join(FIXTURE_REPOS_DIR, 'team-notes/rev-2-quiet-logs'), dir, { recursive: true });
  const file = path.join(dir, 'server.js');
  const source = readFileSync(file, 'utf8');
  expect(source).toContain(SAVED);
  writeFileSync(file, source.replace(SAVED, `${SAVED}${onSave}\n`).replace("'use strict';", `'use strict';\n${setup}`));
  const result = await runFixtureInputs(dir, fakeWriters().writers, 10_000, new AbortController().signal);
  expectValidResult(result);
  return result;
}

const BATCH = 'const batch = []; const flush = () => { for (const n of batch.splice(0)) console.log(JSON.stringify(n)); };';

describe('input-logging: the app output counts as complete only once the app finished by itself', () => {
  it('passes a quiet app that ends when nothing is left to run', async () => {
    expect((await runApp('')).outcome).toBe('pass');
  }, 30_000);

  it('finds entries an app prints well after the output went quiet', async () => {
    expect((await runApp('setTimeout(() => console.log(note.body), 4000);')).outcome).toBe('fail');
  }, 30_000);

  it('finds entries waiting on a timer that would not keep the app alive', async () => {
    expect((await runApp('setTimeout(() => console.log(note.body), 4000).unref();')).outcome).toBe('fail');
  }, 30_000);

  it('gives no verdict on a batch that is flushed later than the lab waits', async () => {
    const result = await runApp('batch.push(note);', `${BATCH} setInterval(flush, 60_000);`);
    expect(result.outcome).toBe('error');
    expect(result.observations).toEqual([]);
  }, 40_000);

  it('gives no verdict when the app ends itself with a batch still in memory', async () => {
    expect((await runApp('batch.push(note); setTimeout(() => process.exit(0), 3000);', BATCH)).outcome).toBe('error');
  }, 30_000);

  it('gives no verdict when the app crashes after the requests', async () => {
    expect((await runApp("setTimeout(() => { throw new Error('boom'); }, 3000);")).outcome).toBe('error');
  }, 30_000);
});

/** The same check over a fake container CLI, whose `answer` sees every command first. */
async function runDocker(answer: (args: string[], body: () => string) => DockerRunResult | undefined) {
  let body = '';
  const docker = stateDocker((args) => {
    if (args[0] === 'run' && args.includes('--rm')) {
      const dir = args[args.indexOf('-v') + 1]!.replace(/:\/probe:ro$/, '');
      const plan = JSON.parse(readFileSync(path.join(dir, 'inputs.json'), 'utf8')) as { submissions: Array<{ fields: Record<string, string> }> };
      body = JSON.stringify(plan.submissions[0]!.fields);
      return ok(`${JSON.stringify({ reachable: true, signIn: { status: 302, cookieCount: 1 }, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, submissions: plan.submissions.map(() => ({ status: 303 })), error: null })}\n`);
    }
    return answer(args, () => body) ?? (args[0] === 'logs' ? ok('listening\n') : undefined);
  });
  const snapshotDir = temps.make();
  const executor = createDockerExecutor({
    docker: TEST_DOCKER,
    snapshotDir,
    workDir: path.join(temps.make(), 'work'),
    probeDir: writeProbeDir(temps.make()),
    sourceReviewer: null,
    trafficWriters: fakeWriters().writers,
    run: docker.run,
    owner: 'ownerkey-tests',
  });
  executors.push(executor);
  const job = makeJob({ repository: 'example-org/shop-app', commitSha: 'a'.repeat(40), snapshotId: await writeSnapshot(snapshotDir, 'team-notes/rev-2-quiet-logs'), checks: [CHECK_INPUT_NOT_LOGGED] });
  job.mode = 'live';
  const [result] = await executor.execute(job, makeContext().ctx);
  expectValidResult(result!);
  return { outcome: result!.outcome, calls: docker.calls };
}

describe('docker executor: the same boundary', () => {
  it('starts the app so it can be asked to finish, waits for its end, then reads the output', async () => {
    const { outcome, calls } = await runDocker(() => undefined);
    expect(outcome).toBe('pass');
    const app = calls.find((args) => args[0] === 'run' && args.includes('-d'))!;
    expect(app.slice(-4)).toEqual(['node', ...DRAIN_NODE_ARGS, 'server.js']);
    const order = calls.map((args) => args[0]!).filter((cmd) => ['kill', 'wait', 'logs'].includes(cmd));
    expect(order).toEqual(['logs', 'logs', 'kill', 'wait', 'logs']);
  });

  it('finds entries printed while the app finishes', async () => {
    let ended = false;
    const { outcome } = await runDocker((args, body) => {
      if (args[0] === 'wait') ended = true;
      return args[0] === 'logs' && ended ? ok(`listening\n${body()}\n`) : undefined;
    });
    expect(outcome).toBe('fail');
  });

  it('gives no verdict when the app did not finish, was stopped or crashed, or could not be asked', async () => {
    const failed = { code: 1, stdout: '', stderr: 'no' };
    for (const waited of [{ ...failed, cutOff: true }, ok('137\n'), ok('1\n'), ok('0\n'), ok('')]) {
      expect((await runDocker((args) => (args[0] === 'wait' ? waited : undefined))).outcome).toBe('error');
    }
    expect((await runDocker((args) => (args[0] === 'kill' ? failed : undefined))).outcome).toBe('error');
  }, 30_000);

  it('gives no verdict when the output cannot be read again after the end', async () => {
    let ended = false;
    const { outcome } = await runDocker((args) => {
      if (args[0] === 'wait') ended = true;
      return args[0] === 'logs' && ended ? { code: 1, stdout: '', stderr: 'no' } : undefined;
    });
    expect(outcome).toBe('error');
  });

  it('stops an app that did not finish before the last read, and still reports a leak found there', async () => {
    let stopped = false;
    const { outcome } = await runDocker((args, body) => {
      if (args[0] === 'wait') return { code: 1, stdout: '', stderr: '', cutOff: true };
      if (args[0] === 'kill' && !args.includes('--signal')) stopped = true;
      return args[0] === 'logs' && stopped ? ok(`${body()}\n`) : undefined;
    });
    expect(outcome).toBe('fail');
  });
});
