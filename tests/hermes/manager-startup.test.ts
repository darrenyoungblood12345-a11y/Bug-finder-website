import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentManagerConfig } from '../../src/config.ts';
import { ProcessLockError, systemProbe } from '../../src/core/process-lock.ts';
import type { LockProbe } from '../../src/core/process-lock.ts';
import { ContainerError } from '../../src/hermes/containers.ts';
import type { ContainerSettings } from '../../src/hermes/containers.ts';
import { MANAGER_ROUTES } from '../../src/hermes/manager.ts';
import { lockAgentStorage, startContainerManager } from '../../src/hermes/manager-startup.ts';
import type { RunningManager } from '../../src/hermes/manager-startup.ts';
import { applyMove } from '../../src/hermes/move-main.ts';
import { personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { fakeDocker } from './fake-docker.ts';
import type { FakeDocker } from './fake-docker.ts';
import { KEY_SECRET, MANAGER_SECRET } from './helpers.ts';

const DOOR_PORT = 18645;
const ALICE = userContainerNameFor('usr_alice');
const ALICE_OWN = personalAgentNameFor('usr_alice');
const auth = { authorization: `Bearer ${MANAGER_SECRET}` };
const quiet = { info: () => undefined, warn: () => undefined };
/** Both managers of a test live in this process: the second one poses as another. */
const otherProcess: LockProbe = { ...systemProbe, pid: process.pid + 1_000_000 };

/** The lock file as another process writes it. */
const recordOf = (probe: LockProbe) => JSON.stringify({ pid: probe.pid, token: 'c'.repeat(32), bootId: probe.bootId(), procStart: null, startedAt: '' });

const dirs: string[] = [];
const started: RunningManager[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const manager of started.splice(0)) await manager.stop();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-manager-start-'));
  dirs.push(dir);
  return dir;
}

function configFor(dataDir: string, port = 0, changed: Partial<ContainerSettings> = {}): AgentManagerConfig {
  return {
    host: '127.0.0.1',
    port,
    sharedSecret: MANAGER_SECRET,
    isolation: 'containers',
    hermesBin: 'hermes',
    hermesHome: path.join(dataDir, 'not-used'),
    templateProfile: 'bugfinder-template',
    agentKeySecret: KEY_SECRET,
    createTimeoutMs: 1000,
    containers: {
      dockerBin: 'docker',
      instance: 'bugfinder',
      dataDir,
      agentImage: 'bugfinder-agent:test',
      doorImage: 'bugfinder-door:test',
      doorPort: DOOR_PORT,
      modelBaseUrl: 'http://models.internal:8000/v1',
      modelApiKey: null,
      modelName: 'test-model',
      contextTokens: 32_000,
      keySecret: KEY_SECRET,
      idleMs: 600_000,
      maxRunning: 2,
      storageCapMb: 3072,
      memoryMb: 400,
      cpus: 1,
      pidsLimit: 256,
      startTimeoutMs: 5000,
      ...changed,
    },
  };
}

async function start(docker: FakeDocker, config: AgentManagerConfig, lockProbe?: LockProbe): Promise<RunningManager> {
  const manager = await startContainerManager({ config, logger: quiet, run: docker.run, fetch: docker.fetch, sleep: async () => undefined, lockProbe });
  started.push(manager);
  return manager;
}

const portOf = (manager: RunningManager) => (manager.server.server.address() as AddressInfo).port;

/** A manager that serves, with Alice's container running, and what Docker was told so far forgotten. */
async function incumbent() {
  const docker = fakeDocker(DOOR_PORT, Date.now);
  const dataDir = folder();
  const manager = await start(docker, configFor(dataDir));
  await manager.containers.ensure(ALICE, ALICE_OWN);
  const door = docker.containers.get('bugfinder-door');
  const alice = docker.containers.get(ALICE);
  docker.commands.length = 0;
  /** Nothing was asked of Docker, and what ran still runs. */
  const untouched = () => {
    expect(docker.commands).toEqual([]);
    expect(docker.containers.get('bugfinder-door')).toBe(door);
    expect(docker.containers.get(ALICE)).toBe(alice);
    expect([door?.running, alice?.running]).toEqual([true, true]);
  };
  return { docker, dataDir, manager, untouched };
}

