import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContainerError, QUIET_MS, createContainerProvisioner } from '../../src/hermes/containers.ts';
import type { ContainerProvisionerOptions, ContainerSettings, DockerRun } from '../../src/hermes/containers.ts';
import { agentNameFor, containerKeyFor, containerModelTokenFor, doorAccessKeyFor, doorControlKeyFor, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { fakeDocker } from './fake-docker.ts';
import type { FakeDocker } from './fake-docker.ts';

const KEY_SECRET = 'k'.repeat(48);
const MODEL_KEY = 'model-key-that-only-the-door-may-hold';
const DOOR_PORT = 18643;
const ALICE = userContainerNameFor('usr_alice');
const BOB = userContainerNameFor('usr_bob');
const CAROL = userContainerNameFor('usr_carol');
const ALICE_SHOP = agentNameFor('usr_alice', 'prj_shop');
const ALICE_OWN = personalAgentNameFor('usr_alice');
const BOB_OWN = personalAgentNameFor('usr_bob');
const CAROL_OWN = personalAgentNameFor('usr_carol');

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(overrides: Partial<ContainerSettings> = {}, options: Pick<ContainerProvisionerOptions, 'evictGraceMs' | 'owned'> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-containers-'));
  made.push(dataDir);
  const time = { t: 1_000_000 };
  const now = () => time.t;
  const docker = fakeDocker(DOOR_PORT, now);
  const settings: ContainerSettings = {
    instance: 'bugfinder',
    dataDir,
    agentImage: 'bugfinder-agent:test',
    doorImage: 'bugfinder-door:test',
    doorPort: DOOR_PORT,
    modelBaseUrl: 'http://models.internal:8000/v1',
    modelApiKey: MODEL_KEY,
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
    ...overrides,
  };
  const log: string[] = [];
  const build = (changed: Partial<ContainerSettings> = {}, more: Pick<Partial<ContainerProvisionerOptions>, 'run' | 'sleep'> = {}) =>
    createContainerProvisioner({
      settings: { ...settings, ...changed },
      run: (args, options) => docker.run(args, options),
      fetch: ((input: string | URL | Request, init?: RequestInit) => docker.fetch(input, init)) as typeof fetch,
      logger: { info: (m) => log.push(m), warn: (m) => log.push(`WARN ${m}`) },
      now,
      sleep: async (ms) => {
        time.t += ms;
        await new Promise((resolve) => setImmediate(resolve));
      },
      sweepTimer: false,
      ...options,
      ...more,
    });
  return { docker, settings, dataDir, time, log, build, containers: build() };
}

const idIn = (dataDir: string) => fs.readFileSync(path.join(dataDir, 'install-id'), 'utf8').trim();
const DOOR = 'bugfinder-door';
const CLAIM = 'bugfinder-install';

/** What Docker has and what a storage folder has, to see that nothing was changed. */
const worldOf = (docker: FakeDocker, dataDir: string) => ({
  containers: [...docker.containers.values()].map((c) => ({ name: c.name, running: c.running, networks: [...c.networks], args: c.args })),
  networks: [...docker.networks.keys()],
  volumes: [...docker.volumes].map(([name, volume]) => ({ name, ...volume })),
  folder: fs.readdirSync(dataDir, { recursive: true }).map(String).sort(),
});

/** The labels that a version before them did not put on what it made, and the claim to the name it did not make. */
function without(docker: FakeDocker, ...gone: string[]): void {
  docker.volumes.delete(CLAIM);
  for (const all of [docker.containers, docker.networks, docker.volumes]) for (const { labels } of all.values()) for (const label of gone) delete labels[label];
}

/** Makes it look as a version without install ids leaves it. */
function withoutIds(docker: FakeDocker, dataDir: string): void {
  without(docker, 'bugfinder.install', 'bugfinder.storage', 'bugfinder.home');
  fs.rmSync(path.join(dataDir, 'install-id'), { force: true });
}

/** Another storage folder: empty, or a copy of one. */
function folder(copyOf?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-containers-'));
  made.push(dir);
  if (copyOf !== undefined) fs.cpSync(copyOf, dir, { recursive: true });
  return dir;
}

/** The container has kept something in the user's storage, as it does from its first start. */
const remember = (dataDir: string, container: string) => fs.writeFileSync(path.join(dataDir, 'homes', container, 'hermes'), 'kept');

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => 'no error',
    (error: unknown) => (error instanceof ContainerError ? error.code : `not a ContainerError: ${String(error)}`),
  );

