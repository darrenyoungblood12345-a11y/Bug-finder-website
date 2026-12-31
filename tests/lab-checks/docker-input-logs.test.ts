import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { createDockerExecutor, defaultDockerRun } from '../../src/lab/executors/docker.ts';
import type { DockerExecutor, DockerRunResult } from '../../src/lab/executors/docker.ts';
import { expectValidResult, makeContext, makeJob } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';
import { makeTempDirs, mountedAt, ok, stateDocker, TEST_DOCKER, writeProbeDir, writeSnapshot } from './docker-fakes.ts';

const CAP = 256 * 1024;
const temps = makeTempDirs();
const executors: DockerExecutor[] = [];
afterEach(() => {
  for (const executor of executors.splice(0)) executor.close();
  temps.cleanup();
});

interface Plan {
  submissions: Array<{ path: string; fields: Record<string, string> }>;
}

/**
 * Runs the input-logging check on the team-notes demo with a container CLI whose probe reads the
 * plan the lab wrote and reports every post processed, and whose `docker logs` answers `logs`.
 */
async function runCheck(logs: (args: string[], plan: Plan, password: string) => DockerRunResult, probeExtra: Record<string, unknown> = {}) {
  let plan: Plan | null = null;
  let password = '';
  let probeOutput = '';
  let probeId = '';
  const docker = stateDocker((args) => {
    if (args[0] === 'start' && docker.isProbe(args.at(-1)!)) probeId = args.at(-1)!;
    if (args[0] === 'run' && args.includes('-d')) {
      password = args.find((a) => a.startsWith('LAB_SYNTHETIC_PASSWORD='))!.slice('LAB_SYNTHETIC_PASSWORD='.length);
      return undefined;
    }
    if (args[0] === 'create') {
      const dir = mountedAt(args, '/probe');
      plan = JSON.parse(readFileSync(path.join(dir, 'inputs.json'), 'utf8')) as Plan;
      const line = {
        reachable: true,
        signIn: { status: 302, cookieCount: 1 },
        session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 },
        submissions: plan.submissions.map(() => ({ status: 303, toSignIn: false, accepted: true })),
        error: null,
        ...probeExtra,
      };
      probeOutput = `${JSON.stringify(line)}\n`;
      return undefined;
    }
    if (args[0] === 'logs' && docker.isProbe(args.at(-1)!)) return ok(probeOutput);
    if (args[0] === 'logs') return logs(args, plan!, password);
    return undefined;
  });
  const snapshotDir = temps.make();
  const workDir = path.join(temps.make(), 'work');
  const snapshotId = await writeSnapshot(snapshotDir, 'team-notes/rev-2-quiet-logs');
  const executor = createDockerExecutor({
    docker: TEST_DOCKER,
    snapshotDir,
    workDir,
    probeDir: writeProbeDir(temps.make()),
    sourceReviewer: null,
    trafficWriters: fakeWriters().writers,
    run: docker.run,
    owner: 'ownerkey-tests',
  });
  executors.push(executor);
  const job = makeJob({ repository: 'example-org/shop-app', commitSha: 'a'.repeat(40), snapshotId, checks: [CHECK_INPUT_NOT_LOGGED] });
  job.mode = 'live';
  const [result] = await executor.execute(job, makeContext().ctx);
  expectValidResult(result!);
  return { result: result!, calls: docker.calls, probeId, plan: () => plan! };
}

