import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { create, WriteEntry } from 'tar';
import { FIXTURE_REPOS_DIR } from '../../fixtures/manifest.ts';
import type { WorkerConfig } from '../../src/config.ts';
import type { DockerRun, DockerRunResult } from '../../src/lab/executors/docker.ts';

export const TEST_DOCKER: WorkerConfig['docker'] = {
  bin: 'docker',
  runtimeImage: 'lab-runtime:test',
  memory: '256m',
  cpus: '0.5',
  pidsLimit: 64,
  startupTimeoutMs: 4000,
};

export function makeTempDirs() {
  const temps: string[] = [];
  return {
    make(): string {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-lab-docker-'));
      temps.push(dir);
      return dir;
    },
    cleanup(): void {
      for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Writes a snapshot of a fixture revision into `snapshotDir` and returns its id. */
export function writeSnapshot(snapshotDir: string, revisionDir: string): Promise<string> {
  return snapshotOfDir(snapshotDir, path.join(FIXTURE_REPOS_DIR, revisionDir));
}

/** Writes a snapshot of the files directly in `src` into `snapshotDir` and returns its id. */
export async function snapshotOfDir(snapshotDir: string, src: string): Promise<string> {
  const top = 'example-org-shop-app-0123456/';
  const entries = [new WriteEntry({ path: top, type: 'Directory', mode: 0o755 })];
  for (const name of readdirSync(src).sort()) {
    entries.push(new WriteEntry({ path: `${top}${name}`, mode: 0o644 }, readFileSync(path.join(src, name))));
  }
  const tmp = path.join(snapshotDir, 'tmp.tgz');
  await create({ file: tmp, gzip: true }, entries);
  const bytes = readFileSync(tmp);
  rmSync(tmp);
  const id = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(path.join(snapshotDir, `${id}.tar.gz`), bytes);
  return id;
}

export function writeProbeDir(dir: string): string {
  const probeDir = path.join(dir, 'lab-probe');
  mkdirSync(probeDir);
  writeFileSync(path.join(probeDir, 'probe.mjs'), '// stand-in for the sign-in probe\n');
  return probeDir;
}

export const PROBE_PASS_LINE = JSON.stringify({
  reachable: true,
  signIn: {
    status: 302,
    cookieCount: 1,
    withoutHttpOnly: 0,
    cookies: [{ name: 'sid', valueLength: 43, attributes: ['Path=/', 'HttpOnly'], unknownAttributes: 0, httpOnly: true, secure: false, sameSite: null }],
  },
  session: { target: 'redirect', withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 },
  error: null,
});

/** The directory of this machine that a `docker run` mounts, read-only, at `target`. */
export function mountedAt(args: readonly string[], target: string): string {
  for (const arg of args) {
    const [, source, at] = /^type=bind,"source=(.*)",target=(.*),readonly$/.exec(arg) ?? [];
    if (at === target) return source!;
  }
  throw new Error(`nothing is mounted read-only at ${target}`);
}

export const ok = (stdout = ''): DockerRunResult => ({ code: 0, stdout, stderr: '' });

/**
 * A container CLI that keeps a set of "existing" containers and networks with their labels,
 * so listings and removals behave like Docker's. `answer` can override any command first.
 */
export function stateDocker(answer?: (args: string[], opts: { timeoutMs: number; signal?: AbortSignal }) => Promise<DockerRunResult | undefined> | DockerRunResult | undefined) {
  const calls: string[][] = [];
  const containers = new Map<string, Record<string, string>>();
  const networks = new Map<string, Record<string, string>>();
  /** When Docker created something, as it reports it. Without an entry: a moment ago. */
  const created = new Map<string, string>();
  let counter = 0;
  const newId = () => (++counter).toString(16).padStart(12, '0').replace(/^0/, 'a');

  function labelsOf(args: string[]): Record<string, string> {
    const labels: Record<string, string> = {};
    args.forEach((arg, i) => {
      if (arg === '--label') {
        const [key, ...rest] = args[i + 1]!.split('=');
        labels[key!] = rest.join('=');
      }
    });
    return labels;
  }

  function list(store: Map<string, Record<string, string>>, args: string[]): DockerRunResult {
    const filter = args[args.indexOf('--filter') + 1]!.replace(/^label=/, '');
    const [key, ...rest] = filter.split('=');
    const value = rest.join('=');
    const format = args.includes('--format') ? args[args.indexOf('--format') + 1]! : null;
    const lines = [...store]
      .filter(([, labels]) => labels[key!] === value)
      .map(([id, labels]) => (format === null ? id : format.replace('{{.ID}}', id).replace(/\{\{\.Label "([^"]+)"\}\}/g, (_all, label: string) => labels[label] ?? '')));
    return ok(lines.map((line) => `${line}\n`).join(''));
  }

  const run: DockerRun = async (args, opts) => {
    calls.push([...args]);
    const custom = await answer?.(args, opts);
    if (custom) return custom;
    if (opts.signal?.aborted) throw opts.signal.reason;
    const [cmd, sub] = args;
    if (cmd === 'version') return ok('29.0.0\n');
    if (sub === 'inspect' && (cmd === 'container' || cmd === 'network')) {
      const store = cmd === 'container' ? containers : networks;
      const known = args.slice(args.indexOf('--format') + 2).filter((id) => store.has(id));
      return ok(known.map((id) => `${id} ${JSON.stringify(created.get(id) ?? new Date().toISOString())}\n`).join(''));
    }
    if (cmd === 'image') return ok('sha256:abc\n');
    if (cmd === 'network' && sub === 'create') {
      networks.set(newId(), labelsOf(args));
      return ok();
    }
    if (cmd === 'network' && sub === 'ls') return list(networks, args);
    if (cmd === 'network' && sub === 'rm') {
      // Names are not tracked: removal by name finds nothing, as if already gone; the label sweep removes by id.
      for (const id of args.slice(2)) networks.delete(id);
      return ok();
    }
    // The app finished by itself after it was asked to.
    if (cmd === 'wait') return ok('93\n');
    if (cmd === 'ps') return list(containers, args);
    if (cmd === 'rm') {
      for (const id of args.slice(2)) containers.delete(id);
      return ok();
    }
    if (cmd === 'run') {
      const id = newId();
      containers.set(id, labelsOf(args));
      if (args.includes('-d')) return ok(`${id}\n`);
      containers.delete(id);
      return ok(`${PROBE_PASS_LINE}\n`);
    }
    return ok();
  };
  return { run, calls, containers, networks, created };
}