describe('container manager: the agent door', () => {
  it('starts the door locked down, published on the loopback address only', async () => {
    const { docker, containers, log } = setup();
    await containers.start();

    const door = docker.containers.get('bugfinder-door');
    expect(door?.running).toBe(true);
    expect(door?.image).toBe('bugfinder-door:test');
    const args = door?.args.join(' ') ?? '';
    for (const flag of ['--read-only', '--cap-drop ALL', '--security-opt no-new-privileges', '--user 10001:10001', '--network bugfinder-door', `--publish 127.0.0.1:${DOOR_PORT}:8080`, '--pids-limit 128', '--memory 128m']) {
      expect(args).toContain(flag);
    }
    expect(args).not.toContain('--privileged');
    expect(args).not.toContain('docker.sock');
    expect(docker.networks.get('bugfinder-door')).toMatchObject({ internal: false, labels: { 'bugfinder.role': 'door-net', 'bugfinder.instance': 'bugfinder' } });
    expect(log.some((line) => line.includes('agent door started'))).toBe(true);
  });

  it('never puts a secret in a command line', async () => {
    const { docker, containers } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    await containers.importMemory(ALICE, ALICE_SHOP, { 'MEMORY.md': 'remembered' });

    const secrets = [KEY_SECRET, MODEL_KEY, doorControlKeyFor(KEY_SECRET), doorAccessKeyFor(KEY_SECRET), containerKeyFor(KEY_SECRET, ALICE), containerModelTokenFor(KEY_SECRET, ALICE)];
    for (const command of docker.commands) for (const secret of secrets) expect(command).not.toContain(secret);

    // They travel in the command's environment, and each only to the container that needs it.
    expect(docker.containers.get('bugfinder-door')?.env).toEqual({ DOOR_MODEL_BASE_URL: 'http://models.internal:8000/v1', DOOR_MODEL_API_KEY: MODEL_KEY, DOOR_CONTROL_KEY: doorControlKeyFor(KEY_SECRET) });
    expect(docker.containers.get(ALICE)?.env).toEqual({ API_SERVER_KEY: containerKeyFor(KEY_SECRET, ALICE), AGENT_MODEL_TOKEN: containerModelTokenFor(KEY_SECRET, ALICE) });
    for (const call of docker.calls) {
      const name = call.args[0] === 'run' ? call.args[call.args.indexOf('--name') + 1] : null;
      if (name === null) expect(call.env).toEqual({});
    }
  });

  it('keeps the door and the containers behind it when it starts again unchanged', async () => {
    const { docker, containers, build, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    await containers.ensure(BOB, BOB_OWN);
    docker.containers.get(BOB)!.running = false; // ended while no manager was looking
    const doorBefore = docker.containers.get('bugfinder-door');

    const next = build();
    await next.start();

    expect(docker.containers.get('bugfinder-door')).toBe(doorBefore);
    expect(next.running()).toEqual([ALICE]);
    expect(docker.containers.has(BOB)).toBe(false);
    expect(docker.networks.has(`${BOB}-net`)).toBe(false);
    expect(log.some((line) => line.includes('took over 1 running user container'))).toBe(true);
  });

  it('replaces a door that was started with other settings, and clears what was behind it', async () => {
    const { docker, containers, build } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const doorBefore = docker.containers.get('bugfinder-door');

    const next = build({ modelBaseUrl: 'http://other-models.internal:8000/v1' });
    await next.start();

    const door = docker.containers.get('bugfinder-door');
    expect(door).not.toBe(doorBefore);
    expect(door?.env.DOOR_MODEL_BASE_URL).toBe('http://other-models.internal:8000/v1');
    expect(next.running()).toEqual([]);
    expect(docker.containers.has(ALICE)).toBe(false);
    expect(docker.networks.has(`${ALICE}-net`)).toBe(false);
    // The user's storage is not part of what is cleared.
    expect(docker.volumes.has(ALICE)).toBe(true);
    expect(next.isSetUp(ALICE, ALICE_OWN)).toBe(true);
  });

  it('leaves another install on the same machine alone', async () => {
    const { docker, containers, build } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);

    const other = build({ instance: 'bfother', doorPort: DOOR_PORT, modelBaseUrl: 'http://elsewhere.internal/v1' });
    // Its door cannot be published on the same port in real life; here only the labels matter.
    await other.start().catch(() => undefined);

    expect(docker.containers.get(ALICE)?.running).toBe(true);
    expect(docker.containers.get('bugfinder-door')?.running).toBe(true);
  });

  it('does not start without Docker', async () => {
    const { docker, containers } = setup();
    docker.up = false;
    expect(await code(containers.start())).toBe('docker_unavailable');
  });

  it('says at start which limits this Docker will not enforce', async () => {
    const { docker, containers, log } = setup();
    docker.limits = 'false false true';
    await containers.start();
    expect(log.find((line) => line.startsWith('WARN'))).toMatch(/does not enforce limits on memory, CPU \(/);
  });
});

describe('container manager: one container per user', () => {
  it('starts a user\'s container on first use, alone on a network with the door, with every lock on', async () => {
    const { docker, containers, dataDir } = setup();
    await containers.start();

    expect(await containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: true });

    const container = docker.containers.get(ALICE);
    expect(container?.running).toBe(true);
    expect(container?.image).toBe('bugfinder-agent:test');
    const args = container?.args.join(' ') ?? '';
    for (const flag of [
      '--read-only',
      '--tmpfs /tmp:size=64m',
      '--cap-drop ALL',
      '--security-opt no-new-privileges',
      '--memory 400m',
      '--memory-swap 400m',
      '--cpus 1',
      '--pids-limit 256',
      '--user 10001:10001',
      `--network ${ALICE}-net`,
      `--volume ${ALICE}:/data`,
      '--env API_SERVER_KEY ',
      '--env AGENT_MODEL_TOKEN ',
      '--env AGENT_MODEL_NAME=test-model',
      '--env AGENT_MODEL_CONTEXT_TOKENS=32000',
    ]) {
      expect(args).toContain(flag);
    }
    for (const never of ['--privileged', '--publish', '-p ', '--network host', '--pid ', '--pid=', '--ipc', '--userns', 'docker.sock', '--cap-add', '--device', '--restart']) expect(args).not.toContain(never);
    // One mount, and it is the user's own storage.
    expect(container?.args.filter((arg) => arg === '--volume' || arg === '-v' || arg === '--mount')).toEqual(['--volume']);

    // No way out of its network, and this machine is not on it either.
    expect(docker.networks.get(`${ALICE}-net`)).toEqual({ internal: true, hostOnIt: false, ipv6: false, bridge: `bfu${ALICE.slice(4, 16)}`, labels: { 'bugfinder.role': 'agent-net', 'bugfinder.instance': 'bugfinder', 'bugfinder.install': idIn(dataDir) } });
    expect(`bfu${ALICE.slice(4, 16)}`).toHaveLength(15); // as long as an interface name may be
    expect([...(container?.networks ?? [])]).toEqual([`${ALICE}-net`]);
    expect(docker.containers.get('bugfinder-door')?.networks.has(`${ALICE}-net`)).toBe(true);
    expect(docker.commands).toContain(`network connect --alias door ${ALICE}-net bugfinder-door`);

    expect(docker.volumes.get(ALICE)).toEqual({ device: path.join(dataDir, 'homes', ALICE), labels: { 'bugfinder.role': 'agent-data', 'bugfinder.instance': 'bugfinder', 'bugfinder.install': idIn(dataDir) } });
    expect(fs.statSync(path.join(dataDir, 'homes', ALICE)).isDirectory()).toBe(true);
  });

  it('gives two users two containers, two networks, two stores and two keys', async () => {
    const { docker, containers } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    await containers.ensure(BOB, BOB_OWN);

    const alice = docker.containers.get(ALICE);
    const bob = docker.containers.get(BOB);
    expect([...(alice?.networks ?? [])]).toEqual([`${ALICE}-net`]);
    expect([...(bob?.networks ?? [])]).toEqual([`${BOB}-net`]);
    expect(docker.volumes.get(ALICE)?.device).not.toBe(docker.volumes.get(BOB)?.device);
    expect(alice?.env.API_SERVER_KEY).not.toBe(bob?.env.API_SERVER_KEY);
    expect(alice?.args.join(' ')).not.toContain(BOB);
    expect(bob?.args.join(' ')).not.toContain(ALICE);
  });

  it('keeps all of one user\'s agents in that user\'s one container', async () => {
    const { docker, containers } = setup();
    await containers.start();
    expect(await containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: true });
    expect(await containers.ensure(ALICE, ALICE_SHOP)).toEqual({ created: true });
    expect(await containers.ensure(ALICE, ALICE_SHOP)).toEqual({ created: false });

    expect(docker.commands.filter((c) => c.startsWith('run ') && c.includes(`--name ${ALICE}`))).toHaveLength(1);
    expect([...(docker.profiles.get(ALICE) ?? [])].sort()).toEqual([ALICE_SHOP, ALICE_OWN].sort());
    expect(docker.commands).toContain(`exec ${ALICE} timeout --signal=KILL 60 python -I /opt/bugfinder/bin/ensure_agent.py ${ALICE_SHOP}`);
  });

  it('refuses a name that is not a user container or not an agent, before Docker hears of it', async () => {
    const { docker, containers } = setup();
    await containers.start();
    const before = docker.commands.length;

    const pairs: Array<[string, string]> = [
      ['bugfinder-door', ALICE_OWN],
      [ALICE_OWN, ALICE_OWN],
      [`${ALICE} --privileged`, ALICE_OWN],
      [`${ALICE}\n`, ALICE_OWN],
      ['', ALICE_OWN],
      [ALICE, ''],
      [ALICE, 'default'],
      [ALICE, 'bf-canary-not-an-agent'],
      [ALICE, `${ALICE_OWN}; rm -rf /data`],
      [ALICE, '../../etc/passwd'],
      [ALICE, ALICE],
    ];
    for (const [container, agent] of pairs) {
      expect(await code(containers.ensure(container, agent))).toBe('invalid_name');
      expect(await code(containers.importMemory(container, agent, {}))).toBe('invalid_name');
      expect(containers.isSetUp(container, agent)).toBe(false);
    }
    expect(docker.commands.length).toBe(before);
  });

  it('remembers which agents were set up, without starting anything to find out', async () => {
    const { docker, containers, build, dataDir } = setup();
    await containers.start();
    expect(containers.isSetUp(ALICE, ALICE_OWN)).toBe(false);
    await containers.ensure(ALICE, ALICE_OWN);
    const before = docker.commands.length;

    expect(containers.isSetUp(ALICE, ALICE_OWN)).toBe(true);
    expect(containers.isSetUp(ALICE, ALICE_SHOP)).toBe(false);
    expect(containers.isSetUp(BOB, ALICE_OWN)).toBe(false);
    expect(build().isSetUp(ALICE, ALICE_OWN)).toBe(true); // a later manager reads the same index
    expect(docker.commands.length).toBe(before);
    expect(fs.statSync(path.join(dataDir, 'index', `${ALICE}.json`)).mode & 0o077).toBe(0);
  });

  it('starts a container again that ended by itself', async () => {
    const { docker, containers, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    docker.containers.get(ALICE)!.running = false;

    expect(await containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
    expect(docker.containers.get(ALICE)?.running).toBe(true);
    expect(log.some((line) => line.includes('was found stopped'))).toBe(true);
  });

  it('clears away a container that never answers', async () => {
    const { docker, containers, log } = setup();
    await containers.start();
    docker.gatewaysAnswer = false;

    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('start_failed');
    expect(docker.containers.has(ALICE)).toBe(false);
    expect(docker.networks.has(`${ALICE}-net`)).toBe(false);
    expect(containers.running()).toEqual([]);
    expect(containers.isSetUp(ALICE, ALICE_OWN)).toBe(false);
    expect(log.some((line) => line.includes('did not answer within 5000 ms'))).toBe(true);
  });

  it('gives no container to a user whose storage is over the cap', async () => {
    const { docker, containers, log } = setup({ storageCapMb: 3072 });
    await containers.start();
    docker.storageKb = (container) => (container === ALICE ? 3072 * 1024 + 1 : 3072 * 1024);

    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('storage_full');
    expect(docker.containers.has(ALICE)).toBe(false);
    expect(docker.volumes.has(ALICE)).toBe(true); // nothing of theirs is deleted
    expect(log.some((line) => line.includes('over the cap of 3072 MB'))).toBe(true);

    // Exactly at the cap is still fine, and one user's storage does not count against another's.
    expect(await containers.ensure(BOB, BOB_OWN)).toEqual({ created: true });
  });

  it('reports why an agent could not be set up', async () => {
    const { docker, containers } = setup();
    await containers.start();

    docker.ensureScript = () => ({ code: 3, stdout: '{"error": "instructions_missing"}\n', stderr: '' });
    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('instructions_missing');
    docker.ensureScript = () => ({ code: 1, stdout: '', stderr: 'Traceback (most recent call last)' });
    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('create_failed');
    docker.ensureScript = () => ({ code: 0, stdout: 'not json\n', stderr: '' });
    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('create_failed');
    expect(containers.isSetUp(ALICE, ALICE_OWN)).toBe(false);
  });

  it('starts and stops containers one at a time, even when asked for many at once', async () => {
    const { docker, build } = setup({ maxRunning: 5 });
    let inside = 0;
    let most = 0;
    const real = docker.run;
    docker.run = async (args, options) => {
      // What happens inside one container may overlap with another's; what changes containers may not.
      const changes = !['exec', 'logs'].includes(args[0] as string);
      if (changes) most = Math.max(most, (inside += 1));
      await new Promise((resolve) => setTimeout(resolve, 1));
      try {
        return await real(args, options);
      } finally {
        if (changes) inside -= 1;
      }
    };
    const containers = build();
    await containers.start();
    await Promise.all([containers.ensure(ALICE, ALICE_OWN), containers.ensure(BOB, BOB_OWN), containers.ensure(ALICE, ALICE_SHOP), containers.ensure(CAROL, CAROL_OWN)]);
    expect(most).toBe(1);
    expect(containers.running()).toEqual([ALICE, BOB, CAROL].sort());
    expect(docker.commands.filter((c) => c.startsWith('run ') && c.includes(`--name ${ALICE} `))).toHaveLength(1);
  });

  it('lets one user\'s container hang without holding up another user', async () => {
    const { docker, containers } = setup({ maxRunning: 3 });
    await containers.start();
    let release: () => void = () => undefined;
    let hangs = 1;
    const real = docker.run;
    docker.run = async (args, options) => {
      if (args[0] === 'exec' && args[1] === BOB && args.includes('/opt/bugfinder/bin/ensure_agent.py') && hangs-- > 0) await new Promise<void>((resolve) => (release = resolve));
      return real(args, options);
    };

    const bob = containers.ensure(BOB, BOB_OWN);
    expect(await containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: true });
    expect(await containers.ensure(CAROL, CAROL_OWN)).toEqual({ created: true });
    // Bob's own next request waits for his first.
    let second = 'waiting';
    void containers.ensure(BOB, agentNameFor('usr_bob', 'prj_x')).then(() => (second = 'done'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(second).toBe('waiting');

    release();
    expect(await bob).toEqual({ created: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(second).toBe('done');
  });

  it('treats a command that was killed for taking too long as failed', async () => {
    const { docker, containers } = setup();
    await containers.start();
    docker.ensureScript = () => ({ code: 124, stdout: '', stderr: '' });
    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('create_failed');
    expect(containers.isSetUp(ALICE, ALICE_OWN)).toBe(false);
  });

  it('uses no network that this machine is on, or that it did not make itself', async () => {
    const { docker, containers, log } = setup();
    await containers.start();
    // A Docker that knows nothing of the options makes an ordinary internal network.
    docker.keepsHostOff = false;
    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('start_failed');
    expect(docker.containers.has(ALICE)).toBe(false);
    expect(log.some((line) => line.includes('is not private to its container'))).toBe(true);

    docker.keepsHostOff = true;
    docker.networks.clear();
    docker.networks.set('bugfinder-door', { internal: false, hostOnIt: true, ipv6: false, bridge: null, labels: {} });
    const mine = { 'bugfinder.instance': 'bugfinder' };
    // Somebody made a network under Bob's name, open to the world.
    docker.networks.set(`${BOB}-net`, { internal: false, hostOnIt: false, ipv6: false, bridge: null, labels: mine });
    expect(await code(containers.ensure(BOB, BOB_OWN))).toBe('start_failed');
    expect(docker.containers.has(BOB)).toBe(false);
    // One that another install made.
    docker.networks.set(`${CAROL}-net`, { internal: true, hostOnIt: false, ipv6: false, bridge: null, labels: { 'bugfinder.instance': 'someone-else' } });
    expect(await code(containers.ensure(CAROL, CAROL_OWN))).toBe('start_failed');
    // One with a second kind of address, where the machine is on it after all.
    docker.networks.set(`${CAROL}-net`, { internal: true, hostOnIt: false, ipv6: true, bridge: null, labels: mine });
    expect(await code(containers.ensure(CAROL, CAROL_OWN))).toBe('start_failed');
    docker.networks.set(`${CAROL}-net`, { internal: true, hostOnIt: false, ipv6: false, bridge: null, labels: mine });
    expect(await containers.ensure(CAROL, CAROL_OWN)).toEqual({ created: true });
  });

  it('shows each of the door\'s routes the key it needs and no other', async () => {
    const { docker, containers } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    await containers.sweep();
    await containers.health();
    // Whatever sits on the door's port while the door is down gets no key from a health check.
    expect(docker.doorRequests).toEqual(expect.arrayContaining(['/_door/health', '/_door/activity', `/u/${ALICE}/health`]));
    expect(docker.keysShownForNothing).toEqual([]);
  });

  it('keeps its count of what is under way when the door only hiccups', async () => {
    const { docker, containers, time, log } = setup({ maxRunning: 1 });
    await containers.start();
    let release: () => void = () => undefined;
    let hangs = 1;
    const real = docker.run;
    docker.run = async (args, options) => {
      if (args[0] === 'exec' && args[1] === ALICE && args.includes('/opt/bugfinder/bin/ensure_agent.py') && hangs-- > 0) await new Promise<void>((resolve) => (release = resolve));
      return real(args, options);
    };
    const alice = containers.ensure(ALICE, ALICE_OWN);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // The door misses three health checks, then answers again: the same door, taken over as it is.
    let misses = 3;
    const realFetch = docker.fetch;
    docker.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/_door/health') && misses-- > 0) throw new TypeError('fetch failed');
      return realFetch(input, init);
    }) as typeof fetch;
    time.t += 3_600_000;
    // Alice's container is still serving a request: it is not the one to make room.
    expect(await code(containers.ensure(BOB, BOB_OWN))).toBe('at_capacity');
    expect(log.some((line) => line.includes('the agent door does not answer: starting it again'))).toBe(true);
    expect(log.some((line) => line.includes('took over 1 running user container'))).toBe(true);
    // Nor a minute later, when by the clock alone it has been idle long enough.
    time.t += 60_000;
    expect(await code(containers.ensure(BOB, BOB_OWN))).toBe('at_capacity');
    expect(docker.containers.get(ALICE)?.running).toBe(true);

    release();
    expect(await alice).toEqual({ created: true });
    // Now it is idle, and the next user gets the place.
    time.t += 60_000;
    expect(await containers.ensure(BOB, BOB_OWN)).toEqual({ created: true });
    expect(containers.running()).toEqual([BOB]);
  });

  it('starts the door again when it has gone, and clears what was behind it', async () => {
    const { docker, containers, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const doorBefore = docker.containers.get('bugfinder-door');
    docker.containers.get('bugfinder-door')!.running = false; // it crashed

    expect(await containers.ensure(BOB, BOB_OWN)).toEqual({ created: true });

    expect(docker.containers.get('bugfinder-door')).not.toBe(doorBefore);
    expect(docker.containers.get('bugfinder-door')?.running).toBe(true);
    expect(containers.running()).toEqual([BOB]);
    expect(docker.containers.has(ALICE)).toBe(false);
    expect(log.some((line) => line.includes('the agent door does not answer: starting it again'))).toBe(true);
    // Alice's next question starts hers again, with what she had.
    expect(await containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
  });
});

describe('container manager: only a few run at the same time', () => {
  it('stops the one that was idle the longest to make room for another', async () => {
    const { docker, containers, time, log } = setup({ maxRunning: 2 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    time.t += 60_000;
    await containers.ensure(BOB, BOB_OWN);
    time.t += 60_000;
    // By the manager's own count Alice is the older one, but the door saw her asked just before.
    docker.asked.set(ALICE, time.t - 40_000);

    await containers.ensure(CAROL, CAROL_OWN);

    expect(containers.running()).toEqual([ALICE, CAROL].sort());
    expect(docker.containers.has(BOB)).toBe(false);
    expect(docker.volumes.has(BOB)).toBe(true);
    expect(log.some((line) => line.includes(`container ${BOB} stopped to make room`))).toBe(true);
  });

  it('never stops a container that a request is being served with', async () => {
    const { docker, containers, time } = setup({ maxRunning: 1, idleMs: 60_000 });
    await containers.start();
    let release: () => void = () => undefined;
    const real = docker.run;
    docker.run = async (args, options) => {
      if (args[0] === 'exec' && args[1] === ALICE && args.includes('/opt/bugfinder/bin/ensure_agent.py')) await new Promise<void>((resolve) => (release = resolve));
      return real(args, options);
    };
    const alice = containers.ensure(ALICE, ALICE_OWN);
    await new Promise((resolve) => setTimeout(resolve, 10));
    time.t += 3_600_000; // by the clock alone it would long be idle

    await containers.sweep();
    expect(await code(containers.ensure(BOB, BOB_OWN))).toBe('at_capacity');
    expect(docker.containers.get(ALICE)?.running).toBe(true);

    release();
    expect(await alice).toEqual({ created: true });
  });

  it('turns the newcomer away while every running container was asked something a moment ago', async () => {
    const { docker, containers, time } = setup({ maxRunning: 2 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    await containers.ensure(BOB, BOB_OWN);
    time.t += 120_000;
    docker.asked.set(ALICE, time.t - 5000);
    docker.asked.set(BOB, time.t - 29_000);

    expect(await code(containers.ensure(CAROL, CAROL_OWN))).toBe('at_capacity');
    expect(containers.running()).toEqual([ALICE, BOB].sort());

    time.t += 2000; // Bob's last question is now more than the grace time ago
    expect(await containers.ensure(CAROL, CAROL_OWN)).toEqual({ created: true });
    expect(containers.running()).toEqual([ALICE, CAROL].sort());
  });

  it('stops nobody when the door cannot say who is in use', async () => {
    const { docker, containers, time } = setup({ maxRunning: 1 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    time.t += 3_600_000;
    docker.doorCounts = false;

    expect(await code(containers.ensure(BOB, BOB_OWN))).toBe('at_capacity');
    expect(docker.containers.get(ALICE)?.running).toBe(true);
    await containers.sweep();
    expect(docker.containers.get(ALICE)?.running).toBe(true);
  });

  it('reads the door\'s count by the door\'s own clock', async () => {
    const { docker, containers, time } = setup({ maxRunning: 1 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    time.t += 120_000;
    // The door's clock is an hour ahead; it saw Alice asked ten seconds ago.
    docker.doorNow = () => time.t + 3_600_000;
    docker.asked.set(ALICE, time.t + 3_600_000 - 10_000);

    expect(await code(containers.ensure(BOB, BOB_OWN))).toBe('at_capacity');
  });

  it('stops a container nobody has asked anything for the idle time', async () => {
    const { docker, containers, time, log } = setup({ maxRunning: 3, idleMs: 600_000 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    await containers.ensure(BOB, BOB_OWN);
    time.t += 599_000;
    await containers.sweep();
    expect(containers.running()).toEqual([ALICE, BOB].sort());

    docker.asked.set(BOB, time.t); // Bob is in the middle of something
    time.t += 2000;
    await containers.sweep();

    expect(containers.running()).toEqual([BOB]);
    expect(docker.containers.has(ALICE)).toBe(false);
    expect(docker.networks.has(`${ALICE}-net`)).toBe(false);
    expect(docker.containers.get('bugfinder-door')?.networks.has(`${ALICE}-net`)).toBe(false);
    expect(docker.volumes.has(ALICE)).toBe(true);
    expect(log.some((line) => line.includes(`container ${ALICE} stopped after 601 s without a question`))).toBe(true);

    // The next question starts it again, with what it had.
    expect(await containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
  });
});

describe('container manager: while another one may be at work', () => {
  const CHANGES = /^(run|stop|rm|exec|(network|volume) (create|rm|connect|disconnect)) /;

  it('regression: changes nothing more from the moment the storage folder is another manager\'s', async () => {
    for (let steps = 0; ; steps++) {
      const taken = { over: false };
      const { docker, containers, build } = setup({}, { owned: () => !taken.over });
      await containers.start();
      await containers.ensure(ALICE, ALICE_OWN);
      await containers.ensure(BOB, BOB_OWN);
      docker.commands.length = 0;
      const changes = () => docker.commands.filter((command) => CHANGES.test(command)).length;
      const real = docker.run;
      docker.run = async (args, options) => {
        const result = await real(args, options);
        if (changes() === steps) taken.over = true;
        return result;
      };
      const ended = await code(build({ modelBaseUrl: 'http://changed.internal/v1' }).start());
      if (ended === 'no error') {
        expect(steps).toBeGreaterThan(8); // every step of the whole start was tried
        return;
      }
      expect([steps, ended, changes()]).toEqual([steps, 'not_owner', steps]);
    }
  });

  /** Somebody waits for an answer: it is asked for through the door until the given time. */
  function answering(docker: FakeDocker, time: { t: number }, until: number): void {
    const real = docker.fetch;
    docker.asked.set(ALICE, time.t);
    docker.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (time.t < until) docker.asked.set(ALICE, time.t);
      return real(input, init);
    }) as typeof fetch;
  }

  it('regression: does not end an answer in progress to start the door with other settings', async () => {
    const { docker, containers, build, time, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const until = time.t + 200_000;
    answering(docker, time, until);
    const stoppedAt: number[] = [];
    const real = docker.run;
    docker.run = async (args, options) => {
      if (['stop', 'rm'].includes(args[0] as string)) stoppedAt.push(time.t);
      return real(args, options);
    };

    const next = build({ modelBaseUrl: 'http://changed.internal/v1' });
    await next.start();
    expect(stoppedAt[0]).toBeGreaterThanOrEqual(until + QUIET_MS - 1000);
    expect(docker.containers.get(DOOR)?.env.DOOR_MODEL_BASE_URL).toBe('http://changed.internal/v1');
    expect(log.filter((line) => line.includes('waiting until nothing is under way'))).toHaveLength(4); // once a minute
  });

  it('sees an answer in progress also when the port of the door is what changed', async () => {
    const { docker, containers, build, time } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const until = time.t + 30_000;
    answering(docker, time, until);
    await build({ doorPort: DOOR_PORT + 5 }).start();
    expect(time.t).toBeGreaterThanOrEqual(until);
  });

  it('gives up waiting when it is stopped itself, and has changed nothing then', async () => {
    const { docker, containers, build, time, dataDir } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    answering(docker, time, Infinity);
    const before = worldOf(docker, dataDir);
    const next = build({ modelBaseUrl: 'http://changed.internal/v1' });
    const starting = code(next.start());
    await new Promise((resolve) => setTimeout(resolve, 20));
    await next.stop();
    expect(await starting).toBe('door_unavailable');
    expect(worldOf(docker, dataDir)).toEqual(before);
  });

  it('leaves a container alone that was started under the same name since it looked', async () => {
    const { docker, containers, build } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const alice = docker.containers.get(ALICE)!;
    alice.running = false;
    const real = docker.run;
    docker.run = async (args, options) => {
      const result = await real(args, options);
      // The other manager starts Alice's container again right after this one has seen it stopped.
      if (args.includes('inspect') && args.at(-1) === ALICE && args[0] === 'container') docker.containers.set(ALICE, { ...alice, id: 'id-new', running: true });
      return result;
    };
    await build().start();
    expect(docker.containers.get(ALICE)).toMatchObject({ id: 'id-new', running: true });
    expect(docker.containers.get(DOOR)?.networks.has(`${ALICE}-net`)).toBe(true); // the door still reaches it
  });
});

describe('container manager: storage that is not there', () => {
  it('does not start, and makes no folder, when the storage folder is missing', async () => {
    const { containers, dataDir, docker } = setup();
    fs.rmSync(dataDir, { recursive: true });

    expect(await code(containers.start())).toBe('storage_missing');
    expect(fs.existsSync(dataDir)).toBe(false);
    expect(docker.commands).toEqual([]);
    expect(await containers.health()).toEqual({ ok: false, problem: 'the folder in AGENT_DATA_DIR is not there (is its drive mounted?)' });
  });

  it('starts nobody\'s container with an empty memory when the storage goes away later', async () => {
    const { containers, dataDir, docker, time } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    // The drive is unplugged: what was a folder on it is gone.
    fs.renameSync(dataDir, `${dataDir}.unplugged`);
    made.push(`${dataDir}.unplugged`);

    expect(await code(containers.ensure(BOB, BOB_OWN))).toBe('storage_missing');
    expect(docker.containers.has(BOB)).toBe(false);
    expect(docker.volumes.has(BOB)).toBe(false);
    expect(fs.existsSync(dataDir)).toBe(false);
    time.t += 10_001;
    expect((await containers.health()).ok).toBe(false);

    // Back again: everything is as it was.
    fs.renameSync(`${dataDir}.unplugged`, dataDir);
    expect(await containers.ensure(BOB, BOB_OWN)).toEqual({ created: true });
    expect(containers.isSetUp(ALICE, ALICE_OWN)).toBe(true);
  });
});

describe('container manager: storage that was moved', () => {
  it('regression: does not take over a container that still uses the old folder', async () => {
    const { docker, containers, build, dataDir, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    remember(dataDir, ALICE);
    const door = docker.containers.get(DOOR);

    const moved = folder(dataDir);
    const next = build({ dataDir: moved });
    await next.start();

    // Kept running, it would go on writing to the folder that is no longer looked at.
    expect(next.running()).toEqual([]);
    expect(docker.containers.has(ALICE)).toBe(false);
    expect(docker.containers.get(DOOR)).toBe(door);
    expect(log.some((line) => line.includes(`container ${ALICE} is stopped: its storage is not the one in ${moved}`))).toBe(true);

    expect(await next.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
    expect(docker.volumes.get(ALICE)?.device).toBe(path.join(moved, 'homes', ALICE));
    expect(fs.existsSync(path.join(dataDir, 'homes', ALICE, 'hermes'))).toBe(true); // the old copy is left as it was
  });

  it('regression: gives a user no empty memory in place of one that was not copied', async () => {
    const { docker, containers, build, dataDir, log } = setup({ maxRunning: 3 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    await containers.ensure(BOB, BOB_OWN);
    for (const user of [ALICE, BOB]) remember(dataDir, user);
    const moved = folder(dataDir);
    fs.rmSync(path.join(moved, 'homes', BOB), { recursive: true });

    const next = build({ dataDir: moved });
    await next.start();
    expect(log.some((line) => line.startsWith('WARN 1 user(s) have their storage in another folder'))).toBe(true);
    expect(await next.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });

    expect(await code(next.ensure(BOB, BOB_OWN))).toBe('storage_moved');
    expect(docker.containers.has(BOB)).toBe(false);
    expect(docker.volumes.get(BOB)?.device).toBe(path.join(dataDir, 'homes', BOB));
    expect(log.some((line) => line.includes(`"docker volume rm ${BOB}"`))).toBe(true);
    // An empty folder, as a copy leaves it that was not allowed to read the old one, is no better.
    fs.mkdirSync(path.join(moved, 'homes', BOB));
    expect(await code(next.ensure(BOB, BOB_OWN))).toBe('storage_moved');

    // Both ways out that the message names.
    fs.cpSync(path.join(dataDir, 'homes', BOB), path.join(moved, 'homes', BOB), { recursive: true });
    expect(await next.ensure(BOB, BOB_OWN)).toEqual({ created: false });
    expect(docker.volumes.get(BOB)?.device).toBe(path.join(moved, 'homes', BOB));
    // A user who has never been here is no reason for doubt.
    expect(await next.ensure(CAROL, CAROL_OWN)).toEqual({ created: true });
  });

  it('regression: does not start on a new folder that nothing was copied to', async () => {
    const { docker, containers, build, dataDir, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    withoutIds(docker, dataDir);
    const empty = folder();
    const before = worldOf(docker, empty);

    // The same settings but for the folder: it is the same install, and still not one to start.
    expect(await code(build({ dataDir: empty }).start())).toBe('other_install');
    expect(worldOf(docker, empty)).toEqual(before);
    expect(log.at(-1)).toContain(path.join(dataDir, 'homes', ALICE));
  });

  it('knows the same folder again by another path', async () => {
    const { docker, containers, build, dataDir } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const link = `${dataDir}-link`;
    fs.symlinkSync(dataDir, link);
    made.push(link);
    const alice = docker.containers.get(ALICE);

    const next = build({ dataDir: link });
    await next.start();
    expect(next.running()).toEqual([ALICE]);
    expect(docker.containers.get(ALICE)).toBe(alice);
  });

  /** What a link to another place, or a folder that was moved away and put back from a copy, comes down to: the same path is another folder. */
  function exchange(dataDir: string, container: string, how: 'copied' | 'empty' | 'gone'): string {
    const home = path.join(dataDir, 'homes', container);
    const aside = `${home}.before`;
    fs.renameSync(home, aside);
    if (how === 'copied') fs.cpSync(aside, home, { recursive: true });
    if (how === 'empty') fs.mkdirSync(home);
    return home;
  }

  it.each([['that noted it', false], ['of a version that did not note it', true]])('regression: does not take over a container %s whose folder was exchanged under the same path', async (_what, old) => {
    const { docker, containers, build, dataDir, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    await containers.ensure(BOB, BOB_OWN);
    if (old) without(docker, 'bugfinder.home', 'bugfinder.storage');
    const bob = docker.containers.get(BOB);
    const home = exchange(dataDir, ALICE, 'copied');

    const next = build();
    await next.start();
    expect(next.running()).toEqual([BOB]);
    expect(docker.containers.get(BOB)).toBe(bob);
    expect(docker.containers.has(ALICE)).toBe(false);
    expect(log.some((line) => line.includes(`container ${ALICE} is stopped: the folder it uses is not the one that is at ${home} now`))).toBe(true);
    // Bob's is looked at again before each question, also when it was asked itself where it is.
    await next.ensure(BOB, BOB_OWN);
    expect(docker.containers.get(BOB)).toBe(bob);
  });

  it('regression: gives no question to a container whose folder was exchanged while it runs', async () => {
    const { docker, containers, dataDir } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const before = docker.containers.get(ALICE);
    const home = exchange(dataDir, ALICE, 'copied');
    expect(await code(containers.readStats(ALICE, [ALICE_OWN]))).toBe('read_failed'); // nor is the old one shown as what there is
    expect(await containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
    expect(docker.containers.get(ALICE)).not.toBe(before);
    const now = fs.statSync(home, { bigint: true });
    expect(docker.containers.get(ALICE)?.mounted).toBe(`${now.dev}:${now.ino}`);
  });

  it.each(['empty', 'gone'] as const)('regression: starts nobody with an empty memory when the folder is %s', async (how) => {
    const { docker, containers, dataDir, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const home = exchange(dataDir, ALICE, how);
    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('storage_moved');
    expect(docker.containers.has(ALICE)).toBe(false);
    expect(log.some((line) => line.includes(`was in ${home}, and there is nothing there now`))).toBe(true);
    // Both ways out that the message names.
    fs.rmSync(home, { recursive: true, force: true });
    fs.renameSync(`${home}.before`, home);
    expect(await containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
    fs.rmSync(home, { recursive: true });
    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('storage_moved');
    docker.volumes.delete(ALICE);
    await containers.ensure(ALICE, ALICE_OWN);
    expect(docker.containers.get(ALICE)?.running).toBe(true);
  });

  it('tries again with an empty folder that no agent was set up in yet', async () => {
    const { docker, containers, dataDir } = setup();
    await containers.start();
    docker.images.delete('bugfinder-agent:test');
    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('start_failed');
    expect(fs.readdirSync(path.join(dataDir, 'homes', ALICE))).toEqual([]);
    docker.images.add('bugfinder-agent:test');
    expect(await containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: true });
  });

  it('starts nothing when Docker does not say where the storage is', async () => {
    const { docker, containers } = setup();
    await containers.start();
    const real = docker.run;
    docker.run = async (args, options) => (args.slice(0, 2).join(' ') === 'volume inspect' ? { code: 124, stdout: '', stderr: '' } : real(args, options));
    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('docker_unavailable');
    expect(docker.volumes.has(ALICE)).toBe(false);
    expect(docker.containers.has(ALICE)).toBe(false);
  });
});

describe('container manager: two installs on one Docker', () => {
  const SECOND = { doorPort: DOOR_PORT + 1, keySecret: 'z'.repeat(48), modelBaseUrl: 'http://elsewhere.internal/v1' };

  it('regression: keeps everything of a named install apart, even for the same user', async () => {
    const { docker, containers, build } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const first = [docker.containers.get(DOOR), docker.containers.get(ALICE)];

    const dataDir = folder();
    const other = build({ ...SECOND, instance: 'staging', dataDir });
    await other.start();
    expect(await other.ensure(ALICE, ALICE_OWN)).toEqual({ created: true });

    // By the name in requests outside, by a name of its own in Docker.
    expect(other.running()).toEqual([ALICE]);
    expect([...docker.containers.keys()].sort()).toEqual([DOOR, ALICE, 'staging-door', `staging-${ALICE}`].sort());
    expect([...docker.networks.keys()].sort()).toEqual([DOOR, `${ALICE}-net`, 'staging-door', `staging-${ALICE}-net`].sort());
    expect(docker.volumes.get(`staging-${ALICE}`)?.device).toBe(path.join(dataDir, 'homes', ALICE));
    const started = docker.containers.get(`staging-${ALICE}`);
    expect(started?.args).toContain(`staging-${ALICE}:/data`);
    expect(started?.args).toContain(`--network-alias=${ALICE}`);
    expect(started?.env.API_SERVER_KEY).toBe(containerKeyFor(SECOND.keySecret, ALICE));
    const bridges = [docker.networks.get(`${ALICE}-net`)?.bridge, docker.networks.get(`staging-${ALICE}-net`)?.bridge];
    expect(new Set(bridges).size).toBe(2);
    for (const bridge of bridges) expect(bridge).toMatch(/^bfu[0-9a-f]{12}$/);

    // A read for the stats page looks at its own storage, too.
    await other.sweep();
    docker.containers.delete(`staging-${ALICE}`);
    const later = build({ ...SECOND, instance: 'staging', dataDir });
    await later.start();
    await later.readStats(ALICE, [ALICE_OWN]).catch(() => undefined);
    expect(docker.commands.at(-1)).toContain(`--volume staging-${ALICE}:/data:ro`);

    // Changed settings of the one replace its own door and nothing of the other.
    await build({ ...SECOND, instance: 'staging', dataDir, modelBaseUrl: 'http://changed.internal/v1' }).start();
    expect(docker.containers.get('staging-door')?.env.DOOR_MODEL_BASE_URL).toBe('http://changed.internal/v1');
    expect([docker.containers.get(DOOR), docker.containers.get(ALICE)]).toEqual(first);
    expect(first.map((c) => c?.running)).toEqual([true, true]);
  });

  it.each([
    ['that carries its id', false, true],
    ['from a version without ids', true, true],
    ['from a version without ids that nobody has asked anything yet', true, false],
  ])('regression: under the same name, touches nothing of an install %s', async (_what, old, asked) => {
    const { docker, containers, build, dataDir, log } = setup();
    await containers.start();
    if (asked) await containers.ensure(ALICE, ALICE_OWN);
    if (old) withoutIds(docker, dataDir);
    const empty = folder();
    const before = worldOf(docker, empty);

    expect(await code(build({ ...SECOND, dataDir: empty }).start())).toBe('other_install');

    expect(worldOf(docker, empty)).toEqual(before);
    expect(log.at(-1)).toContain('AGENT_INSTANCE');
  });

  it('regression: does not start its door again over one that another install has put there', async () => {
    const { docker, containers } = setup();
    await containers.start();
    const door = docker.containers.get(DOOR)!;
    door.running = false;
    door.labels['bugfinder.install'] = 'f'.repeat(32);
    expect(await code(containers.ensure(ALICE, ALICE_OWN))).toBe('other_install');
    expect(docker.containers.get(DOOR)).toBe(door);
  });

  it('takes over what a version without ids left running, as it is', async () => {
    const { docker, containers, build, dataDir } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    withoutIds(docker, dataDir);
    const before = [docker.containers.get(DOOR), docker.containers.get(ALICE)];

    const next = build();
    await next.start();
    expect([docker.containers.get(DOOR), docker.containers.get(ALICE)]).toEqual(before);
    expect(next.running()).toEqual([ALICE]);
    expect(idIn(dataDir)).toMatch(/^[0-9a-f]{32}$/);
    expect(fs.statSync(path.join(dataDir, 'install-id')).mode & 0o077).toBe(0);

    // Also when a setting changed with the update: its users' storage is in this folder.
    const changed = build({ modelBaseUrl: 'http://changed.internal/v1' });
    await changed.start();
    expect(docker.containers.get(DOOR)?.labels['bugfinder.install']).toBe(idIn(dataDir));
  });

  it.each([['with ids', false], ['without ids', true]])('starts after an update that removed the door and the containers of a version %s', async (_what, old) => {
    const { docker, containers, build, dataDir } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    if (old) withoutIds(docker, dataDir);
    for (const name of [DOOR, ALICE]) {
      docker.containers.get(name)?.networks.clear();
      docker.containers.delete(name);
    }
    docker.imageIds.set('bugfinder-door:test', 'sha256:new');

    const next = build();
    await next.start();
    expect(docker.containers.get(DOOR)).toMatchObject({ running: true, imageId: 'sha256:new' });
    expect(docker.networks.has(`${ALICE}-net`)).toBe(false);
    expect(await next.health()).toMatchObject({ ok: true, doorImage: 'sha256:new' });
    expect(await next.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
  });

  it('finds its id again when the storage was put back without it, but not in an empty place', async () => {
    const { docker, containers, build, dataDir } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const id = idIn(dataDir);
    fs.rmSync(path.join(dataDir, 'install-id'));
    await build().start();
    expect(idIn(dataDir)).toBe(id);

    // The place of a drive that is not mounted: there, and empty.
    fs.renameSync(dataDir, `${dataDir}.drive`);
    made.push(`${dataDir}.drive`);
    fs.mkdirSync(dataDir);
    expect(await code(build().start())).toBe('other_install');
    expect(fs.readdirSync(dataDir)).toEqual([]);
    expect(docker.containers.get(ALICE)?.running).toBe(true);
  });

  it('regression: lets only one of two that start at the same moment have the name', async () => {
    const { docker, settings, dataDir, build } = setup();
    const second = folder();
    const starts = [build(), build({ ...SECOND, dataDir: second })].map((one) => code(one.start()));
    const ended = await Promise.all(starts);
    expect([...ended].sort()).toEqual(['no error', 'other_install']);
    const [winner, loser] = ended[0] === 'no error' ? [dataDir, second] : [second, dataDir];
    expect(fs.readdirSync(loser)).toEqual([]);
    const id = idIn(winner);
    for (const all of [docker.containers, docker.networks, docker.volumes]) for (const { labels } of all.values()) expect(labels['bugfinder.install']).toBe(id);
    expect([...docker.containers.keys()]).toEqual([DOOR]);
    expect(docker.containers.get(DOOR)?.args).toContain(`127.0.0.1:${winner === dataDir ? settings.doorPort : SECOND.doorPort}:8080`);
    // It goes on being refused, and the other goes on.
    expect(await code(build(winner === dataDir ? { ...SECOND, dataDir: second } : {}).start())).toBe('other_install');
    expect(await code(build(winner === dataDir ? {} : { ...SECOND, dataDir: second }).start())).toBe('no error');
  });

  it('gives the name back when another install without the claim has made something meanwhile', async () => {
    const { docker, containers, build, dataDir } = setup();
    await containers.start();
    const theirs = docker.containers.get(DOOR)!;
    docker.containers.clear();
    docker.networks.clear();
    docker.volumes.clear();
    const second = folder();
    const real = docker.run;
    docker.run = async (args, options) => {
      if (args.at(-1) === CLAIM && args[1] === 'create') docker.containers.set(DOOR, theirs);
      return real(args, options);
    };
    expect(await code(build({ ...SECOND, dataDir: second }).start())).toBe('other_install');
    expect(docker.containers.get(DOOR)).toBe(theirs);
    expect(theirs.running).toBe(true);
    expect([docker.volumes.size, docker.networks.size, fs.readdirSync(second)]).toEqual([0, 0, []]);
    await build().start();
    expect(docker.volumes.get(CLAIM)?.labels['bugfinder.install']).toBe(idIn(dataDir));
  });

  it('claims the name for the folder the storage was moved to, and not while the one before is in use', async () => {
    const { docker, containers, build, dataDir } = setup();
    await containers.start();
    expect(docker.volumes.get(CLAIM)?.labels['bugfinder.storage']).toBe(fs.realpathSync(dataDir));
    const moved = folder(dataDir);
    // Nobody has asked anything yet, so no volume says where the storage was.
    fs.writeFileSync(path.join(dataDir, 'manager.lock'), JSON.stringify({ pid: process.ppid, token: 'a'.repeat(32), bootId: null, procStart: null, startedAt: '' }));
    const before = worldOf(docker, moved);
    expect(await code(build({ dataDir: moved }).start())).toBe('other_install');
    expect(worldOf(docker, moved)).toEqual(before);

    fs.rmSync(path.join(dataDir, 'manager.lock'));
    await build({ dataDir: moved }).start();
    expect(docker.volumes.get(CLAIM)?.labels).toMatchObject({ 'bugfinder.install': idIn(dataDir), 'bugfinder.storage': fs.realpathSync(moved) });
  });

  it('starts again after a first start that ended before it had written its id', async () => {
    const { docker, build, dataDir } = setup();
    const real = docker.run;
    docker.run = async (args, options) => {
      const result = await real(args, options);
      if (args.at(-1) === CLAIM && args[1] === 'create') throw new Error('killed');
      return result;
    };
    await build().start().catch(() => undefined);
    docker.run = real;
    expect(fs.readdirSync(dataDir)).toEqual([]);
    await build().start();
    expect(idIn(dataDir)).toBe(docker.volumes.get(CLAIM)?.labels['bugfinder.install']);
  });

  describe('and storage that was put back without its id, with the users\' volumes gone from Docker', () => {
    async function restored(old: boolean) {
      const world = setup();
      await world.containers.start();
      await world.containers.ensure(ALICE, ALICE_OWN);
      remember(world.dataDir, ALICE);
      const id = idIn(world.dataDir);
      world.docker.containers.get(ALICE)?.networks.clear();
      world.docker.containers.delete(ALICE);
      world.docker.volumes.clear();
      if (old) without(world.docker, 'bugfinder.storage');
      fs.rmSync(path.join(world.dataDir, 'install-id'));
      return { ...world, id };
    }

    it('regression: finds its id again by the folder that the door was made for', async () => {
      const { docker, build, dataDir, id } = await restored(false);
      const door = docker.containers.get(DOOR);
      const next = build();
      await next.start();
      expect(idIn(dataDir)).toBe(id);
      expect(docker.containers.get(DOOR)).toBe(door);
      expect(docker.volumes.get(CLAIM)?.labels['bugfinder.install']).toBe(id);
      expect(await next.ensure(ALICE, ALICE_OWN)).toMatchObject({ created: false });
    });

    const confirm = (dataDir: string, id: string) => fs.writeFileSync(path.join(dataDir, 'install-id.confirm'), `${id}\n`);
    const noted = (dataDir: string) => fs.readFileSync(path.join(dataDir, 'install-id.log'), 'utf8').trim().split('\n');

    it('regression: does not take a folder for its own by nothing but a door with its settings', async () => {
      const { docker, build, dataDir, id, log } = await restored(true);
      // Another install's backup: files of its users, and no id either.
      const wrong = folder();
      const theirs = path.join(wrong, 'homes', `bfu-${'d'.repeat(24)}`);
      fs.mkdirSync(theirs, { recursive: true });
      fs.writeFileSync(path.join(theirs, 'hermes'), 'of another install');
      for (const dir of [wrong, dataDir]) {
        const before = worldOf(docker, dir);
        expect(await code(build({ dataDir: dir }).start())).toBe('other_install');
        // Neither the id in the folder nor the claim to the name in Docker.
        expect(worldOf(docker, dir)).toEqual(before);
        expect(before.folder).not.toContain('install-id');
        expect(docker.volumes.has(CLAIM)).toBe(false);
        expect(log.at(-1)).toContain(`carries the id ${id}. Its agent door was started with this install's settings and secret. Nothing says which storage folder it was made for. The folder has files of 1 user(s), in ${path.join(dir, 'homes')}.`);
        expect(log.at(-1)).toContain(`echo ${id} > '${path.join(dir, 'install-id.confirm')}'`);
      }
    });

    it('goes on with it once the operator has confirmed it, and keeps a note of that', async () => {
      const { docker, build, dataDir, id, log, time } = await restored(true);
      const door = docker.containers.get(DOOR);
      confirm(dataDir, id);
      const at = new Date(time.t).toISOString();
      const next = build();
      await next.start();
      expect(idIn(dataDir)).toBe(id);
      expect(docker.containers.get(DOOR)).toBe(door);
      expect(docker.volumes.get(CLAIM)?.labels).toMatchObject({ 'bugfinder.install': id, 'bugfinder.storage': fs.realpathSync(dataDir) });
      expect(await next.ensure(ALICE, ALICE_OWN)).toMatchObject({ created: false });
      expect(fs.readFileSync(path.join(dataDir, 'homes', ALICE, 'hermes'), 'utf8')).toBe('kept');
      const note = `${at} The operator confirmed that this folder is the storage of the install ${id} ("bugfinder"). Its agent door was started with this install's settings and secret. Nothing says which storage folder it was made for. The folder had files of 1 user(s), and 0 storage volume(s) of users were in Docker.`;
      expect(noted(dataDir)).toEqual([note]);
      expect(fs.statSync(path.join(dataDir, 'install-id.log')).mode & 0o077).toBe(0);
      expect(log.filter((line) => line.startsWith('WARN') && line.includes(`the operator confirmed that it belongs to the install ${id}`))).toHaveLength(1);

      // It counted once, and the note stays.
      expect(fs.existsSync(path.join(dataDir, 'install-id.confirm'))).toBe(false);
      await build().start();
      expect(noted(dataDir)).toEqual([note]);
    });

    it('has the note on the disk before it changes anything', async () => {
      const { docker, build, dataDir, id } = await restored(true);
      confirm(dataDir, id);
      const real = docker.run;
      const seen: string[] = [];
      docker.run = async (args, options) => {
        if (args[0] === 'volume' && args[1] === 'create') seen.push(...noted(dataDir), String(fs.existsSync(path.join(dataDir, 'install-id'))));
        return real(args, options);
      };
      await build().start();
      expect(seen.slice(0, 2)).toEqual([expect.stringContaining(id), 'false']);
    });

    // The first note makes the file, and only the sync of the folder keeps its name through a power failure.
    it.each([
      ['fails', 'EIO', 'EIO'],
      ['is not possible on its file system', 'EINVAL', 'cannot be noted for certain'],
    ])('regression: changes nothing in Docker, and takes no id, when the sync of the folder %s', async (_name, errno, said) => {
      const { docker, build, dataDir, id } = await restored(true);
      confirm(dataDir, id);
      const claims = () => [docker.volumes.has(CLAIM), fs.existsSync(path.join(dataDir, 'install-id')), fs.existsSync(path.join(dataDir, 'install-id.confirm'))];
      const sync = fs.fsyncSync;
      const seen: string[] = [];
      const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        const isFolder = fs.fstatSync(fd).isDirectory();
        seen.push(isFolder ? 'folder' : 'file');
        if (isFolder) throw Object.assign(new Error(`${errno}: fsync`), { code: errno });
        sync(fd);
      });
      try {
        expect(await code(build().start())).toContain(said);
      } finally {
        spy.mockRestore();
      }
      expect(seen).toEqual(['file', 'folder']);
      expect(claims()).toEqual([false, false, true]);
      // Asked again, and taken, once it can be noted.
      await build().start();
      expect(claims()).toEqual([true, true, false]);
      expect(noted(dataDir).at(-1)).toContain(`The operator confirmed that this folder is the storage of the install ${id}`);
    });

    it('changes nothing when the note cannot be written', async () => {
      const { docker, build, dataDir, id } = await restored(true);
      confirm(dataDir, id);
      fs.mkdirSync(path.join(dataDir, 'install-id.log'));
      const before = worldOf(docker, dataDir);
      expect(await code(build().start())).toContain('EISDIR');
      expect(worldOf(docker, dataDir)).toEqual(before);
    });

    it('takes no other word for it', async () => {
      const { docker, build, dataDir, id, log } = await restored(true);
      for (const word of ['yes', 'f'.repeat(32), `${id}0`]) {
        confirm(dataDir, word);
        const before = worldOf(docker, dataDir);
        expect(await code(build().start())).toBe('other_install');
        expect(worldOf(docker, dataDir)).toEqual(before);
      }
      confirm(dataDir, 'f'.repeat(32));
      await build().start().catch(() => undefined);
      expect(log.at(-1)).toContain('The id in install-id.confirm is another one');
    });

    it('does not let a confirmation outweigh an id of the folder, or storage that is elsewhere', async () => {
      const { docker, containers, build, dataDir, log } = setup();
      await containers.start();
      await containers.ensure(ALICE, ALICE_OWN);
      remember(dataDir, ALICE);
      const id = idIn(dataDir);
      const own = folder();
      fs.writeFileSync(path.join(own, 'install-id'), `${'e'.repeat(32)}\n`);
      const empty = folder();
      for (const dir of [own, empty]) {
        confirm(dir, id);
        const before = worldOf(docker, dir);
        expect(await code(build({ dataDir: dir }).start())).toBe('other_install');
        expect(worldOf(docker, dir)).toEqual(before);
      }
      expect(log.at(-1)).toContain('its storage is in other folders');
    });

    it('does not note a confirmation that was not needed', async () => {
      const { build, dataDir, id } = await restored(false);
      confirm(dataDir, id);
      await build().start();
      expect(idIn(dataDir)).toBe(id);
      expect(fs.readdirSync(dataDir).filter((name) => name.startsWith('install-id'))).toEqual(['install-id']);
    });

    it.each([
      ['the door has another secret', { keySecret: 'n'.repeat(48) }, false, "other settings than this install's"],
      ['there is nothing of any user in the folder', {}, true, 'no files of any user'],
    ])('says how to confirm it when %s, and starts then', async (_what, changed, emptied, said) => {
      const { docker, build, dataDir, id, log } = await restored(true);
      const home = path.join(dataDir, 'homes', ALICE);
      if (emptied) for (const kept of fs.readdirSync(home)) fs.rmSync(path.join(home, kept), { recursive: true });
      const before = worldOf(docker, dataDir);
      expect(await code(build(changed).start())).toBe('other_install');
      expect(worldOf(docker, dataDir)).toEqual(before);
      expect(log.at(-1)).toContain(`echo ${id} > '${path.join(dataDir, 'install-id.confirm')}'`);
      expect(log.at(-1)).toContain(said);

      confirm(dataDir, id);
      const next = build(changed);
      await next.start();
      expect(await next.ensure(ALICE, ALICE_OWN)).toMatchObject({ created: false });
      expect(noted(dataDir)).toEqual([expect.stringContaining(id)]);
    });

    it('does not take what was made for another folder for its own', async () => {
      const { docker, build, dataDir, log } = await restored(false);
      const other = folder(dataDir);
      const before = worldOf(docker, other);
      expect(await code(build({ dataDir: other }).start())).toBe('other_install');
      expect(worldOf(docker, other)).toEqual(before);
      expect(log.at(-1)).toContain(`It was made for the storage folder ${fs.realpathSync(dataDir)}.`);
    });
  });

  it('does not take over from the install it was copied from while that one runs', async () => {
    const { docker, containers, build, dataDir, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    remember(dataDir, ALICE);
    const copy = folder(dataDir);
    const before = worldOf(docker, copy);
    // Any process that is not this one and runs: the one that started the tests.
    fs.writeFileSync(path.join(dataDir, 'manager.lock'), JSON.stringify({ pid: process.ppid, token: 'a'.repeat(32), bootId: null, procStart: null, startedAt: '' }));

    expect(await code(build({ dataDir: copy }).start())).toBe('other_install');
    expect(worldOf(docker, copy)).toEqual(before);
    expect(log.at(-1)).toContain('another agent manager still runs');

    fs.rmSync(path.join(dataDir, 'manager.lock'));
    await build({ dataDir: copy }).start();
  });
});

describe('container manager: the image of the door', () => {
  const rebuild = (docker: FakeDocker) => docker.imageIds.set('bugfinder-door:test', 'sha256:rebuilt');

  it('regression: replaces the door at the next start when its image was built again under the same tag', async () => {
    const { docker, containers, build, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    expect(await containers.health()).toMatchObject({ ok: true, doorImage: 'sha256:abc' });
    rebuild(docker);

    const next = build();
    await next.start();
    expect(docker.containers.get(DOOR)?.imageId).toBe('sha256:rebuilt');
    expect(await next.health()).toMatchObject({ ok: true, doorImage: 'sha256:rebuilt' });
    expect(log.some((line) => line.includes('was built again since the agent door was started'))).toBe(true);
    // As for changed settings: a new door knows none of the users' networks.
    expect(docker.containers.has(ALICE)).toBe(false);
    expect(docker.volumes.has(ALICE)).toBe(true);
    const door = docker.containers.get(DOOR);
    await build().start();
    expect(docker.containers.get(DOOR)).toBe(door);
  });

  it('keeps a door that fits otherwise when its image cannot be looked up', async () => {
    const { docker, containers, build, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const door = docker.containers.get(DOOR);
    docker.images.delete('bugfinder-door:test');

    const next = build();
    await next.start();
    expect(docker.containers.get(DOOR)).toBe(door);
    expect(next.running()).toEqual([ALICE]);
    expect(log.some((line) => line.startsWith('WARN the image bugfinder-door:test could not be looked up'))).toBe(true);
  });

  /** A manager that could not look the image up at its start, with the door made from an older one, and Docker answering again. */
  async function lookedUpLate() {
    const world = setup();
    await world.containers.start();
    await world.containers.ensure(ALICE, ALICE_OWN);
    docker(world).images.delete('bugfinder-door:test');
    const next = world.build();
    await next.start();
    docker(world).images.add('bugfinder-door:test');
    rebuild(docker(world));
    return { ...world, next, old: docker(world).containers.get(DOOR) };
  }
  const docker = (world: { docker: FakeDocker }) => world.docker;

  it('regression: says that the door is old and not that all is well, and replaces it once nobody is answered', async () => {
    const { docker, next, old, time, log } = await lookedUpLate();
    expect(await next.health()).toEqual({ ok: false, problem: expect.stringContaining('runs on an older image than bugfinder-door:test is now'), doorImage: 'sha256:abc' });
    docker.asked.set(ALICE, time.t);
    await next.sweep();
    expect(docker.containers.get(DOOR)).toBe(old);
    expect(docker.containers.get(ALICE)?.running).toBe(true);

    time.t += QUIET_MS;
    await next.sweep();
    expect(docker.containers.get(DOOR)?.imageId).toBe('sha256:rebuilt');
    expect(await next.health()).toEqual({ ok: true, problem: null, doorImage: 'sha256:rebuilt' });
    expect(log.filter((line) => line.includes('the door is replaced'))).toHaveLength(1);
    expect(await next.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
  });

  it('regression: compares the image before the next question, without waiting for somebody to look', async () => {
    const { docker, next, time } = await lookedUpLate();
    time.t += QUIET_MS;
    expect(await next.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
    expect(docker.containers.get(DOOR)?.imageId).toBe('sha256:rebuilt');
    expect(docker.containers.get(ALICE)?.running).toBe(true);
    // Settled: it is not looked up for every question from here on.
    docker.commands.length = 0;
    await next.ensure(ALICE, ALICE_OWN);
    expect(docker.commands.filter((command) => command.startsWith('image inspect'))).toEqual([]);
  });

  it('regression: is ready right after its start, on the new image, when an answer has only just ended', async () => {
    const { docker, containers, build, time } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    rebuild(docker);
    // The site stopped an answer when it was stopped itself, a moment before this manager starts.
    docker.asked.set(ALICE, time.t);
    const before = time.t;
    const next = build();
    await next.start();
    expect(await next.health()).toEqual({ ok: true, problem: null, doorImage: 'sha256:rebuilt' });
    expect(time.t - before).toBeLessThanOrEqual(QUIET_MS + 1000);
  });

  it('regression: does not go on saying what was seen of the door before', async () => {
    const { docker, containers, build, time } = setup();
    await containers.start();
    rebuild(docker);
    const run: DockerRun = async (args, extra) => {
      // Somebody asks for the health while the door is being replaced.
      if (args[0] === 'run' && args.includes(DOOR)) expect((await asked.health()).ok).toBe(false);
      return docker.run(args, extra);
    };
    const asked = build({}, { run });
    expect((await asked.health()).ok).toBe(false);
    time.t += QUIET_MS;
    await asked.sweep();
    expect(await asked.health()).toEqual({ ok: true, problem: null, doorImage: 'sha256:rebuilt' });
  });

  it('does not end an answer in progress at its start for a newer image either', async () => {
    const { docker, containers, build, time } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    rebuild(docker);
    docker.asked.set(ALICE, time.t);
    // Whoever waits for an answer goes on asking for it.
    const next = build({}, { sleep: async (ms) => void docker.asked.set(ALICE, (time.t += ms)) });
    await next.start();
    expect(next.running()).toEqual([ALICE]);
    expect((await next.health()).ok).toBe(false);
    time.t += QUIET_MS;
    await next.sweep();
    expect(docker.containers.get(DOOR)?.imageId).toBe('sha256:rebuilt');
    expect((await next.health()).ok).toBe(true);
  });

  it('does not end what is under way for a newer door when the old one only missed some checks', async () => {
    const { docker, containers } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const door = docker.containers.get(DOOR);
    rebuild(docker);
    let misses = 3;
    const realFetch = docker.fetch;
    docker.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/_door/health') && misses-- > 0) throw new TypeError('fetch failed');
      return realFetch(input, init);
    }) as typeof fetch;

    await containers.ensure(BOB, BOB_OWN);
    expect(docker.containers.get(DOOR)).toBe(door);
    expect(containers.running()).toEqual([ALICE, BOB].sort());
  });
});

describe('container manager: health', () => {
  it('is ok when Docker, both images and the door are there, and starts nothing to find out', async () => {
    const { docker, containers } = setup();
    await containers.start();
    const before = docker.containers.size;
    expect(await containers.health()).toEqual({ ok: true, problem: null, doorImage: 'sha256:abc' });
    expect(docker.containers.size).toBe(before);
  });

  it('names the image that is not built', async () => {
    const { docker, containers } = setup();
    await containers.start();
    docker.images.delete('bugfinder-agent:test');
    expect(await containers.health()).toEqual({ ok: false, problem: 'the image bugfinder-agent:test is not built on this machine' });
  });

  it('says when the door or Docker does not answer, and asks again only after a while', async () => {
    const { docker, containers, time } = setup();
    await containers.start();
    docker.containers.get('bugfinder-door')!.running = false;
    expect(await containers.health()).toEqual({ ok: false, problem: 'the agent door does not answer' });

    docker.containers.get('bugfinder-door')!.running = true;
    expect((await containers.health()).ok).toBe(false); // the answer of a moment ago
    time.t += 10_001;
    expect((await containers.health()).ok).toBe(true);

    docker.up = false;
    time.t += 10_001;
    expect(await containers.health()).toEqual({ ok: false, problem: 'Docker does not answer' });
  });
});

describe('container manager: bringing memory along', () => {
  it('hands the files to the container on standard input, never as arguments', async () => {
    const { docker, containers } = setup();
    await containers.start();
    const files = { 'MEMORY.md': 'The shop keeps sessions in cookies.\n', 'USER.md': 'Prefers short answers.\n' };

    expect(await containers.importMemory(ALICE, ALICE_SHOP, files)).toEqual({ written: ['MEMORY.md', 'USER.md'] });

    expect(docker.memory.get(`${ALICE}/${ALICE_SHOP}`)).toEqual(files);
    const call = docker.calls.find((c) => c.args.join(' ').includes('import_memory.py'));
    expect(call?.args).toEqual(['exec', '--interactive', ALICE, 'timeout', '--signal=KILL', '60', 'python', '-I', '/opt/bugfinder/bin/import_memory.py', ALICE_SHOP]);
    expect(JSON.parse(call?.input ?? '')).toEqual(files);
    for (const command of docker.commands) expect(command).not.toContain('cookies');
    expect(containers.isSetUp(ALICE, ALICE_SHOP)).toBe(true);
  });

  it('never writes over memory an agent already has in its container', async () => {
    const { docker, containers } = setup();
    await containers.start();
    await containers.importMemory(ALICE, ALICE_SHOP, { 'MEMORY.md': 'first' });
    expect(await code(containers.importMemory(ALICE, ALICE_SHOP, { 'MEMORY.md': 'second' }))).toBe('has_memory');
    expect(docker.memory.get(`${ALICE}/${ALICE_SHOP}`)).toEqual({ 'MEMORY.md': 'first' });
  });

  it('regression: tells a finished import from one that is cut off, and from memory that is in the way', async () => {
    const { docker, containers } = setup();
    await containers.start();
    const bring = () => containers.importMemory(ALICE, ALICE_SHOP, { 'MEMORY.md': 'old', 'USER.md': 'old' });
    const answers = (body: object, exit = 3) => (docker.importScript = () => ({ code: exit, stdout: `${JSON.stringify(body)}\n`, stderr: '' }));

    answers({ error: 'has_memory', state: 'already', version: 2 });
    expect(await bring()).toEqual({ written: [], already: true });
    // The script before that one said so of an empty file, too.
    answers({ error: 'has_memory', state: 'already' });
    expect(await code(bring())).toBe('has_memory');
    answers({ error: 'has_memory', state: 'unclear', unclear: ['USER.md'], version: 2 });
    expect(await code(bring())).toBe('memory_unclear');
    await code(containers.importMemory(ALICE, ALICE_SHOP, { 'MEMORY.md': 'old' }, { fillEmpty: true }));
    expect(docker.commands.at(-1)).toMatch(/import_memory\.py --fill-empty bf-[0-9a-f]{24}$/);
    answers({ error: 'has_memory', state: 'conflict' });
    expect(await code(bring())).toBe('memory_conflict');
    answers({ error: 'partial', written: ['MEMORY.md'], missing: ['USER.md'] });
    expect(await code(bring())).toBe('import_partial');
    answers({ error: 'write_failed' });
    expect(await code(bring())).toBe('import_failed');
    // An image from before these answers only says that there is memory: not that all of it came along.
    answers({ error: 'has_memory' });
    expect(await code(bring())).toBe('has_memory');
    // It was ended in the middle, or fell over: nobody knows how far it came.
    docker.importScript = () => ({ code: 137, stdout: '', stderr: '' });
    expect(await code(bring())).toBe('import_failed');
  });

  it('regression: asks the newer script when the image was built again since the container was started', async () => {
    const { docker, containers } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_SHOP);
    // What the scripts of the two images say of the same storage.
    docker.importScript = () => {
      const newer = docker.containers.get(ALICE)?.imageId === 'sha256:newer';
      return newer ? { code: 0, stdout: '{"written": ["USER.md"]}\n', stderr: '' } : { code: 3, stdout: '{"error": "has_memory"}\n', stderr: '' };
    };
    const bring = () => containers.importMemory(ALICE, ALICE_SHOP, { 'MEMORY.md': 'old', 'USER.md': 'old' });

    // The image is still the one the container runs on: there is nothing better to ask.
    expect(await code(bring())).toBe('has_memory');
    expect(docker.commands.filter((command) => command.startsWith('stop'))).toEqual([]);

    docker.imageIds.set('bugfinder-agent:test', 'sha256:newer');
    expect(await bring()).toEqual({ written: ['USER.md'] });
    expect(containers.running()).toEqual([ALICE]);
  });
});