describe('docker executor: app output larger than the lab reads', () => {
  it('regression: the runner marks an overflow of multibyte output, which Node reports by code alone', async () => {
    const run = defaultDockerRun(process.execPath);
    const result = await run(['-e', `process.stdout.write("é".repeat(${CAP * 2}))`], { timeoutMs: 20_000 });
    expect(result.code).not.toBe(0);
    expect(result.cutOff).toBe(true);
    // Fewer characters than the cap: a character count alone would miss the overflow.
    expect(result.stdout.length).toBeLessThan(CAP);
    expect(Buffer.byteLength(result.stdout)).toBeGreaterThanOrEqual(CAP);
    const quiet = await run(['-e', 'process.stdout.write("ok")'], { timeoutMs: 20_000 });
    expect(quiet).toEqual({ code: 0, stdout: 'ok', stderr: '' });
  });

  it('regression: the runner ends at its time limit also when the command pays no attention to a stop signal', async () => {
    // As `docker run` in the foreground, which passes the signal on to the container and waits.
    const stubborn = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 10_000); process.stdout.write('up');";
    const started = performance.now();
    const result = await defaultDockerRun(process.execPath)(['-e', stubborn], { timeoutMs: 1000 });
    expect(result).toMatchObject({ code: 1, cutOff: true });
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('fails on a leak found in the part that was kept when multibyte output overflowed', async () => {
    const { result } = await runCheck((_args, plan) => {
      const leak = `saved ${JSON.stringify(plan.submissions[0]!.fields)}\n`;
      // What the runner returns after an overflow: the kept part, no character count at the cap.
      return { code: 1, stdout: leak + 'é'.repeat(CAP / 2), stderr: '\n[stopped: time limit or output limit reached]', cutOff: true };
    });
    expect(result.outcome).toBe('fail');
  });

  it('takes output whose bytes reach the cap as cut off even without the flag', async () => {
    const { result } = await runCheck(() => ({ code: 1, stdout: 'é'.repeat(CAP / 2), stderr: '' }));
    expect(result.outcome).toBe('error');
    expect(result.summary).toBe('The lab could not confirm that it read everything the app printed, so the check has no verdict.');
  });

  it('does not let the app imitate the lab\'s "stopped" note to force a no-verdict', async () => {
    const { result } = await runCheck(() => ({ code: 0, stdout: 'listening\n', stderr: '[stopped: time limit or output limit reached]\n' }));
    expect(result.outcome).toBe('pass');
  });
});

describe('docker executor: a password printed at start-up', () => {
  it('reads what the app printed before the sign-in, and blames the environment, not the sign-in', async () => {
    const sentAt = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
    const { result, calls } = await runCheck(
      (args, _plan, password) => (args.includes('--until') ? ok(`env ${password}\n`) : ok(`env ${password}\nlistening\n`)),
      { signInSentAt: sentAt },
    );
    const until = calls.find((args) => args[0] === 'logs' && args.includes('--until'))!;
    expect(until.slice(0, 3)).toEqual(['logs', '--until', '2026-01-02T03:04:05.678Z']);
    expect(result.outcome).toBe('fail');
    expect(result.observations.find((o) => o.key === 'sign-in-password')?.title).toBe('Secret from the environment printed at start-up');
  });

  it('keeps the sign-in wording when the password was not printed before the sign-in, and asks only when it was printed', async () => {
    const leaked = await runCheck((args, _plan, password) => (args.includes('--until') ? ok('listening\n') : ok(`listening\nPOST /login password=${password}\n`)), { signInSentAt: 1 });
    expect(leaked.result.observations.find((o) => o.key === 'sign-in-password')?.title).toBe('Sign-in password written to the logs');
    const quiet = await runCheck(() => ok('listening\n'), { signInSentAt: 1 });
    expect(quiet.result.outcome).toBe('pass');
    expect(quiet.calls.some((args) => args.includes('--until'))).toBe(false);
  });
});

describe('docker executor: an app that writes its log in batches', () => {
  it('fails an entry the app printed after the lab first looked, and reads until the output is quiet', async () => {
    let reads = 0;
    const { result, calls, probeId } = await runCheck((_args, plan) => {
      reads++;
      // The batch with the entries lands between the first and second read.
      return reads === 1 ? ok('listening\n') : ok(`listening\nbatch ${JSON.stringify(plan.submissions[0]!.fields)}\n`);
    });
    expect(result.outcome).toBe('fail');
    // Three reads until it is quiet, and one after the app finished.
    expect(probeId).toMatch(/^[0-9a-f]{64}$/);
    expect(calls.filter((args) => args[0] === 'logs' && args.at(-1) !== probeId).length).toBe(4);
  });
});
