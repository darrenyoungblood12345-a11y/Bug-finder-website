import { spawn, spawnSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_REPOS_DIR } from '../../fixtures/manifest.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { startCheckTime } from '../../src/lab/check-time.ts';
import { CONTAINER_DRAIN_NODE_ARGS, DRAIN_NODE_ARGS, DRAIN_SIGNAL, DRAINED_EXIT_CODE } from '../../src/lab/executors/common.ts';
import { createDockerExecutor } from '../../src/lab/executors/docker.ts';
import type { DockerExecutor, DockerRunResult } from '../../src/lab/executors/docker.ts';
import { runFixtureInputs } from '../../src/lab/executors/fixture.ts';
import { expectValidResult, makeContext, makeJob } from '../lab-checks/helpers.ts';
import { makeTempDirs, mountedAt, ok, stateDocker, TEST_DOCKER, writeProbeDir, writeSnapshot } from '../lab-checks/docker-fakes.ts';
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
  const result = await runFixtureInputs(dir, fakeWriters().writers, 10_000, startCheckTime({ signal: new AbortController().signal }, 0));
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

  it.each([
    ['a child process', "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => console.log(process.argv[1]), 3000)', note.body], { stdio: ['ignore', 'inherit', 'inherit'] });", ''],
    ['the app on its other stream, after it closed stdout', 'setTimeout(() => console.error(note.body), 3000).unref();', 'process.stdout.end(); console.log = () => {};'],
    ['a time limit that would not keep the app alive', "AbortSignal.timeout(3000).addEventListener('abort', () => console.log(note.body));", ''],
    ['an exit handler', 'batch.push(note);', `${BATCH} process.on('exit', flush);`],
    ['its own handler of the signal the lab uses', 'batch.push(note);', `${BATCH} process.on('SIGUSR2', () => setTimeout(flush, 1000).unref());`],
  ])('finds entries printed late by %s', async (_name, onSave, setup) => {
    expect((await runApp(onSave, setup)).outcome).toBe('fail');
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

const WORKER_LOGGER = `const { Worker } = require('node:worker_threads');
const log = new Worker("const { parentPort } = require('node:worker_threads'); const b = []; parentPort.on('message', (m) => b.push(m)); setInterval(() => { for (const m of b.splice(0)) console.log(m); }, 2000)", { eval: true });
log.unref();`;
const PRINTED = 'console.log(note.body)';

describe('input-logging: an app that ends with something left behind gets no pass', () => {
  it.each([
    ['a worker thread that would not keep it alive', 'log.postMessage(note.body);', WORKER_LOGGER],
    ['a beforeExit handler that schedules work, then exits', 'batch.push(note);', "const batch = []; process.on('beforeExit', () => { setTimeout(() => process.exit(), 200); setTimeout(() => console.log(JSON.stringify(batch)), 1000); });"],
    ['a beforeExit handler that exits at once', 'batch.push(note);', `${BATCH} process.on('beforeExit', () => { setTimeout(flush, 500); process.exit(); });`],
    ['a wait on shared memory', `Atomics.waitAsync(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000).value.then(() => ${PRINTED});`, ''],
    ['a message port that would not keep it alive', 'batch.push(note);', `${BATCH} const { port1, port2 } = new MessageChannel(); port1.on('message', flush); port1.unref(); globalThis.ports = [port1, port2];`],
    ['a file watcher that would not keep it alive', 'batch.push(note);', `${BATCH} require('node:fs').watch(__dirname, { persistent: false }, flush);`],
    ['a socket that would not keep it alive', 'batch.push(note);', `${BATCH} require('node:dgram').createSocket('udp4', flush).bind(0, '127.0.0.1').unref();`],
    ['a flush on a stop signal', 'batch.push(note);', `${BATCH} process.on('SIGTERM', () => { flush(); process.exit(); });`],
    ['a flush some time after a stop signal', 'batch.push(note);', `${BATCH} process.on('SIGTERM', () => setTimeout(() => { flush(); process.exit(); }, 1000));`],
    ['output held back in the stream', 'process.stdout.write(note.body);', 'process.stdout.cork();'],
    ['its own exit with the code that means finished', 'batch.push(note); setTimeout(() => process.exit(93), 2000);', BATCH],
  ])('%s', async (_name, onSave, setup) => {
    expect((await runApp(onSave, setup)).outcome).toBe('error');
  }, 40_000);

  it('prints what waits on a promise timer that would not keep the app alive, so it is found', async () => {
    expect((await runApp(`require('node:timers/promises').setTimeout(4000, null, { ref: false }).then(() => ${PRINTED});`)).outcome).toBe('fail');
  }, 40_000);

  it('finds what a beforeExit handler prints from a timer that would not keep the app alive', async () => {
    const setup = "const batch = []; process.on('beforeExit', () => { require('node:timers/promises').setTimeout(500, null, { ref: false }).then(() => console.log(JSON.stringify(batch))); });";
    expect((await runApp('batch.push(note);', setup)).outcome).toBe('fail');
  }, 40_000);

  it('still passes a quiet app whose worker thread and child process have ended', async () => {
    const setup = "new (require('node:worker_threads').Worker)('1', { eval: true }); require('node:child_process').spawn(process.execPath, ['-e', '1']); setTimeout(() => {}, 60_000).unref().close(); setInterval(() => {}, 1000).unref().close();";
    expect((await runApp('', setup)).outcome).toBe('pass');
  }, 40_000);
});

/** Runs a script with the preload, asks it to finish once it prints "ready", and returns its exit code. */
async function drainScript(script: string, nodeArgs = DRAIN_NODE_ARGS): Promise<number | null> {
  const file = path.join(temps.make(), 'server.js');
  writeFileSync(file, `require('node:net').createServer().listen(0, '127.0.0.1');\n${script}`);
  const app = spawn(process.execPath, [...nodeArgs, file], { stdio: ['ignore', 'pipe', 'ignore'] });
  let printed = '';
  app.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (!printed.includes('ready') && (printed += chunk).includes('ready')) app.kill(DRAIN_SIGNAL);
  });
  return new Promise((resolve) => app.once('exit', (code) => resolve(code)));
}

