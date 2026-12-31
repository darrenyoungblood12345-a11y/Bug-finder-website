import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import { createDockerExecutor, type DockerRun, type DockerRunResult } from '../../src/lab/executors/docker.ts';
import { makeContext, makeJob } from './helpers.ts';
import { TEST_DOCKER, writeSnapshot } from './docker-fakes.ts';
import { fakeWriters } from './traffic-helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const ok = (stdout = ''): DockerRunResult => ({ code: 0, stdout, stderr: '' });

async function setup(mode: 'pass' | 'nonzero' | 'abort' | 'create-fail' | 'start-fail' | 'bad-id' | 'hang-create' | 'hang-start' | 'bad-label' | 'inspect-fail' | 'timeout-wait' | 'timeout-logs' | 'delay-create' | 'delay-start' | 'foreign-id' | 'app-as-probe' | 'wrong-probe-name' | 'wrong-probe-config' | 'timeout-start' | 'delayed-kill' | 'uncertain-kill' | 'wrong-app-name' | 'runtime-never' | 'replace-app' | 'replace-app-clean' | 'session-unreachable') {
  const root = mkdtempSync(path.join(process.env.TMPDIR!, 'probe-life-')); dirs.push(root);
  const input = ['timeout-wait', 'timeout-logs', 'timeout-start', 'delayed-kill', 'uncertain-kill', 'wrong-app-name', 'replace-app', 'replace-app-clean'].includes(mode);
  const docker = { ...TEST_DOCKER, runtimeImage: mode === 'runtime-never' ? 'never' : TEST_DOCKER.runtimeImage };
  const snapshotId = await writeSnapshot(root, input ? 'team-notes/rev-2-quiet-logs' : 'demo-shop/rev-1-missing-httponly');
  const calls: string[][] = [];
  const stores = { containers: new Map<string, Record<string, string>>(), networks: new Map<string, Record<string, string>>() };
  const controller = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let password = '';
  let probeId = '';
  let appId = '';
  let lateKill = false;
  let lateStart = false;
  let appInspections = 0;
  let replaced = false;
  const run: DockerRun = async (args) => {
    calls.push([...args]);
    const [cmd, sub] = args;
    const labels = () => Object.fromEntries(args.flatMap((a, i) => a === '--label' ? [args[i + 1]!.split('=')] : []));
    const id = () => createHash('sha256').update(args[args.indexOf('--name') + 1] ?? args.at(-1)!).digest('hex');
    if (cmd === 'version') return ok('29.0.0\n');
    if (cmd === 'image') return ok('sha256:abc\n');
    if (cmd === 'network' && sub === 'create') { const value = id(); stores.networks.set(value, labels()); return ok(`${value}\n`); }
    if (cmd === 'run' && args.includes('-d')) { password = args.find((a) => a.startsWith('LAB_SYNTHETIC_PASSWORD='))!.slice('LAB_SYNTHETIC_PASSWORD='.length); const value = id(); appId = value; stores.containers.set(value, { ...labels(), __name: args[args.indexOf('--name') + 1]! }); return ok(`${value}\n`); }
    if (cmd === 'create') {
      const value = id(); probeId = value; stores.containers.set(value, { ...labels(), __name: args[args.indexOf('--name') + 1]!, __cmd: JSON.stringify(args.slice(args.lastIndexOf(docker.runtimeImage) + 1)) });
      if (mode === 'app-as-probe') return ok(`${appId}\n`);
      if (mode === 'foreign-id') { stores.containers.set('f'.repeat(64), { 'bug-finder-lab': '1', 'bug-finder-worker': 'stranger', 'bug-finder-job': 'foreign' }); return ok('f'.repeat(64) + '\n'); }
      if (mode === 'delay-create') { setTimeout(() => controller.abort(new Error('cancelled')), 1); await gate; }
      if (mode === 'hang-create') { setTimeout(() => controller.abort(new Error('cancelled')), 1); return new Promise(() => {}); }
      if (mode === 'create-fail') return { code: 1, stdout: '', stderr: 'connection lost' };
      return ok(mode === 'bad-id' ? value.slice(0, 12) + '\n' : value + '\n');
    }
    if (cmd === 'inspect') {
      const value = args.at(-1)!; const labels = stores.containers.get(value);
      if (!labels) return { code: 1, stdout: '', stderr: 'missing' };
      if (args.join(' ').includes('.State.Status')) return ok('exited 1\n');
      if (mode === 'inspect-fail') return { code: 1, stdout: '', stderr: 'connection lost' };
      if (mode === 'bad-label') return ok(`${value} 1 stranger ${labels['bug-finder-job']}\n`);
      if (value === appId && args.join(' ').includes('.Name')) appInspections++;
      const name = mode === 'wrong-probe-name' || (mode === 'wrong-app-name' && value === appId && appInspections > 1) ? 'wrong-name' : labels.__name;
      const command = mode === 'wrong-probe-config' ? '["different"]' : labels.__cmd;
      return ok(`${value} ${labels['bug-finder-lab']} ${labels['bug-finder-worker']} ${labels['bug-finder-job']}${args.join(' ').includes('.Name') ? ` /${name}` : ''}${args.join(' ').includes('.Config.Image') ? ` ${docker.runtimeImage} ${command}` : ''}\n`);
    }
    if (cmd === 'start') {
      if (mode === 'timeout-start') { await gate; lateStart = true; return ok(`${sub}\n`); }
      if (mode === 'delay-start') { setTimeout(() => controller.abort(new Error('cancelled')), 1); await gate; }
      if (mode === 'hang-start') { setTimeout(() => controller.abort(new Error('cancelled')), 1); return new Promise(() => {}); }
      if (mode === 'start-fail') return { code: 1, stdout: '', stderr: 'connection lost' };
      return ok(`${sub}\n`);
    }
    if (cmd === 'wait') {
      if (mode === 'abort') { controller.abort(new Error('cancelled')); return new Promise(() => {}); }
      if (mode === 'timeout-wait' && sub === probeId) return new Promise(() => {});
      if ((mode === 'replace-app' || mode === 'replace-app-clean') && sub === probeId) replaced = true;
      return ok(mode === 'pass' || mode === 'runtime-never' || mode === 'session-unreachable' || mode === 'timeout-logs' ? '0\n' : '7\n');
    }
    if (cmd === 'logs') {
      if (mode === 'replace-app' && sub !== probeId) return sub === appId || !replaced ? ok(`password=${password}\n`) : ok('replacement with no leak\n');
      if (mode === 'replace-app-clean' && sub !== probeId) return sub === appId || !replaced ? ok('original app clean\n') : ok(`password=${password}\n`);
      if (mode === 'session-unreachable') return sub === probeId ? ok('{"reachable":false,"signIn":null,"error":"unreachable"}\n') : ok('startup failure\n');
      if (input && sub !== probeId) return mode === 'timeout-start' || mode === 'delayed-kill' || mode === 'uncertain-kill' || mode === 'wrong-app-name' ? ok(`password=${password}\n`) : { code: 1, stdout: `password=${password}\n`, stderr: '', cutOff: true };
      if (mode === 'timeout-logs') return new Promise(() => {});
      return ok(JSON.stringify({ reachable: true, signIn: { status: 302, cookieCount: 1, withoutHttpOnly: 0, cookies: [{ name: 'sid', valueLength: 43, attributes: ['Path=/', 'HttpOnly'], unknownAttributes: 0, httpOnly: true, secure: false, sameSite: null }] }, session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 }, error: null }) + '\n');
    }
    if (cmd === 'kill') {
      if (mode === 'uncertain-kill') { void gate.then(() => { lateKill = true; }); return { code: 1, stdout: '', stderr: 'connection lost' }; }
      if (mode === 'delayed-kill') { await gate; lateKill = true; }
      return ok(`${args.at(-1)}\n`);
    }
    if (cmd === 'ps' || (cmd === 'network' && sub === 'ls')) {
      const store = cmd === 'ps' ? stores.containers : stores.networks;
      const filters = args.flatMap((a, i) => a === '--filter' ? [args[i + 1]!.replace(/^label=/, '').split('=')] : []);
      const format = args.includes('--format') ? args[args.indexOf('--format') + 1]! : '';
      return ok([...store].filter(([, l]) => filters.every(([k, v]) => l[k!] === v)).map(([key, l]) => format.replace('{{.ID}}', key).replace(/\{\{\.Label "([^"]+)"\}\}/g, (_, k: string) => l[k] ?? '') + '\n').join(''));
    }
    if (cmd === 'rm') { for (const value of args.slice(2)) stores.containers.delete(value); return ok(); }
    if (cmd === 'network' && sub === 'rm') { for (const value of args.slice(2)) stores.networks.delete(value); return ok(); }
    throw new Error(`unexpected fake command: ${args.join(' ')}`);
  };
  const executor = createDockerExecutor({ docker, snapshotDir: root, workDir: path.join(root, 'work'), sourceReviewer: null, trafficWriters: fakeWriters().writers, run, owner: 'test-owner' });
  const job = makeJob({ repository: 'example/shop', commitSha: '0123456789abcdef0123456789abcdef01234567', snapshotId, checks: [input ? CHECK_INPUT_NOT_LOGGED : CHECK_SESSION_COOKIE_HTTPONLY] }); job.mode = 'live';
  return { executor, job, calls, stores, controller, root, run, release, password: () => password, lateKill: () => lateKill, lateStart: () => lateStart, appId: () => appId, replaced: () => replaced };
}

it('accepts an image called never without confusing it with --pull never', async () => {
  const x = await setup('runtime-never');
  try {
    const [result] = await x.executor.execute(x.job, makeContext().ctx);
    expect(result!.outcome).toBe('pass');
    expect(x.calls.some(([cmd]) => cmd === 'start')).toBe(true);
  } finally { x.executor.close(); }
});

it('reads app evidence by immutable ID when the app name is replaced', async () => {
  const x = await setup('replace-app');
  try {
    const [result] = await x.executor.execute(x.job, { ...makeContext().ctx, timeLeftMs: () => 4000 });
    expect(x.replaced()).toBe(true);
    expect(result!.outcome).toBe('fail');
    expect(result!.observations.some((o) => o.key === 'sign-in-password')).toBe(true);
    const appReads = x.calls.filter(([cmd, target]) => cmd === 'logs' && target !== x.calls.find(([c]) => c === 'start')?.[1]);
    expect(appReads.length).toBeGreaterThan(0);
    expect(appReads.every(([, target]) => target === x.appId())).toBe(true);
  } finally { x.executor.close(); }
}, 10000);

it('does not turn a replacement container log into a false leak or a pass', async () => {
  const x = await setup('replace-app-clean');
  try {
    const [result] = await x.executor.execute(x.job, { ...makeContext().ctx, timeLeftMs: () => 4000 });
    expect(x.replaced()).toBe(true);
    expect(result!.outcome).toBe('error');
    expect(result!.observations.every((o) => o.key !== 'sign-in-password' || o.status !== 'violated')).toBe(true);
    expect(x.calls.filter(([cmd]) => cmd === 'logs').every((args) => args.at(-1) === x.appId())).toBe(true);
  } finally { x.executor.close(); }
}, 10000);

it('reads unreachable-session state and logs by verified app ID', async () => {
  const x = await setup('session-unreachable');
  try {
    const [result] = await x.executor.execute(x.job, makeContext().ctx);
    expect(result!.outcome).toBe('error');
    const state = x.calls.find((args) => args[0] === 'inspect' && args.join(' ').includes('.State.Status'));
    const logs = x.calls.find((args) => args[0] === 'logs' && args.includes('--tail'));
    expect(state?.at(-1)).toBe(x.appId());
    expect(logs?.at(-1)).toBe(x.appId());
  } finally { x.executor.close(); }
});

it('reads the result from probe logs after a successful exit', async () => {
  const x = await setup('pass');
  try {
    const results = await x.executor.execute(x.job, makeContext().ctx);
    expect(results[0]!.outcome).toBe('pass');
    expect(x.calls.some(([cmd]) => cmd === 'logs')).toBe(true);
    expect(x.executor.readiness().ok).toBe(true);
  } finally { x.executor.close(); }
});

it('cleans up and remains ready after a nonzero probe exit', async () => {
  const x = await setup('nonzero');
  try {
    const results = await x.executor.execute(x.job, makeContext().ctx);
    expect(results[0]!.outcome).toBe('error');
    expect(x.calls.some(([c]) => c === 'start')).toBe(true);
    expect(x.calls.some(([c]) => c === 'wait')).toBe(true);
    expect(x.executor.readiness().ok).toBe(true);
    expect(x.stores.containers.size + x.stores.networks.size).toBe(0);
  } finally { x.executor.close(); }
});

it('cleans up after cancellation once start has answered', async () => {
  const x = await setup('abort');
  try {
    await expect(x.executor.execute(x.job, makeContext(x.controller.signal).ctx)).rejects.toThrow('cancelled');
    expect(x.calls.some(([cmd]) => cmd === 'wait')).toBe(true);
    await x.executor.retryCleanup();
    expect(x.executor.readiness().ok).toBe(true);
    expect(x.stores.containers.size + x.stores.networks.size).toBe(0);
  } finally { x.executor.close(); }
});

it.each(['create-fail', 'start-fail', 'bad-id'] as const)('fences all deletion after unresolved %s', async (mode) => {
  const x = await setup(mode);
  try {
    await x.executor.execute(x.job, makeContext().ctx);
    await x.executor.retryCleanup();
    expect(x.executor.readiness().ok).toBe(false);
    expect(x.calls.some(([cmd, sub]) => cmd === 'rm' || (cmd === 'network' && sub === 'rm'))).toBe(false);
    expect(x.stores.containers.size + x.stores.networks.size).toBeGreaterThan(0);
    if (mode !== 'start-fail') expect(x.calls.some(([cmd]) => cmd === 'start')).toBe(false);
  } finally { x.executor.close(); }
});

it.each(['bad-label', 'inspect-fail'] as const)('does not start and cleans up by labels after %s', async (mode) => {
  const x = await setup(mode);
  try {
    await x.executor.execute(x.job, makeContext().ctx);
    expect(x.calls.some(([cmd]) => cmd === 'start')).toBe(false);
    expect(x.executor.readiness().ok).toBe(true);
    expect(x.stores.containers.size + x.stores.networks.size).toBe(0);
  } finally { x.executor.close(); }
});

it.each(['timeout-wait', 'timeout-logs'] as const)('preserves app leak evidence after probe %s', async (mode) => {
  const x = await setup(mode);
  try {
    const context = { ...makeContext().ctx, timeLeftMs: () => 2000 };
    const [result] = await x.executor.execute(x.job, context);
    expect(result!.outcome).toBe('fail');
    expect(x.password()).not.toBe('');
    expect(JSON.stringify(result)).not.toContain(x.password());
    expect(result!.observations.some((o) => o.key === 'sign-in-password')).toBe(true);
    expect(x.calls.some(([cmd, target]) => cmd === 'logs' && target !== x.calls.find(([c]) => c === 'start')?.[1])).toBe(true);
    expect(x.executor.readiness().ok).toBe(true);
  } finally { x.executor.close(); }
}, 10000);

it.each(['app-as-probe', 'wrong-probe-name', 'wrong-probe-config'] as const)('never starts a probe with %s identity', async (mode) => {
  const x = await setup(mode);
  try {
    await x.executor.execute(x.job, makeContext().ctx);
    expect(x.calls.some(([cmd]) => cmd === 'start')).toBe(false);
    expect(x.executor.readiness().ok).toBe(true);
  } finally { x.executor.close(); }
});

it('never signals the app while the probe start is unanswered and preserves a leak', async () => {
  const x = await setup('timeout-start');
  try {
    const started = performance.now();
    const [result] = await x.executor.execute(x.job, { ...makeContext().ctx, timeLeftMs: () => Math.max(0, 5000 - (performance.now() - started)) });
    expect(result!.outcome).toBe('fail');
    expect(result!.observations.some((o) => o.key === 'sign-in-password')).toBe(true);
    expect(x.calls.some(([cmd]) => cmd === 'kill')).toBe(false);
    expect(x.executor.readiness().ok).toBe(false);
    expect(x.calls.some(([cmd, sub]) => cmd === 'rm' || (cmd === 'network' && sub === 'rm'))).toBe(false);
    expect(x.lateStart()).toBe(false);
    x.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(x.lateStart()).toBe(true);
    await x.executor.retryCleanup();
    expect(x.executor.readiness().ok).toBe(true);
  } finally { x.release(); x.executor.close(); }
}, 10000);

it('fences a delayed app kill until its side effect and response complete', async () => {
  const x = await setup('delayed-kill');
  try {
    const [result] = await x.executor.execute(x.job, { ...makeContext().ctx, timeLeftMs: () => 2000 });
    expect(result!.outcome).toBe('fail');
    expect(result!.observations.some((o) => o.key === 'sign-in-password')).toBe(true);
    const kill = x.calls.find(([cmd]) => cmd === 'kill');
    expect(kill?.at(-1)).toMatch(/^[0-9a-f]{64}$/);
    expect(x.lateKill()).toBe(false);
    expect(x.executor.readiness().ok).toBe(false);
    expect(x.calls.some(([cmd, sub]) => cmd === 'rm' || (cmd === 'network' && sub === 'rm'))).toBe(false);
    x.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(x.lateKill()).toBe(true);
    await x.executor.retryCleanup();
    expect(x.executor.readiness().ok).toBe(true);
  } finally { x.release(); x.executor.close(); }
}, 10000);

it('does not signal an app with a mismatched name and retains leak evidence', async () => {
  const x = await setup('wrong-app-name');
  try {
    const [result] = await x.executor.execute(x.job, { ...makeContext().ctx, timeLeftMs: () => 4000 });
    expect(result!.outcome).toBe('fail');
    expect(result!.observations.some((o) => o.key === 'sign-in-password')).toBe(true);
    expect(x.calls.some(([cmd]) => cmd === 'kill')).toBe(false);
    expect(x.executor.readiness().ok).toBe(true);
  } finally { x.executor.close(); }
}, 10000);

it('keeps the fence after an unanswered kill with a late daemon side effect', async () => {
  const x = await setup('uncertain-kill');
  try {
    const [result] = await x.executor.execute(x.job, { ...makeContext().ctx, timeLeftMs: () => 4000 });
    expect(result!.outcome).toBe('fail');
    expect(x.calls.filter(([cmd]) => cmd === 'kill')).toHaveLength(1);
    expect(x.executor.readiness().ok).toBe(false);
    x.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(x.lateKill()).toBe(true);
    await x.executor.retryCleanup();
    expect(x.executor.readiness().ok).toBe(false);
    expect(x.calls.some(([cmd, sub]) => cmd === 'rm' || (cmd === 'network' && sub === 'rm'))).toBe(false);
  } finally { x.release(); x.executor.close(); }
}, 10000);

it('never starts or deletes the foreign ID returned by create', async () => {
  const x = await setup('foreign-id');
  try {
    await x.executor.execute(x.job, makeContext().ctx);
    expect(x.calls.some(([cmd]) => cmd === 'start')).toBe(false);
    expect(x.calls.some(([cmd, , ...ids]) => cmd === 'rm' && ids.includes('f'.repeat(64)))).toBe(false);
    expect(x.stores.containers.has('f'.repeat(64))).toBe(true);
    expect(x.executor.readiness().ok).toBe(true);
  } finally { x.executor.close(); }
});

it('retains the global fence after restarting with an unresolved start', async () => {
  const x = await setup('start-fail');
  await x.executor.execute(x.job, makeContext().ctx);
  x.executor.close();
  const restarted = createDockerExecutor({ docker: TEST_DOCKER, snapshotDir: x.root, workDir: path.join(x.root, 'work'), sourceReviewer: null, run: x.run, owner: 'test-owner' });
  try {
    const recovered = await restarted.recoverLeftovers();
    expect(recovered.docker.confirmed).toBe(false);
    expect(restarted.readiness().ok).toBe(false);
    expect(x.calls.some(([cmd, sub]) => cmd === 'rm' || (cmd === 'network' && sub === 'rm'))).toBe(false);
  } finally { restarted.close(); }
});

it.each(['delay-create', 'delay-start'] as const)('waits to clean up until delayed %s definitively succeeds', async (mode) => {
  const x = await setup(mode);
  try {
    await expect(x.executor.execute(x.job, makeContext(x.controller.signal).ctx)).rejects.toThrow('cancelled');
    await x.executor.retryCleanup();
    expect(x.executor.readiness().ok).toBe(false);
    expect(x.calls.some(([cmd, sub]) => cmd === 'rm' || (cmd === 'network' && sub === 'rm'))).toBe(false);
    x.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await x.executor.retryCleanup();
    expect(x.executor.readiness().ok).toBe(true);
    expect(x.stores.containers.size + x.stores.networks.size).toBe(0);
    if (mode === 'delay-create') expect(x.calls.some(([cmd]) => cmd === 'start')).toBe(false);
  } finally { x.executor.close(); }
});

it.each(['hang-create', 'hang-start'] as const)('does not delete while %s is unanswered', async (mode) => {
  const x = await setup(mode);
  try {
    await expect(x.executor.execute(x.job, makeContext(x.controller.signal).ctx)).rejects.toThrow('cancelled');
    await x.executor.retryCleanup();
    expect(x.executor.readiness().ok).toBe(false);
    expect(x.calls.some(([cmd, sub]) => cmd === 'rm' || (cmd === 'network' && sub === 'rm'))).toBe(false);
  } finally { x.executor.close(); }
});
