import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { DockerRun, DockerRunResult } from '../../src/lab/executors/docker.ts';
import { LAB_LABEL, LOG_FLAGS, NETWORK_ISOLATION_FLAGS, OWNER_LABEL_KEY, removeInScope, workerScope } from '../../src/lab/executors/docker.ts';
import { CONTAINER_DRAIN_NODE_ARGS, DRAIN_SIGNAL } from '../../src/lab/executors/common.ts';

const dockerId = /^[0-9a-f]{12,64}$/;
const resourceName = /^bf-[0-9a-f]{12}-(?:app|probe|net)$/;
const refused = (): DockerRunResult => ({ code: 1, stdout: '', stderr: 'test Docker guard refused command' });
const equal = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Test-only boundary: the caller must independently attest that the daemon is local. */
export function createGuardedDocker(raw: DockerRun, owner: string, deferNamedDeletes = false, config?: { workDir: string; runtimeImage: string }) {
  if (!/^acceptance-[0-9a-z-]+$/.test(owner)) throw new Error('invalid test owner');
  let uncertain = false;
  let creating = 0;
  let deleting = 0;
  const createdNetworks = new Map<string, string>();
  const probes = new Map<string, { job: string; name: string; command: string[]; phase: 'created' | 'inspected' | 'started' | 'waited' }>();
  const apps = new Map<string, { job: string; name: string; phase: 'created' | 'inspected' | 'signaled' | 'waited' }>();
  const active = new Set<Promise<DockerRunResult>>();
  const fail = () => { uncertain = true; return refused(); };
  const inspectOwned = async (kind: 'container' | 'network', target: string, opts: Parameters<DockerRun>[1], job?: string): Promise<string | null> => {
    if (!(dockerId.test(target) || resourceName.test(target))) return null;
    const labels = kind === 'network' ? '.Labels' : '.Config.Labels';
    const result = await raw([kind, 'inspect', '--format', `{{.Id}} {{index ${labels} "${OWNER_LABEL_KEY}"}} {{index ${labels} "bug-finder-lab"}}${job ? ` {{index ${labels} "bug-finder-job"}}` : ''}`, target], opts);
    const match = /^([0-9a-f]{64}) ([^\s]+) ([^\s]+)(?: ([^\s]+))?\n$/.exec(result.stdout);
    return result.code === 0 && !result.cutOff && match && match[2] === owner && match[3] === '1' && (job === undefined ? match[4] === undefined : match[4] === job) ? match[1]! : null;
  };
  const validMount = (mount: string, kind: 'app' | 'probe', copy = false) => {
    if (!config) return false;
    const match = /^type=bind,"source=((?:[^"]|"")*)",target=(\/app|\/src|\/probe),readonly$/.exec(mount);
    if (!match || match[2] !== (kind === 'probe' ? '/probe' : copy ? '/src' : '/app')) return false;
    const source = match[1]!.replaceAll('""', '"');
    try {
      const root = realpathSync(config.workDir);
      const real = realpathSync(source);
      const relative = path.relative(root, real);
      // Only the private job's exact src/probe directory; symlinks cannot escape the root.
      const parts = relative.split(path.sep);
      return parts.length === 2 && parts[0]!.startsWith(`job-${owner}-`) && parts[1] === (kind === 'app' ? 'src' : 'probe') && path.resolve(source) === real;
    } catch { return false; }
  };
  const guarded: DockerRun = async (args, opts) => {
    if (uncertain) return refused();
    const isNetworkCreate = args[0] === 'network' && args[1] === 'create';
    const isRun = args[0] === 'run';
    const isProbeCreate = args[0] === 'create';
    if (isNetworkCreate || isRun || isProbeCreate) {
      if (creating || deleting || !config) return fail();
      // Exact command grammar: no arbitrary Docker flags, duplicate labels, ports, or host mounts.
      let forward = [...args];
      const labels = (suffix: string) => ['--label', LAB_LABEL, '--label', `${OWNER_LABEL_KEY}=${owner}`, '--label', `bug-finder-job=${suffix}`];
      if (isNetworkCreate) {
        const name = args.at(-1) ?? '';
        const match = /^bf-([0-9a-f]{12})-net$/.exec(name);
        if (!match || !equal(args, ['network', 'create', ...NETWORK_ISOLATION_FLAGS, ...labels(match[1]!), name])) return fail();
      } else {
        const name = args[isProbeCreate ? 4 : 5] ?? '';
        const match = /^bf-([0-9a-f]{12})-(app|probe)$/.exec(name);
        if (!match) return fail();
        const suffix = match[1]!; const kind = match[2] as 'app' | 'probe';
        if ((isProbeCreate && kind !== 'probe') || (isRun && kind !== 'app')) return fail();
        const network = `bf-${suffix}-net`;
        const base = [...(isProbeCreate ? ['create'] : ['run', '-d']), '--pull', 'never', '--name', name, '--network', network, ...(kind === 'app' ? ['--network-alias', 'app'] : []), ...labels(suffix), '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--memory', '256m', '--memory-swap', '256m', '--cpus', '0.5', '--pids-limit', '64', '--user', '10001:10001', ...LOG_FLAGS];
        const copy = kind === 'app' && args[base.length] === '--tmpfs';
        const prefix = [...base, ...(copy ? ['--tmpfs', '/app:rw,noexec,nosuid,nodev,size=96m,mode=0755,uid=10001,gid=10001'] : []), '--mount'];
        if (!equal(args.slice(0, prefix.length), prefix) || !validMount(args[prefix.length] ?? '', kind, copy)) return fail();
        let i = prefix.length + 1;
        if (kind === 'app') { if (!equal(args.slice(i, i + 2), ['-w', '/app'])) return fail(); i += 2; }
        const env: string[] = [];
        while (args[i] === '-e') { if (args[i + 1] === undefined) return fail(); env.push(args[i + 1]!); i += 2; }
        const expected = kind === 'app'
          ? [/^PORT=8080$/, /^LAB_SYNTHETIC_USER=synthetic-[0-9a-f]{8}$/, /^LAB_SYNTHETIC_PASSWORD=[A-Za-z0-9_-]+$/, /^NODE_ENV=production$/]
          : [/^LAB_SYNTHETIC_USER=synthetic-[0-9a-f]{8}$/, /^LAB_SYNTHETIC_PASSWORD=[A-Za-z0-9_-]+$/, /^LAB_PROBE_STARTUP_TIMEOUT_MS=\d+$/, /^LAB_PROBE_REQUEST_TIMEOUT_MS=\d+$/, /^LAB_PROBE_ENDS_AT=\d+$/];
        if (env.length !== expected.length || !expected.every((re, n) => re.test(env[n]!))) return fail();
        const rest = args.slice(i);
        const appCommand = copy
          ? ['sh', '-c', 'node -e "$0" && exec node "$@"', "require('node:fs').cpSync('/src', '/app', { recursive: true, filter: (from) => from !== '/src/node_modules' })"]
          : ['node'];
        const allowed = kind === 'app'
          ? [[config.runtimeImage, ...appCommand, 'server.js'], [config.runtimeImage, ...appCommand, ...CONTAINER_DRAIN_NODE_ARGS, 'server.js']]
          : [[config.runtimeImage, 'node', '/probe/probe.mjs', 'http://app:8080'], [config.runtimeImage, 'node', '/probe/probe.mjs', 'http://app:8080', '--inputs', '/probe/inputs.json']];
        if (!allowed.some((cmd) => equal(rest, cmd))) return fail();
        creating++;
        try {
          const networkId = await inspectOwned('network', network, opts, suffix);
          if (!networkId || createdNetworks.get(network) !== networkId || uncertain || deleting) return fail();
          forward[isProbeCreate ? 6 : 7] = networkId;
          const result = await raw(forward, opts);
          if (result.code !== 0 || result.cutOff || opts.signal?.aborted) uncertain = true;
          if (isProbeCreate) {
            if (!/^[0-9a-f]{64}\n$/.test(result.stdout) || probes.has(result.stdout.slice(0, -1)) || apps.has(result.stdout.slice(0, -1))) uncertain = true;
            if (!uncertain) probes.set(result.stdout.slice(0, -1), { job: suffix, name, command: rest.slice(1), phase: 'created' });
          } else {
            if (!/^[0-9a-f]{64}\n$/.test(result.stdout) || apps.has(result.stdout.slice(0, -1)) || probes.has(result.stdout.slice(0, -1))) uncertain = true;
            if (!uncertain) apps.set(result.stdout.slice(0, -1), { job: suffix, name, phase: 'created' });
          }
          return uncertain ? refused() : result;
        } catch (error) { uncertain = true; throw error; } finally { creating--; }
      }
      creating++;
      try {
        const result = await raw(forward, opts);
        const id = result.stdout.trim();
        if (result.code !== 0 || result.cutOff || opts.signal?.aborted || !/^[0-9a-f]{64}\n$/.test(result.stdout)) uncertain = true;
        else createdNetworks.set(args.at(-1)!, id);
        return uncertain ? refused() : result;
      } catch (error) { uncertain = true; throw error; } finally { creating--; }
    }
    const probeFormat = `{{.Id}} {{index .Config.Labels "bug-finder-lab"}} {{index .Config.Labels "${OWNER_LABEL_KEY}"}} {{index .Config.Labels "bug-finder-job"}} {{.Name}} {{.Config.Image}} {{json .Config.Cmd}}`;
    const appFormat = `{{.Id}} {{index .Config.Labels "bug-finder-lab"}} {{index .Config.Labels "${OWNER_LABEL_KEY}"}} {{index .Config.Labels "bug-finder-job"}} {{.Name}}`;
    const appInspect = equal(args.slice(0, 3), ['inspect', '--format', appFormat]);
    const appKill = args[0] === 'kill';
    const appTarget = appInspect ? args[3] : args.at(-1);
    const appRead = ['wait', 'logs', 'inspect'].includes(args[0] ?? '') && !appInspect && apps.has(appTarget ?? '');
    const appOperation = appInspect || appKill || appRead;
    if (appOperation) {
      const app = apps.get(appTarget ?? '');
      const validArgs = appInspect ? args.length === 4 : appKill
        ? equal(args, ['kill', '--signal', DRAIN_SIGNAL, appTarget ?? '']) || equal(args, ['kill', appTarget ?? ''])
        : equal(args, ['wait', appTarget ?? '']) || equal(args, ['logs', appTarget ?? '']) || equal(args, ['logs', '--tail', '500', appTarget ?? '']) || (args.length === 4 && args[0] === 'logs' && args[1] === '--until' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(args[2] ?? '')) || equal(args, ['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', appTarget ?? '']);
      const validPhase = appInspect ? !!app : appKill ? (args.length === 4 ? app?.phase === 'inspected' : app?.phase === 'signaled') : args[0] === 'wait' ? app?.phase === 'signaled' : app?.phase !== 'created';
      if (creating || deleting || !app || !validArgs || !validPhase) return fail();
      creating++;
      try {
        if (await inspectOwned('container', appTarget!, opts, app.job) !== appTarget || uncertain || deleting) return fail();
        const result = await raw(args, opts);
        if (result.code !== 0 || result.cutOff || opts.signal?.aborted) return fail();
        if (appInspect) {
          if (result.stdout !== `${appTarget} 1 ${owner} ${app.job} /${app.name}\n`) return fail();
          if (app.phase === 'created') app.phase = 'inspected';
        } else if (appKill) {
          if (result.stdout !== `${appTarget}\n`) return fail();
          app.phase = 'signaled';
        } else if (args[0] === 'wait') {
          if (!/^\d+\n$/.test(result.stdout)) return fail();
          app.phase = 'waited';
        }
        return result;
      } catch (error) { uncertain = true; throw error; } finally { creating--; }
    }
    const probeInspect = equal(args.slice(0, 3), ['inspect', '--format', probeFormat]);
    const probeTarget = probeInspect ? args[3] : args[1];
    const isProbeOperation = probeInspect || args[0] === 'start' || ((args[0] === 'wait' || args[0] === 'logs') && (probes.has(probeTarget ?? '') || /^[0-9a-f]{64}$/.test(probeTarget ?? '') || (probeTarget ?? '').endsWith('-probe')));
    if (isProbeOperation) {
      const probe = probes.get(probeTarget ?? '');
      const expectedPhase = probeInspect ? 'created' : args[0] === 'start' ? 'inspected' : args[0] === 'wait' ? 'started' : 'waited';
      if (creating || deleting || args.length !== (probeInspect ? 4 : 2) || !probe || probe.phase !== expectedPhase) return fail();
      creating++;
      try {
        const checked = await inspectOwned('container', probeTarget!, opts, probe.job);
        if (checked !== probeTarget || uncertain || deleting) return fail();
        const result = await raw(args, opts);
        if (result.code !== 0 || result.cutOff || opts.signal?.aborted) return fail();
        if (probeInspect) {
          if (result.stdout !== `${probeTarget} 1 ${owner} ${probe.job} /${probe.name} ${config!.runtimeImage} ${JSON.stringify(probe.command)}\n`) return fail();
          probe.phase = 'inspected';
        } else if (args[0] === 'start') {
          if (result.stdout !== `${probeTarget}\n`) return fail();
          probe.phase = 'started';
        } else if (args[0] === 'wait') {
          if (!/^\d+\n$/.test(result.stdout)) return fail();
          if (Number(result.stdout.trim()) === 0) probe.phase = 'waited';
        }
        return result;
      } catch (error) { uncertain = true; throw error; } finally { creating--; }
    }
    const listing = args[0] === 'ps' || (args[0] === 'network' && args[1] === 'ls');
    if (listing) {
      // Only the executor's known list grammar, never caller-supplied broad formats/flags.
      const start = args[0] === 'ps' ? 1 : 2;
      const tail = args.slice(start);
      const formats = [`{{.ID}} {{.Label "${OWNER_LABEL_KEY}"}}`, '{{.Label "bug-finder-job"}}'];
      let i = 0;
      if (tail[i] === '-a' || tail[i] === '-aq' || tail[i] === '-q') i++;
      if (tail[i] === '--no-trunc') i++;
      if (tail[i++] !== '--filter') return fail();
      const filter = tail[i++] ?? '';
      if (filter !== `label=${LAB_LABEL}` && filter !== `label=${OWNER_LABEL_KEY}=${owner}` && !/^label=bug-finder-job=[0-9a-f]{12}$/.test(filter)) return fail();
      if (tail[i] === '--filter') {
        const perCheck = /^label=bug-finder-job=[0-9a-f]{12}$/.test(filter);
        const prefix = args[0] === 'ps' ? ['ps', '-a'] : ['network', 'ls'];
        const exact = perCheck
          ? [...prefix, '--no-trunc', '--filter', filter, '--filter', `label=${LAB_LABEL}`, '--format', formats[0]!]
          : filter === `label=${OWNER_LABEL_KEY}=${owner}`
            ? [...prefix, '--filter', filter, '--filter', `label=${LAB_LABEL}`, '--format', formats[1]!]
            : [];
        if (!equal(args, exact)) return fail();
        i += 2;
      }
      if (tail[i] === '--format') { if (!formats.includes(tail[i + 1] ?? '')) return fail(); i += 2; }
      if (i !== tail.length) return fail();
      try {
        const result = await raw([...args, '--filter', `label=${OWNER_LABEL_KEY}=${owner}`, '--filter', `label=${LAB_LABEL}`], opts);
        if (result.code !== 0 || result.cutOff) uncertain = true;
        if (result.code === 0) for (const line of result.stdout.split('\n').filter((line) => line.trim())) {
          if (args.includes('-q') || args.includes('-aq')) { if (!dockerId.test(line.trim())) uncertain = true; }
          else if (args.some((a) => a.includes('{{.ID}}'))) {
            if (!new RegExp(`^[0-9a-f]{12,64} ${owner}\\s*$`).test(line)) uncertain = true;
          } else if (!/^[0-9a-f]{12}\s*$/.test(line)) uncertain = true;
        }
        return uncertain ? refused() : result;
      } catch (error) { uncertain = true; throw error; }
    }
    const networkRemove = equal(args.slice(0, 2), ['network', 'rm']);
    const containerRemove = args[0] === 'rm';
    if (networkRemove || containerRemove) {
      if (creating) return fail();
      let prefix: string[]; let targets: string[];
      if (networkRemove) { prefix = ['network', 'rm']; targets = args.slice(2); }
      else { if (args[1] !== '-f') return fail(); prefix = ['rm', '-f']; targets = args.slice(2); }
      if (!targets.length || targets.some((t) => !(dockerId.test(t) || resourceName.test(t)))) return fail();
      if (deferNamedDeletes && targets.some((target) => !dockerId.test(target))) return refused();
      try {
        const ids: string[] = [];
        for (const target of targets) { const id = await inspectOwned(networkRemove ? 'network' : 'container', target, opts); if (!id) return fail(); ids.push(id); }
        if (uncertain || creating) return fail();
        const result = await raw([...prefix, ...ids], opts);
        if (result.code !== 0 || result.cutOff) uncertain = true;
        return result;
      } catch (error) { uncertain = true; throw error; }
    }
    if (equal(args, ['version', '--format', '{{.Server.Version}}']) || (config && equal(args, ['image', 'inspect', '--format', '{{.Id}}', config.runtimeImage]))) return raw(args, opts);
    return fail();
  };
  const run: DockerRun = (args, opts) => {
    if (opts.signal?.aborted) { uncertain = true; return Promise.resolve(refused()); }
    const onAbort = () => { uncertain = true; };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const mutating = args[0] === 'rm' || (args[0] === 'network' && args[1] === 'rm');
    if (mutating) deleting++;
    const call = guarded(args, opts).finally(() => { opts.signal?.removeEventListener('abort', onAbort); if (mutating) deleting--; });
    active.add(call);
    void call.then(() => active.delete(call), () => active.delete(call));
    return call;
  };
  return { run, invalidate() { uncertain = true; }, isSafe: () => !uncertain && creating === 0 && deleting === 0 && active.size === 0, async settle() { while (active.size) await Promise.allSettled([...active]); } };
}

/** After the executor is closed, never sweep if an earlier command was uncertain. */
export async function confirmGuardedCleanup(guard: ReturnType<typeof createGuardedDocker>, owner: string): Promise<boolean> {
  await guard.settle();
  if (!guard.isSafe()) return false;
  const result = await removeInScope(guard.run, workerScope(owner));
  await guard.settle();
  return result.answered && result.confirmed && guard.isSafe();
}