// The fixture runner also waits for a child that holds the output open. A container does not:
// it ends with the app, so there the exit code alone has to tell.
describe('the exit code that means finished, and child processes', () => {
  const CHILD = "const { spawn } = require('node:child_process');";

  it('is given when no child is left', async () => {
    expect(await drainScript(`${CHILD} spawn(process.execPath, ['-e', '1']).on('exit', () => console.log('ready'));`)).toBe(DRAINED_EXIT_CODE);
  }, 20_000);

  it.each([
    ['printing for the app', "['ignore', 'inherit', 'ignore']"],
    ['reading its entries from a pipe', "['pipe', 'inherit', 'ignore']"],
    ['with no stream of the app at all', "'ignore'"],
  ])('is not given while a child is alive, %s', async (_name, stdio) => {
    const child = `const log = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: ${stdio} }); log.unref(); log.stdin?.unref(); console.log('ready');`;
    const code = await drainScript(`${CHILD} ${child}`);
    expect(code).not.toBeNull();
    expect(code).not.toBe(DRAINED_EXIT_CODE);
  }, 20_000);
});

describe('an app that has a container to itself', () => {
  // As `docker run --init` or a runtime image with an init process: it starts the app, passes the
  // signal on and ends with it. What a child of the app left behind becomes a child of the init.
  const INIT = `const app = require('node:child_process').spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit' });
process.on('SIGUSR2', () => app.kill('SIGUSR2'));
app.on('exit', (code) => process.exit(code ?? 1));`;

  // Container-wide process detection reads Linux /proc; other hosts cannot exercise it.
  it.skipIf(process.platform !== 'linux')('regression: did not finish while any process is left that did not start it', async () => {
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20_000)'], { stdio: 'ignore' });
    try {
      expect(await drainScript("console.log('ready');")).toBe(DRAINED_EXIT_CODE);
      const code = await drainScript("console.log('ready');", CONTAINER_DRAIN_NODE_ARGS);
      expect(code).not.toBeNull();
      expect(code).not.toBe(DRAINED_EXIT_CODE);
    } finally {
      other.kill();
    }
  }, 20_000);

  // Needs a process namespace of its own, which not every machine lets a test make.
  const namespace = ['--pid', '--fork', '--mount-proc', '--kill-child'];
  const possible = spawnSync('unshare', [...namespace, 'true']).status === 0 && spawnSync('pgrep', ['-V']).status === 0;
  it.skipIf(!possible).each([
    ['a process its child left behind still runs', "'(sleep 3; echo late) &'", false],
    ['only the init process is left', "'true'", true],
  ])('regression: behind an init process, when %s', async (_name, command, drained) => {
    const file = path.join(temps.make(), 'server.js');
    writeFileSync(file, `require('node:net').createServer().listen(0, '127.0.0.1');
require('node:child_process').spawn('/bin/sh', ['-c', ${command}], { stdio: 'inherit' }).on('exit', () => console.log('ready ' + process.ppid));`);
    const box = spawn('unshare', [...namespace, process.execPath, '-e', INIT, '--', ...CONTAINER_DRAIN_NODE_ARGS, file], { stdio: ['ignore', 'pipe', 'ignore'] });
    box.stdout.setEncoding('utf8').once('data', () => {
      // The init process, by its number outside of its namespace.
      process.kill(Number(spawnSync('pgrep', ['-P', String(box.pid)], { encoding: 'utf8' }).stdout.trim()), DRAIN_SIGNAL);
    });
    const code = await new Promise<number | null>((resolve) => box.once('exit', (value) => resolve(value)));
    expect(code).not.toBeNull();
    expect(code === DRAINED_EXIT_CODE).toBe(drained);
  }, 20_000);
});