describe('starting the agent manager with containers', () => {
  it('regression: a second manager whose port is taken touches nothing of the first one\'s install', async () => {
    const first = await incumbent();
    // Its own storage, so that the lock is free, and a changed setting that calls for a new door.
    const other = folder();
    const config = configFor(other, portOf(first.manager), { modelBaseUrl: 'http://other-models.internal/v1' });

    await expect(start(first.docker, config, otherProcess)).rejects.toThrow(/EADDRINUSE|address already in use/);

    first.untouched();
    expect(fs.readdirSync(other)).toEqual(['manager.lock.guard']); // which is empty, and stays
  });

  it('regression: a second manager on the same storage stops before it asks Docker anything', async () => {
    const first = await incumbent();
    const config = configFor(first.dataDir, 0, { modelBaseUrl: 'http://other-models.internal/v1' });

    await expect(start(first.docker, config, otherProcess)).rejects.toThrow(ProcessLockError);

    first.untouched();
    expect(first.manager.lock.held()).toBe(true);
    expect((await first.manager.server.inject({ method: 'GET', url: MANAGER_ROUTES.health, headers: auth })).json()).toMatchObject({ ok: true });
  });

  it('regression: moving agents does not start beside a manager, whatever port that listens on', async () => {
    const first = await incumbent();
    const lines: string[] = [];
    const say = { info: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
    const move = applyMove({ config: configFor(first.dataDir, 1), moves: [{ agent: ALICE_OWN, container: ALICE }], logger: quiet, say, run: first.docker.run, fetch: first.docker.fetch, lockProbe: otherProcess });

    await expect(move).rejects.toThrow(ProcessLockError);
    first.untouched();
  });

  it('holds the lock from before Docker is asked anything until everything has stopped', async () => {
    const docker = fakeDocker(DOOR_PORT, Date.now);
    const dataDir = folder();
    const lockFile = path.join(dataDir, 'manager.lock');
    const without: string[] = [];
    const run: FakeDocker['run'] = (args, options) => {
      if (!fs.existsSync(lockFile)) without.push(args.join(' '));
      return docker.run(args, options);
    };
    const manager = await start({ ...docker, run }, configFor(dataDir));
    let release: () => void = () => undefined;
    docker.ensureScript = () => ({ code: 0, stdout: '{"created": true}\n', stderr: '' });
    const real = docker.run;
    docker.run = async (args, options) => {
      if (args[0] === 'exec' && args.includes('/opt/bugfinder/bin/ensure_agent.py')) await new Promise<void>((resolve) => (release = resolve));
      return real(args, options);
    };
    const asked = manager.containers.ensure(ALICE, ALICE_OWN);
    await vi.waitFor(() => expect(docker.containers.has(ALICE)).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const stopping = manager.stop();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(manager.lock.held()).toBe(true);
    release();
    await Promise.all([asked, stopping]);

    expect(without).toEqual([]);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it('answers that it is not ready until it knows what runs, and never something wrong', async () => {
    const docker = fakeDocker(DOOR_PORT, Date.now);
    const dataDir = folder();
    // An agent that was set up earlier: "not set up yet" would be wrong.
    fs.mkdirSync(path.join(dataDir, 'index'));
    fs.writeFileSync(path.join(dataDir, 'index', `${ALICE}.json`), JSON.stringify({ agents: [ALICE_OWN] }));
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const run: FakeDocker['run'] = async (args, options) => {
      await held;
      return docker.run(args, options);
    };
    let listening: (port: number) => void = () => undefined;
    const port = new Promise<number>((resolve) => (listening = resolve));
    const logger = { info: (line: string) => listening(Number(/listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1])), warn: () => undefined };
    const starting = startContainerManager({ config: configFor(dataDir), logger, run, fetch: docker.fetch, sleep: async () => undefined });
    const base = `http://127.0.0.1:${await port}`;
    const ask = async (route: string, method = 'GET', headers: Record<string, string> = auth) => {
      const response = await fetch(`${base}${route}`, { method, headers });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    for (const route of [MANAGER_ROUTES.health, MANAGER_ROUTES.personalHealth]) expect(await ask(route)).toEqual({ status: 200, body: { ok: false, isolation: 'containers' } });
    const notYet = { status: 503, body: { error: { code: 'starting', message: expect.any(String) } } };
    expect(await ask(MANAGER_ROUTES.userAgent(ALICE, ALICE_OWN))).toEqual(notYet);
    expect(await ask(MANAGER_ROUTES.userAgent(ALICE, ALICE_OWN), 'PUT')).toEqual(notYet);
    expect(await ask(MANAGER_ROUTES.userStats(ALICE, [ALICE_OWN]))).toEqual(notYet);
    // Whoever does not know the secret learns nothing, now as later.
    expect((await ask(MANAGER_ROUTES.health, 'GET', {})).status).toBe(401);

    release();
    started.push(await starting);
    expect(await ask(MANAGER_ROUTES.health)).toMatchObject({ status: 200, body: { ok: true } });
    expect(await ask(MANAGER_ROUTES.userAgent(ALICE, ALICE_OWN))).toMatchObject({ status: 200, body: { set_up: true } });
  });

  it('says that the storage is missing, and makes nothing in its place', async () => {
    const docker = fakeDocker(DOOR_PORT, Date.now);
    const missing = path.join(folder(), 'unplugged');
    const failure = await start(docker, configFor(missing)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ContainerError);
    expect((failure as ContainerError).code).toBe('storage_missing');
    expect(fs.existsSync(missing)).toBe(false);
    expect(docker.commands).toEqual([]);
  });

  it('gives up its port and the lock when it cannot start', async () => {
    const docker = fakeDocker(DOOR_PORT, Date.now);
    docker.up = false;
    const dataDir = folder();
    await expect(start(docker, configFor(dataDir))).rejects.toMatchObject({ code: 'docker_unavailable' });
    expect(fs.existsSync(path.join(dataDir, 'manager.lock'))).toBe(false);

    docker.up = true;
    await start(docker, configFor(dataDir));
  });

  it('stops before Docker when a starter that knows the lock file only took it over in the same moment', async () => {
    const docker = fakeDocker(DOOR_PORT, Date.now);
    const dataDir = folder();
    const lockFile = path.join(dataDir, 'manager.lock');
    const link = fs.linkSync.bind(fs);
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      link(from, to);
      if (to !== lockFile) return;
      vi.mocked(fs.linkSync).mockRestore();
      fs.writeFileSync(lockFile, recordOf(otherProcess));
    });
    await expect(start(docker, configFor(dataDir))).rejects.toThrow(ProcessLockError);
    expect(docker.commands).toEqual([]);
    expect(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid).toBe(otherProcess.pid);
  });

  it('changes nothing in Docker any more once another manager holds the lock', async () => {
    const first = await incumbent();
    const lockFile = path.join(first.dataDir, 'manager.lock');
    // Deleted by hand under a running manager, which alone is no reason to stop serving.
    fs.rmSync(lockFile);
    expect(await first.manager.containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
    expect(() => lockAgentStorage(first.dataDir, otherProcess)).toThrow(ProcessLockError);
    // Then somebody started a second one, of a version that knows the lock file only.
    fs.writeFileSync(lockFile, recordOf(otherProcess));
    first.docker.containers.get('bugfinder-door')!.running = false;
    first.docker.commands.length = 0;

    await expect(first.manager.containers.ensure(ALICE, ALICE_OWN)).rejects.toMatchObject({ code: 'not_owner' });
    await expect(first.manager.containers.sweep()).rejects.toMatchObject({ code: 'not_owner' });
    expect(first.docker.commands).toEqual([]);
  });
});
