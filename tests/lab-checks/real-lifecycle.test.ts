import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDockerExecutor } from '../../src/lab/executors/docker.ts';
import { stateDocker, mountedAt, ok, TEST_DOCKER } from './docker-fakes.ts';
import { fakeWriters } from './traffic-helpers.ts';
import { runRealLifecycle } from './real-lifecycle.ts';

it('runs the live service and executor with simulated Docker only', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lifecycle-offline-'));
  const snapshotDir = path.join(root, 'snapshots'); mkdirSync(snapshotDir);
  let current = '';
  let password = '';
  let probeOutput = '';
  let submissions: Array<{ fields: Record<string, string> }> = [];
  const docker = stateDocker((args) => {
    if (args[0] === 'run' && args.includes('-d')) password = args.find((a) => a.startsWith('LAB_SYNTHETIC_PASSWORD='))!.split('=')[1]!;
    if (args[0] === 'create') {
      const plan = JSON.parse(readFileSync(path.join(mountedAt(args, '/probe'), 'inputs.json'), 'utf8')) as { submissions: typeof submissions };
      submissions = plan.submissions;
      const broken = current.includes('rev-3');
      probeOutput = JSON.stringify({ reachable: !broken, signIn: broken ? null : { status: 302, cookieCount: 1 },
        ...(broken ? {} : { session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 } }),
        submissions: broken ? [] : submissions.map(() => ({ status: 303, toSignIn: false, accepted: true })), error: broken ? 'app did not start' : null }) + '\n';
      return undefined;
    }
    if (args[0] === 'inspect' && args.includes('{{.State.Status}} {{.State.ExitCode}}')) return ok('exited 1\n');
    if (args[0] === 'logs' && docker.isProbe(args.at(-1)!)) return ok(probeOutput);
    if (args[0] === 'logs') return ok(current.includes('rev-1') && submissions.length ? `login password=${password}\nnotes ${JSON.stringify(submissions[0]!.fields)}\n` : 'listening\n');
    return undefined;
  });
  const executor = createDockerExecutor({ docker: TEST_DOCKER, snapshotDir, workDir: path.join(root, 'work'), probeDir: path.resolve('lab-probe'), sourceReviewer: null, trafficWriters: fakeWriters().writers, run: docker.run, owner: 'offline-test' });
  try {
    await executor.recoverLeftovers();
    expect(executor.readiness().ok).toBe(true);
    const summary = await runRealLifecycle({ executor, snapshotDir, onRevision: (revision) => { current = revision; submissions = []; }, secrets: () => [password] });
    expect(summary).toEqual({ outcomes: ['fail', 'error', 'pass'], findings: 3, comparisons: { fixed: ['fixed', 'fixed', 'fixed'], broken: ['not_evaluated', 'not_evaluated', 'not_evaluated'] } });
  } finally { executor.close(); rmSync(root, { recursive: true, force: true }); }
}, 30_000);