/** The same check over a fake container CLI, whose `answer` sees every command first. */
async function runDocker(answer: (args: string[], body: () => string) => DockerRunResult | undefined) {
  let body = '';
  let probeOutput = '';
  let probeId = '';
  const docker = stateDocker((args) => {
    if (args[0] === 'create') {
      const dir = mountedAt(args, '/probe');
      const plan = JSON.parse(readFileSync(path.join(dir, 'inputs.json'), 'utf8')) as { submissions: Array<{ fields: Record<string, string> }> };
      body = JSON.stringify(plan.submissions[0]!.fields);
      probeOutput = `${JSON.stringify({ reachable: true, signIn: { status: 302, cookieCount: 1 }, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 }, submissions: plan.submissions.map(() => ({ status: 303, accepted: true })), error: null })}\n`;
      return undefined;
    }
    if (docker.isProbe(args.at(-1)!)) {
      if (args[0] === 'start') probeId = args.at(-1)!;
      return args[0] === 'logs' ? ok(probeOutput) : undefined;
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
  return { outcome: result!.outcome, calls: docker.calls, probeId };
}

describe('docker executor: the same boundary', () => {
  it('starts the app so it can be asked to finish, waits for its end, then reads the output', async () => {
    const { outcome, calls, probeId } = await runDocker(() => undefined);
    expect(outcome).toBe('pass');
    const app = calls.find((args) => args[0] === 'run' && args.includes('-d'))!;
    // The shell that copies the source is replaced by the app, so the signal reaches the app.
    expect(app.at(-5)).toMatch(/&& exec node "\$@"$/);
    expect(app.slice(-3)).toEqual([...CONTAINER_DRAIN_NODE_ARGS, 'server.js']);
    expect(probeId).toMatch(/^[0-9a-f]{64}$/);
    const order = calls.filter((args) => args.at(-1) !== probeId).map((args) => args[0]!).filter((cmd) => ['kill', 'wait', 'logs'].includes(cmd));
    expect(order).toEqual(['logs', 'logs', 'kill', 'wait', 'logs']);
    const kill = calls.find((args) => args[0] === 'kill')!;
    const appId = kill.at(-1)!;
    expect(appId).toMatch(/^[0-9a-f]{64}$/);
    expect(appId).not.toBe(probeId);
    const inspect = calls.findIndex((args) => args[0] === 'inspect' && args.at(-1) === appId);
    expect(inspect).toBeGreaterThanOrEqual(0);
    expect(inspect).toBeLessThan(calls.indexOf(kill));
    expect(calls.some((args) => args[0] === 'wait' && args.at(-1) === appId)).toBe(true);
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
    const unanswered = await runDocker((args) => (args[0] === 'kill' ? failed : undefined));
    expect(unanswered.outcome).toBe('error');
    expect(unanswered.calls.some((args) => args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm'))).toBe(false);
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
