import { describe, expect, it } from 'vitest';
import { confirmGuardedCleanup, createGuardedDocker } from './guarded-docker.ts';
import type { DockerRun } from '../../src/lab/executors/docker.ts';
import { NETWORK_ISOLATION_FLAGS, removeInScope, workerScope } from '../../src/lab/executors/docker.ts';
import { withRecoveryRoot } from './real-model-helper.ts';
import { LOG_FLAGS } from '../../src/lab/executors/docker.ts';
import { appFiles } from '../../src/lab/executors/app-files.ts';
import { CONTAINER_DRAIN_NODE_ARGS, DRAIN_SIGNAL } from '../../src/lab/executors/common.ts';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const owner = 'acceptance-test';
const id = 'a'.repeat(64);
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const networkCreate = ['network', 'create', ...NETWORK_ISOLATION_FLAGS, '--label', 'bug-finder-lab=1', '--label', `bug-finder-worker=${owner}`, '--label', 'bug-finder-job=aaaaaaaaaaaa', 'bf-aaaaaaaaaaaa-net'];
const config = { workDir: '/unused', runtimeImage: 'node:22-slim' };

describe('real Docker guard (fake runner only)', () => {
  it.each(['', '<no value>', '0', 'spoof'])('rejects owned resources without exact lab label %s', async (lab) => {
    const calls: string[][] = [];
    const guard = createGuardedDocker(async (args) => { calls.push(args); return ok(`${id} ${owner} ${lab}\n`); }, owner);
    expect((await guard.run(['rm', '-f', 'bf-aaaaaaaaaaaa-app'], { timeoutMs: 100 })).code).not.toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('refuses to read an app name without a recorded full ID', async () => {
    const calls: string[][] = [];
    const guard = createGuardedDocker(async (args) => { calls.push(args); return args[1] === 'inspect' ? ok(`${id} ${owner} 1\n`) : ok('logs'); }, owner);
    expect((await guard.run(['logs', 'bf-aaaaaaaaaaaa-app'], { timeoutMs: 100 })).code).not.toBe(0);
    expect(calls).toEqual([]);
  });

  it('accepts only the exact safe create grammar and a verified created network', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'guard-test-')));
    try {
      const workDir = path.join(root, 'work,"quoted"');
      const src = path.join(workDir, `job-${owner}-123`, 'src');
      const probe = path.join(workDir, `job-${owner}-123`, 'probe');
      mkdirSync(src, { recursive: true });
      mkdirSync(probe, { recursive: true });
      const mount = `type=bind,"source=${src.replaceAll('"', '""')}",target=/src,readonly`;
      const copy = "require('node:fs').cpSync('/src', '/app', { recursive: true, filter: (from) => from !== '/src/node_modules' })";
      const tmpfs = '/app:rw,noexec,nosuid,nodev,size=96m,mode=0755,uid=10001,gid=10001';
      const run = ['run', '-d', '--pull', 'never', '--name', 'bf-aaaaaaaaaaaa-app', '--network', 'bf-aaaaaaaaaaaa-net', '--network-alias', 'app', '--label', 'bug-finder-lab=1', '--label', `bug-finder-worker=${owner}`, '--label', 'bug-finder-job=aaaaaaaaaaaa', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--memory', '256m', '--memory-swap', '256m', '--cpus', '0.5', '--pids-limit', '64', '--user', '10001:10001', ...LOG_FLAGS, '--tmpfs', tmpfs, '--mount', mount, '-w', '/app', '-e', 'PORT=8080', '-e', 'LAB_SYNTHETIC_USER=synthetic-aaaaaaaa', '-e', 'LAB_SYNTHETIC_PASSWORD=abc', '-e', 'NODE_ENV=production', 'node:22-slim', 'sh', '-c', 'node -e "$0" && exec node "$@"', copy, 'server.js'];
      const generated = await appFiles(src, '10001:10001', new AbortController().signal);
      expect(generated.flags).toEqual(['--tmpfs', tmpfs, '--mount', mount, '-w', '/app']);
      expect(generated.command(['server.js'])).toEqual(run.slice(run.indexOf('node:22-slim') + 1));
      const calls: string[][] = [];
      const appIds = ['b'.repeat(64), 'c'.repeat(64)];
      const raw: DockerRun = async (args) => {
        calls.push(args);
        if (args[1] === 'inspect') return ok(`${args[0] === 'container' ? args.at(-1) : id} ${owner} 1${args[3]?.includes('bug-finder-job') ? ' aaaaaaaaaaaa' : ''}\n`);
        if (args[0] === 'run') return ok(`${appIds.shift()}\n`);
        if (args[0] === 'inspect') return ok(args[2]?.includes('.Config.Image') ? `${id} 1 ${owner} aaaaaaaaaaaa /bf-aaaaaaaaaaaa-probe node:22-slim ${JSON.stringify(['node', '/probe/probe.mjs', 'http://app:8080', '--inputs', '/probe/inputs.json'])}\n` : `${args[3]} 1 ${owner} aaaaaaaaaaaa /bf-aaaaaaaaaaaa-app\n`);
        if (args[0] === 'kill') return ok(`${args.at(-1)}\n`);
        if (args[0] === 'wait') return ok('0\n');
        if (args[0] === 'logs') return ok('probe output\n');
        return ok(`${id}\n`);
      };
      const make = () => createGuardedDocker(raw, owner, false, { workDir, runtimeImage: 'node:22-slim' });
      const guard = make();
      await guard.run(networkCreate, { timeoutMs: 100 });
      expect((await guard.run(run, { timeoutMs: 100 })).code).toBe(0);
      expect(calls.at(-1)?.[7]).toBe(id);
      const drainRun = [...run.slice(0, run.indexOf('node:22-slim') + 1), ...generated.command([...CONTAINER_DRAIN_NODE_ARGS, 'server.js'])];
      const appId = (await guard.run(drainRun, { timeoutMs: 100 })).stdout.trim();
      const appFormat = `{{.Id}} {{index .Config.Labels "bug-finder-lab"}} {{index .Config.Labels "bug-finder-worker"}} {{index .Config.Labels "bug-finder-job"}} {{.Name}}`;
      expect((await guard.run(['inspect', '--format', appFormat, appId], { timeoutMs: 100 })).code).toBe(0);
      expect((await guard.run(['logs', appId], { timeoutMs: 100 })).code).toBe(0);
      expect((await guard.run(['logs', '--until', '2026-01-02T03:04:05.678Z', appId], { timeoutMs: 100 })).code).toBe(0);
      expect((await guard.run(['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', appId], { timeoutMs: 100 })).code).toBe(0);
      expect((await guard.run(['inspect', '--format', appFormat, appId], { timeoutMs: 100 })).code).toBe(0);
      expect((await guard.run(['kill', '--signal', DRAIN_SIGNAL, appId], { timeoutMs: 100 })).code).toBe(0);
      expect((await guard.run(['wait', appId], { timeoutMs: 100 })).code).toBe(0);
      expect((await guard.run(['logs', '--tail', '500', appId], { timeoutMs: 100 })).code).toBe(0);
      const probeMount = `type=bind,"source=${probe.replaceAll('"', '""')}",target=/probe,readonly`;
      const probeRun = ['run', '--rm', '--pull', 'never', '--name', 'bf-aaaaaaaaaaaa-probe', '--network', 'bf-aaaaaaaaaaaa-net', '--label', 'bug-finder-lab=1', '--label', `bug-finder-worker=${owner}`, '--label', 'bug-finder-job=aaaaaaaaaaaa', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--memory', '256m', '--memory-swap', '256m', '--cpus', '0.5', '--pids-limit', '64', '--user', '10001:10001', ...LOG_FLAGS, '--mount', probeMount, '-e', 'LAB_SYNTHETIC_USER=synthetic-aaaaaaaa', '-e', 'LAB_SYNTHETIC_PASSWORD=abc', '-e', 'LAB_PROBE_STARTUP_TIMEOUT_MS=5000', '-e', 'LAB_PROBE_REQUEST_TIMEOUT_MS=1000', '-e', 'LAB_PROBE_ENDS_AT=123456', 'node:22-slim', 'node', '/probe/probe.mjs', 'http://app:8080', '--inputs', '/probe/inputs.json'];
      const probeCreate = ['create', ...probeRun.slice(2)];
      expect((await guard.run(probeCreate, { timeoutMs: 100 })).code).toBe(0);
      expect(calls.at(-1)?.[6]).toBe(id);
      const format = `{{.Id}} {{index .Config.Labels "bug-finder-lab"}} {{index .Config.Labels "bug-finder-worker"}} {{index .Config.Labels "bug-finder-job"}} {{.Name}} {{.Config.Image}} {{json .Config.Cmd}}`;
      expect((await guard.run(['inspect', '--format', format, id], { timeoutMs: 100 })).code).toBe(0);
      expect((await guard.run(['start', id], { timeoutMs: 100 })).code).toBe(0);
      expect((await guard.run(['wait', id], { timeoutMs: 100 })).stdout).toBe('0\n');
      expect((await guard.run(['logs', id], { timeoutMs: 100 })).stdout).toBe('probe output\n');
      const noInputs = probeCreate.slice(0, -2);
      const noInputsGuard = createGuardedDocker(async (args) => {
        if (args[1] === 'inspect') return ok(`${id} ${owner} 1 aaaaaaaaaaaa\n`);
        if (args[0] === 'inspect') return ok(`${id} 1 ${owner} aaaaaaaaaaaa /bf-aaaaaaaaaaaa-probe node:22-slim ${JSON.stringify(['node', '/probe/probe.mjs', 'http://app:8080'])}\n`);
        return ok(`${id}\n`);
      }, owner, false, { workDir, runtimeImage: 'node:22-slim' });
      await noInputsGuard.run(networkCreate, { timeoutMs: 100 });
      expect((await noInputsGuard.run(noInputs, { timeoutMs: 100 })).code).toBe(0);
      expect((await noInputsGuard.run(['inspect', '--format', format, id], { timeoutMs: 100 })).code).toBe(0);
      expect((await noInputsGuard.run(['start', id], { timeoutMs: 100 })).code).toBe(0);
      for (const bad of [
        probeRun,
        [...probeCreate.slice(0, 1), '--privileged', ...probeCreate.slice(1)],
        probeCreate.map((v) => v === 'bug-finder-job=aaaaaaaaaaaa' ? 'bug-finder-job=bbbbbbbbbbbb' : v),
        probeCreate.map((v) => v === probeMount ? probeMount.replace(',readonly', '') : v),
        probeCreate.map((v) => v === 'node:22-slim' ? 'other:latest' : v),
        [...probeCreate, '--extra'],
      ]) {
        const target = make();
        await target.run(networkCreate, { timeoutMs: 100 });
        const before = calls.length;
        expect((await target.run(bad, { timeoutMs: 100 })).code).not.toBe(0);
        expect(calls).toHaveLength(before);
        expect(target.isSafe()).toBe(false);
      }
      for (const command of [
        ['start', id], ['wait', id], ['logs', id],
        ['inspect', '--format', format, id],
        ['start', 'bf-aaaaaaaaaaaa-probe'], ['start', id, id],
      ]) {
        const before = calls.length;
        const target = make();
        expect((await target.run(command, { timeoutMs: 100 })).code).not.toBe(0);
        expect(calls).toHaveLength(before);
      }
      for (const failure of ['network-job', 'network-id', 'create-short', 'create-cutoff', 'probe-job', 'probe-owner', 'probe-lab', 'probe-id', 'probe-name', 'probe-image', 'probe-command', 'inspect-output', 'start-output', 'wait-output', 'start-abort'] as const) {
        const seen: string[][] = [];
        const controller = new AbortController();
        const unsafe: DockerRun = async (args) => {
          seen.push(args);
          if (args[0] === 'network' && args[1] === 'create') return ok(`${id}\n`);
          if (args[0] === 'network' && args[1] === 'inspect') return ok(`${failure === 'network-id' ? 'b'.repeat(64) : id} ${owner} 1 ${failure === 'network-job' ? 'bbbbbbbbbbbb' : 'aaaaaaaaaaaa'}\n`);
          if (args[0] === 'create') return failure === 'create-cutoff' ? { ...ok(`${id}\n`), cutOff: true } : ok(`${failure === 'create-short' ? id.slice(0, 12) : id}\n`);
          if (args[0] === 'container' && args[1] === 'inspect') return ok(`${failure === 'probe-id' ? 'b'.repeat(64) : id} ${failure === 'probe-owner' ? 'other' : owner} ${failure === 'probe-lab' ? '0' : '1'} ${failure === 'probe-job' ? 'bbbbbbbbbbbb' : 'aaaaaaaaaaaa'}\n`);
          if (args[0] === 'inspect') return ok(failure === 'inspect-output' ? 'bad\n' : `${id} 1 ${owner} aaaaaaaaaaaa /bf-aaaaaaaaaaaa-${failure === 'probe-name' ? 'app' : 'probe'} ${failure === 'probe-image' ? 'other:latest' : 'node:22-slim'} ${JSON.stringify(failure === 'probe-command' ? ['node', 'other.js'] : ['node', '/probe/probe.mjs', 'http://app:8080', '--inputs', '/probe/inputs.json'])}\n`);
          if (args[0] === 'start') { if (failure === 'start-abort') controller.abort(); return ok(failure === 'start-output' ? 'bad\n' : `${id}\n`); }
          if (args[0] === 'wait') return ok(failure === 'wait-output' ? 'bad\n' : '0\n');
          return ok();
        };
        const target = createGuardedDocker(unsafe, owner, false, { workDir, runtimeImage: 'node:22-slim' });
        await target.run(networkCreate, { timeoutMs: 100 });
        await target.run(probeCreate, { timeoutMs: 100 });
        await target.run(['inspect', '--format', format, id], { timeoutMs: 100 });
        await target.run(['start', id], { timeoutMs: 100, signal: controller.signal });
        await target.run(['wait', id], { timeoutMs: 100 });
        expect(target.isSafe(), failure).toBe(false);
        if (['probe-name', 'probe-image', 'probe-command'].includes(failure)) expect(seen.some((cmd) => cmd[0] === 'start'), failure).toBe(false);
        const before = seen.length;
        expect((await target.run(['rm', '-f', id], { timeoutMs: 100 })).code, failure).not.toBe(0);
        expect(seen, failure).toHaveLength(before);
      }
      for (const failure of ['name', 'owner', 'lab', 'job', 'id', 'unrecorded', 'name-target', 'bad-kill'] as const) {
        const appId = 'd'.repeat(64);
        const seen: string[][] = [];
        const unsafe: DockerRun = async (args) => {
          seen.push(args);
          if (args[0] === 'network' && args[1] === 'create') return ok(`${id}\n`);
          if (args[0] === 'network' && args[1] === 'inspect') return ok(`${id} ${owner} 1 aaaaaaaaaaaa\n`);
          if (args[0] === 'run') return ok(`${appId}\n`);
          if (args[0] === 'container' && args[1] === 'inspect') return ok(`${failure === 'id' ? 'e'.repeat(64) : appId} ${failure === 'owner' ? 'other' : owner} ${failure === 'lab' ? '0' : '1'} ${failure === 'job' ? 'bbbbbbbbbbbb' : 'aaaaaaaaaaaa'}\n`);
          if (args[0] === 'inspect') return ok(`${appId} 1 ${owner} aaaaaaaaaaaa /bf-aaaaaaaaaaaa-${failure === 'name' ? 'probe' : 'app'}\n`);
          if (args[0] === 'kill') return ok(`${appId}\n`);
          return ok();
        };
        const target = createGuardedDocker(unsafe, owner, false, { workDir, runtimeImage: 'node:22-slim' });
        await target.run(networkCreate, { timeoutMs: 100 });
        await target.run(drainRun, { timeoutMs: 100 });
        const selected = failure === 'unrecorded' ? 'f'.repeat(64) : failure === 'name-target' ? 'bf-aaaaaaaaaaaa-app' : appId;
        await target.run(['inspect', '--format', appFormat, selected], { timeoutMs: 100 });
        await target.run(failure === 'bad-kill' ? ['kill', '--signal', 'KILL', selected] : ['kill', '--signal', DRAIN_SIGNAL, selected], { timeoutMs: 100 });
        expect(target.isSafe(), failure).toBe(false);
        expect(seen.some((cmd) => cmd[0] === 'kill'), failure).toBe(false);
      }
      {
        let finish!: (result: ReturnType<typeof ok>) => void;
        let started!: () => void;
        const starting = new Promise<void>((resolve) => { started = resolve; });
        const seen: string[][] = [];
        const controller = new AbortController();
        const raw: DockerRun = async (args) => {
          seen.push(args);
          if (args[1] === 'inspect') return ok(`${id} ${owner} 1 aaaaaaaaaaaa\n`);
          if (args[0] === 'inspect') return ok(`${id} 1 ${owner} aaaaaaaaaaaa /bf-aaaaaaaaaaaa-probe node:22-slim ${JSON.stringify(['node', '/probe/probe.mjs', 'http://app:8080', '--inputs', '/probe/inputs.json'])}\n`);
          if (args[0] === 'start') { started(); return new Promise((resolve) => { finish = resolve; }); }
          return ok(`${id}\n`);
        };
        const target = createGuardedDocker(raw, owner, false, { workDir, runtimeImage: 'node:22-slim' });
        await target.run(networkCreate, { timeoutMs: 100 });
        await target.run(probeCreate, { timeoutMs: 100 });
        await target.run(['inspect', '--format', format, id], { timeoutMs: 100 });
        const pending = target.run(['start', id], { timeoutMs: 100, signal: controller.signal });
        await starting;
        controller.abort();
        const before = seen.length;
        expect((await target.run(['rm', '-f', id], { timeoutMs: 100 })).code).not.toBe(0);
        expect(seen).toHaveLength(before);
        finish(ok(`${id}\n`));
        expect((await pending).code).not.toBe(0);
        expect(await confirmGuardedCleanup(target, owner)).toBe(false);
      }
      const symlink = path.join(workDir, `job-${owner}-outside`, 'src');
      mkdirSync(path.dirname(symlink), { recursive: true });
      symlinkSync(root, symlink);
      for (const modified of [
        run.map((v) => v === mount ? 'type=bind,"source=/etc",target=/src,readonly' : v),
        run.map((v) => v === mount ? `type=bind,"source=${symlink.replaceAll('"', '""')}",target=/src,readonly` : v),
        run.map((v) => v === mount ? mount.replace('target=/src', 'target=/app') : v),
        run.map((v) => v === mount ? mount.replace(',readonly', '') : v),
        run.map((v) => v === tmpfs ? tmpfs.replace('noexec', 'exec') : v),
        run.map((v) => v === copy ? `${copy}; require('child_process').execSync('id')` : v),
        run.map((v) => v === 'node:22-slim' ? 'other:latest' : v),
        [...run.slice(0, 2), '-p', '8080:8080', ...run.slice(2)],
        run.map((v) => v === 'bug-finder-lab=1' ? 'bug-finder-lab=0' : v),
      ]) {
        const before = calls.length;
        expect((await make().run(modified, { timeoutMs: 100 })).code).not.toBe(0);
        expect(calls).toHaveLength(before);
      }
      const other = make();
      const before = calls.length;
      expect((await other.run(run, { timeoutMs: 100 })).code).not.toBe(0);
      expect(calls.slice(before).every((a) => a[0] !== 'run')).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it.each([['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', 'bf-aaaaaaaaaaaa-app'], ['logs', 'bf-aaaaaaaaaaaa-app'], ['wait', 'bf-aaaaaaaaaaaa-app']])('does not read another owner: %j', async (...command) => {
    const calls: string[][] = [];
    const raw: DockerRun = async (args) => { calls.push(args); return ok(`${id} other 1\n`); };
    const guard = createGuardedDocker(raw, owner);
    expect((await guard.run(command, { timeoutMs: 100 })).code).not.toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('refuses image deletion without invoking Docker', async () => {
    const calls: string[][] = [];
    const guard = createGuardedDocker(async (args) => { calls.push(args); return ok(); }, owner);
    expect((await guard.run(['image', 'rm', 'anything'], { timeoutMs: 100 })).code).not.toBe(0);
    expect(calls).toHaveLength(0);
  });
  it('allows only configured image inspection and refuses broad listing', async () => {
    const calls: string[][] = [];
    const raw: DockerRun = async (args) => { calls.push(args); return ok(); };
    const guard = createGuardedDocker(raw, owner, false, config);
    expect((await guard.run(['image', 'inspect', '--format', '{{.Id}}', config.runtimeImage], { timeoutMs: 100 })).code).toBe(0);
    expect((await guard.run(['image', 'inspect', '--format', '{{.Id}}', 'other'], { timeoutMs: 100 })).code).not.toBe(0);
    expect(calls).toHaveLength(1);
    const second = createGuardedDocker(raw, owner, false, config);
    expect((await second.run(['ps', '-a'], { timeoutMs: 100 })).code).not.toBe(0);
    expect(calls).toHaveLength(1);
  });
  it('never deletes another owner and resolves names to immutable IDs', async () => {
    const calls: string[][] = [];
    let label = 'other';
    const raw: DockerRun = async (args) => { calls.push(args); return args[1] === 'inspect' ? ok(`${id} ${label} 1\n`) : ok(); };
    const guard = createGuardedDocker(raw, owner);
    expect((await guard.run(['rm', '-f', 'bf-aaaaaaaaaaaa-app'], { timeoutMs: 100 })).code).not.toBe(0);
    expect(calls.some((a) => a[0] === 'rm')).toBe(false);
    label = owner;
    const second = createGuardedDocker(raw, owner);
    await second.run(['rm', '-f', 'bf-aaaaaaaaaaaa-app'], { timeoutMs: 100 });
    expect(calls.at(-1)).toEqual(['rm', '-f', id]);
  });

  it.each(['', '<no value>', 'other'])('refuses a missing or mismatched owner %s', async (label) => {
    const calls: string[][] = [];
    const raw: DockerRun = async (args) => { calls.push(args); return ok(`${id} ${label} 1\n`); };
    const guard = createGuardedDocker(raw, owner);
    expect((await guard.run(['network', 'rm', 'bf-aaaaaaaaaaaa-net'], { timeoutMs: 100 })).code).not.toBe(0);
    expect(await confirmGuardedCleanup(guard, owner)).toBe(false);
    expect(calls.some((a) => a[0] === 'network' && a[1] === 'rm')).toBe(false);
  });

  it('does not treat transient inspection or listing errors as absence', async () => {
    for (const failing of ['inspect', 'list']) {
      const calls: string[][] = [];
      const raw: DockerRun = async (args) => {
        calls.push(args);
        if ((failing === 'inspect' && args[1] === 'inspect') || (failing === 'list' && args[0] === 'ps')) return { code: 1, stdout: '', stderr: 'temporary failure' };
        return ok();
      };
      const guard = createGuardedDocker(raw, owner);
      if (failing === 'inspect') await guard.run(['rm', '-f', id], { timeoutMs: 100 });
      expect(await confirmGuardedCleanup(guard, owner)).toBe(false);
      expect(calls.some((a) => a[0] === 'rm')).toBe(false);
    }
  });

  it('preserves uncertainty after timed out creation', async () => {
    const calls: string[][] = [];
    const raw: DockerRun = async (args) => { calls.push(args); return { ...ok(), code: 1, cutOff: true }; };
    const guard = createGuardedDocker(raw, owner, false, config);
    await guard.run(networkCreate, { timeoutMs: 1 });
    await guard.run(['rm', '-f', id], { timeoutMs: 100 });
    expect(await confirmGuardedCleanup(guard, owner)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('blocks cleanup while creation is outstanding and waits for its completion', async () => {
    let finish!: (result: ReturnType<typeof ok>) => void;
    const calls: string[][] = [];
    const raw: DockerRun = (args) => { calls.push(args); return new Promise((resolve) => { finish = resolve; }); };
    const guard = createGuardedDocker(raw, owner, false, config);
    const creating = guard.run(networkCreate, { timeoutMs: 100 });
    await guard.run(['rm', '-f', id], { timeoutMs: 100 });
    finish(ok());
    await creating;
    expect(await confirmGuardedCleanup(guard, owner)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('defers named cleanup but resolves a short listed ID before deletion', async () => {
    const calls: string[][] = [];
    const raw: DockerRun = async (args) => { calls.push(args); return args[1] === 'inspect' ? ok(`${id} ${owner} 1\n`) : ok(); };
    const guard = createGuardedDocker(raw, owner, true);
    await guard.run(['rm', '-f', 'bf-aaaaaaaaaaaa-app'], { timeoutMs: 100 });
    expect(calls).toHaveLength(0);
    await guard.run(['rm', '-f', id.slice(0, 12)], { timeoutMs: 100 });
    expect(calls.at(-1)).toEqual(['rm', '-f', id]);
    expect(guard.isSafe()).toBe(true);
  });

  it('does not treat malformed successful listings as clean', async () => {
    const raw: DockerRun = async (args) => ok(args[0] === 'ps' ? 'not-a-docker-id\n' : '');
    const guard = createGuardedDocker(raw, owner);
    expect(await confirmGuardedCleanup(guard, owner)).toBe(false);
  });

  it.each(['container', 'network'])('refuses malformed final %s listing and retains the recovery root', async (kind) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'guard-final-list-'));
    const calls: string[][] = [];
    let containerLists = 0;
    let networkLists = 0;
    const raw: DockerRun = async (args) => {
      calls.push(args);
      if (args[0] === 'ps' && ++containerLists === 2 && kind === 'container') return ok('secret malformed listing\n');
      if (args[0] === 'network' && args[1] === 'ls' && ++networkLists === 2 && kind === 'network') return ok('secret malformed listing\n');
      return ok();
    };
    const guard = createGuardedDocker(raw, owner);
    const results: Awaited<ReturnType<DockerRun>>[] = [];
    const run: DockerRun = async (args, opts) => { const result = await guard.run(args, opts); results.push(result); return result; };
    let outcome: Awaited<ReturnType<typeof removeInScope>> | undefined;
    try {
      await expect(withRecoveryRoot(root, owner, async () => {
        outcome = await removeInScope(run, workerScope(owner));
      }, () => confirmGuardedCleanup(guard, owner))).rejects.toThrow('Docker cleanup unconfirmed');
      expect(outcome?.confirmed).toBe(false);
      expect(existsSync(root)).toBe(true);
      const refused = { code: 1, stdout: '', stderr: 'test Docker guard refused command' };
      expect(results[kind === 'container' ? 2 : 3]).toEqual(refused);
      const count = calls.length;
      expect(await guard.run(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 100 })).toEqual(refused);
      expect(calls).toHaveLength(count);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    { code: 7, stdout: 'private output', stderr: 'private error' },
    { code: 0, stdout: 'private output', stderr: 'private error', cutOff: true },
    { code: 0, stdout: '', stderr: 'private error', cutOff: true },
  ])('sanitizes failed or cut-off listing $code/$cutOff', async (result) => {
    let calls = 0;
    const guard = createGuardedDocker(async () => { calls++; return result; }, owner);
    const list = ['ps', '-aq', '--filter', 'label=bug-finder-lab=1'];
    const refused = { code: 1, stdout: '', stderr: 'test Docker guard refused command' };
    expect(await guard.run(list, { timeoutMs: 100 })).toEqual(refused);
    expect(await guard.run(list, { timeoutMs: 100 })).toEqual(refused);
    expect(calls).toBe(1);
    expect(guard.isSafe()).toBe(false);
  });

  it('filters lists and confirms cleanup of inspected owned IDs only', async () => {
    let exists = true;
    const calls: string[][] = [];
    const raw: DockerRun = async (args) => {
      calls.push(args);
      if (args[0] === 'ps') return ok(exists ? `${id} ${owner}\n` : '');
      if (args[0] === 'network' && args[1] === 'ls') return ok();
      if (args[0] === 'container' && args[1] === 'inspect') return ok(`${id} ${owner} 1\n`);
      if (args[0] === 'rm') { exists = false; return ok(); }
      throw new Error('unexpected command');
    };
    const guard = createGuardedDocker(raw, owner, true);
    expect(await confirmGuardedCleanup(guard, owner)).toBe(true);
    expect(calls.filter((a) => a[0] === 'ps' || a[1] === 'ls').every((a) => a.includes(`label=bug-finder-worker=${owner}`))).toBe(true);
    expect(calls.find((a) => a[0] === 'rm')).toEqual(['rm', '-f', id]);
  });

  it('accepts the executor per-check and stray listing filters without dropping guard filters', async () => {
    const calls: string[][] = [];
    const guard = createGuardedDocker(async (args) => { calls.push(args); return ok(); }, owner);
    const job = 'label=bug-finder-job=aaaaaaaaaaaa';
    const lab = 'label=bug-finder-lab=1';
    const own = `label=bug-finder-worker=${owner}`;
    const idFormat = `{{.ID}} {{.Label "bug-finder-worker"}}`;
    const jobFormat = '{{.Label "bug-finder-job"}}';
    const commands = [
      ['ps', '-a', '--no-trunc', '--filter', job, '--filter', lab, '--format', idFormat],
      ['network', 'ls', '--no-trunc', '--filter', job, '--filter', lab, '--format', idFormat],
      ['ps', '-a', '--filter', own, '--filter', lab, '--format', jobFormat],
      ['network', 'ls', '--filter', own, '--filter', lab, '--format', jobFormat],
    ];
    for (const args of commands) expect((await guard.run(args, { timeoutMs: 100 })).code).toBe(0);
    expect(calls).toEqual(commands.map((args) => [...args, '--filter', own, '--filter', lab]));
    calls.length = 0;
    const result = await removeInScope(guard.run, { label: 'bug-finder-job=aaaaaaaaaaaa', extraLabels: ['bug-finder-lab=1'], owner: (value) => value === owner });
    expect(result.confirmed).toBe(true);
    expect(calls).toEqual([commands[0], commands[1], commands[0], commands[1]].map((args) => [...args!, '--filter', own, '--filter', lab]));
    expect(guard.isSafe()).toBe(true);
  });

  it('refuses other second filters, duplicates, and extra filters without forwarding', async () => {
    const lab = 'label=bug-finder-lab=1';
    const job = 'label=bug-finder-job=aaaaaaaaaaaa';
    const own = `label=bug-finder-worker=${owner}`;
    for (const filters of [
      ['--filter', job, '--filter', 'label=bug-finder-lab=0'],
      ['--filter', job, '--filter', own],
      ['--filter', lab, '--filter', lab],
      ['--filter', own, '--filter', lab, '--filter', job],
      ['--filter', job, '--filter', lab, '--filter', lab],
    ]) {
      const calls: string[][] = [];
      const guard = createGuardedDocker(async (args) => { calls.push(args); return ok(); }, owner);
      expect((await guard.run(['ps', '-a', '--no-trunc', ...filters, '--format', `{{.ID}} {{.Label "bug-finder-worker"}}`], { timeoutMs: 100 })).code).not.toBe(0);
      expect(calls).toEqual([]);
      expect(guard.isSafe()).toBe(false);
    }
    for (const args of [
      ['ps', '-aq', '--filter', job, '--filter', lab],
      ['ps', '-a', '--filter', job, '--filter', lab, '--format', '{{.Label "bug-finder-job"}}'],
      ['network', 'ls', '--filter', own, '--filter', lab, '--format', `{{.ID}} {{.Label "bug-finder-worker"}}`],
    ]) {
      const calls: string[][] = [];
      const guard = createGuardedDocker(async (command) => { calls.push(command); return ok(); }, owner);
      expect((await guard.run(args, { timeoutMs: 100 })).code).not.toBe(0);
      expect(calls).toEqual([]);
    }
  });
});
