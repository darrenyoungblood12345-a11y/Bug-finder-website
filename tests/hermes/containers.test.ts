import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContainerError, createContainerProvisioner } from '../../src/hermes/containers.ts';
import type { ContainerSettings } from '../../src/hermes/containers.ts';
import { agentNameFor, containerKeyFor, containerModelTokenFor, doorAccessKeyFor, doorControlKeyFor, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { fakeDocker } from './fake-docker.ts';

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

function setup(overrides: Partial<ContainerSettings> = {}, options: { evictGraceMs?: number } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-containers-'));
  made.push(dataDir);
  const time = { t: 1_000_000 };
  const now = () => time.t;
  const docker = fakeDocker(DOOR_PORT, now);
  const settings: ContainerSettings = {
    instance: 'bftest',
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
  const build = (changed: Partial<ContainerSettings> = {}) =>
    createContainerProvisioner({
      settings: { ...settings, ...changed },
      run: (args, options) => docker.run(args, options),
      fetch: ((input: string | URL | Request, init?: RequestInit) => docker.fetch(input, init)) as typeof fetch,
      logger: { info: (m) => log.push(m), warn: (m) => log.push(`WARN ${m}`) },
      now,
      sleep: async (ms) => {
        time.t += ms;
      },
      sweepTimer: false,
      ...options,
    });
  return { docker, settings, dataDir, time, log, build, containers: build() };
}

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => 'no error',
    (error: unknown) => (error instanceof ContainerError ? error.code : `not a ContainerError: ${String(error)}`),
  );

describe('container manager: the agent door', () => {
  it('starts the door locked down, published on the loopback address only', async () => {
    const { docker, containers, log } = setup();
    await containers.start();

    const door = docker.containers.get('bftest-door');
    expect(door?.running).toBe(true);
    expect(door?.image).toBe('bugfinder-door:test');
    const args = door?.args.join(' ') ?? '';
    for (const flag of ['--read-only', '--cap-drop ALL', '--security-opt no-new-privileges', '--user 10001:10001', '--network bftest-door', `--publish 127.0.0.1:${DOOR_PORT}:8080`, '--pids-limit 128', '--memory 128m']) {
      expect(args).toContain(flag);
    }
    expect(args).not.toContain('--privileged');
    expect(args).not.toContain('docker.sock');
    expect(docker.networks.get('bftest-door')).toMatchObject({ internal: false, labels: { 'bugfinder.role': 'door-net', 'bugfinder.instance': 'bftest' } });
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
    expect(docker.containers.get('bftest-door')?.env).toEqual({ DOOR_MODEL_BASE_URL: 'http://models.internal:8000/v1', DOOR_MODEL_API_KEY: MODEL_KEY, DOOR_CONTROL_KEY: doorControlKeyFor(KEY_SECRET) });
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
    const doorBefore = docker.containers.get('bftest-door');

    const next = build();
    await next.start();

    expect(docker.containers.get('bftest-door')).toBe(doorBefore);
    expect(next.running()).toEqual([ALICE]);
    expect(docker.containers.has(BOB)).toBe(false);
    expect(docker.networks.has(`${BOB}-net`)).toBe(false);
    expect(log.some((line) => line.includes('took over 1 running user container'))).toBe(true);
  });

  it('replaces a door that was started with other settings, and clears what was behind it', async () => {
    const { docker, containers, build } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    const doorBefore = docker.containers.get('bftest-door');

    const next = build({ modelBaseUrl: 'http://other-models.internal:8000/v1' });
    await next.start();

    const door = docker.containers.get('bftest-door');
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
    expect(docker.containers.get('bftest-door')?.running).toBe(true);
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
    expect(docker.networks.get(`${ALICE}-net`)).toEqual({ internal: true, hostOnIt: false, ipv6: false, bridge: `bfu${ALICE.slice(4, 16)}`, labels: { 'bugfinder.role': 'agent-net', 'bugfinder.instance': 'bftest' } });
    expect(`bfu${ALICE.slice(4, 16)}`).toHaveLength(15); // as long as an interface name may be
    expect([...(container?.networks ?? [])]).toEqual([`${ALICE}-net`]);
    expect(docker.containers.get('bftest-door')?.networks.has(`${ALICE}-net`)).toBe(true);
    expect(docker.commands).toContain(`network connect --alias door ${ALICE}-net bftest-door`);

    expect(docker.volumes.get(ALICE)).toEqual({ device: path.join(dataDir, 'homes', ALICE), labels: { 'bugfinder.role': 'agent-data', 'bugfinder.instance': 'bftest' } });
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
      ['bftest-door', ALICE_OWN],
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
    docker.networks.set('bftest-door', { internal: false, hostOnIt: true, ipv6: false, bridge: null, labels: {} });
    const mine = { 'bugfinder.instance': 'bftest' };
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
    const doorBefore = docker.containers.get('bftest-door');
    docker.containers.get('bftest-door')!.running = false; // it crashed

    expect(await containers.ensure(BOB, BOB_OWN)).toEqual({ created: true });

    expect(docker.containers.get('bftest-door')).not.toBe(doorBefore);
    expect(docker.containers.get('bftest-door')?.running).toBe(true);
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
    expect(docker.containers.get('bftest-door')?.networks.has(`${ALICE}-net`)).toBe(false);
    expect(docker.volumes.has(ALICE)).toBe(true);
    expect(log.some((line) => line.includes(`container ${ALICE} stopped after 601 s without a question`))).toBe(true);

    // The next question starts it again, with what it had.
    expect(await containers.ensure(ALICE, ALICE_OWN)).toEqual({ created: false });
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

describe('container manager: health', () => {
  it('is ok when Docker, both images and the door are there, and starts nothing to find out', async () => {
    const { docker, containers } = setup();
    await containers.start();
    const before = docker.containers.size;
    expect(await containers.health()).toEqual({ ok: true, problem: null });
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
    docker.containers.get('bftest-door')!.running = false;
    expect(await containers.health()).toEqual({ ok: false, problem: 'the agent door does not answer' });

    docker.containers.get('bftest-door')!.running = true;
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

    answers({ error: 'has_memory', state: 'already' });
    expect(await bring()).toEqual({ written: [], already: true });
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
});
