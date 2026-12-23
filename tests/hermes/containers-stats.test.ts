import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContainerError, createContainerProvisioner } from '../../src/hermes/containers.ts';
import type { ContainerSettings, DockerRun } from '../../src/hermes/containers.ts';
import { agentNameFor, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { STATS_READ_MS } from '../../src/hermes/stats-read.ts';
import { READ_TIMEOUT_MS } from '../../src/stats/agent-host.ts';
import { fakeDocker } from './fake-docker.ts';

const DOOR_PORT = 18644;
const ALICE = userContainerNameFor('usr_alice');
const BOB = userContainerNameFor('usr_bob');
const ALICE_OWN = personalAgentNameFor('usr_alice');
const ALICE_SHOP = agentNameFor('usr_alice', 'prj_shop');
const BOB_OWN = personalAgentNameFor('usr_bob');
const READ_SCRIPT = '/opt/bugfinder/bin/read_stats.py';

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type Result = Awaited<ReturnType<DockerRun>>;
const printed = (body: unknown): Result => ({ code: 0, stdout: `${JSON.stringify(body)}\n`, stderr: '' });

/** The fake Docker of the container tests, with the read script in the agent image: it prints what the test's storage holds. */
function setup(overrides: Partial<ContainerSettings> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-containers-stats-'));
  made.push(dataDir);
  const time = { t: 1_000_000 };
  const now = () => time.t;
  const docker = fakeDocker(DOOR_PORT, now);
  /** What each user's storage holds, by container name. */
  const stored = new Map<string, { usedKb: number; memory: Record<string, string> }>();
  const reads: Array<{ how: 'inside' | 'beside'; container: string; args: string[]; timeoutMs: number }> = [];
  /** Commands that a test holds back until it lets them go on. */
  let held: ((args: string[]) => Promise<void> | undefined) | null = null;
  let script: ((container: string, names: string[]) => Result | Promise<Result>) | null = null;

  const answer = (container: string, names: string[]): Result | Promise<Result> => {
    if (script) return script(container, names);
    const holds = stored.get(container) ?? { usedKb: 0, memory: {} };
    const setUp = docker.profiles.get(container) ?? new Set<string>();
    const agents = Object.fromEntries(
      names.map((name) => [name, { set_up: setUp.has(name), memory: { 'MEMORY.md': holds.memory[name] !== undefined ? { text: holds.memory[name], truncated: false } : null, 'USER.md': null } }]),
    );
    return printed({ used_kb: holds.usedKb, at_least_kb: null, agents });
  };

  const run: DockerRun = async (args, options) => {
    await held?.(args);
    const at = args.indexOf(READ_SCRIPT);
    if (at === -1) return docker.run(args, options);
    docker.commands.push(args.join(' '));
    const names = args.slice(at + 1);
    if (args[0] === 'exec') {
      const container = args.find((arg) => arg.startsWith('bfu-')) as string;
      reads.push({ how: 'inside', container, args, timeoutMs: options.timeoutMs });
      if (!docker.containers.get(container)?.running) return { code: 1, stdout: '', stderr: `container ${container} is not running` };
      return answer(container, names);
    }
    const volume = (args[args.indexOf('--volume') + 1] ?? '').split(':')[0] as string;
    reads.push({ how: 'beside', container: volume, args, timeoutMs: options.timeoutMs });
    if (!docker.volumes.has(volume)) return { code: 125, stdout: '', stderr: `volume ${volume} not found` };
    return answer(volume, names);
  };

  const settings: ContainerSettings = {
    instance: 'bugfinder',
    dataDir,
    agentImage: 'bugfinder-agent:test',
    doorImage: 'bugfinder-door:test',
    doorPort: DOOR_PORT,
    modelBaseUrl: 'http://models.internal:8000/v1',
    modelApiKey: 'model-key-that-only-the-door-may-hold',
    modelName: 'test-model',
    contextTokens: 32_000,
    keySecret: 'k'.repeat(48),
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
  const containers = createContainerProvisioner({
    settings,
    run,
    fetch: docker.fetch,
    logger: { info: (m) => log.push(m), warn: (m) => log.push(`WARN ${m}`) },
    now,
    sleep: async (ms) => {
      time.t += ms;
    },
    sweepTimer: false,
  });
  /** A user whose container was stopped long ago: only the storage is there. */
  const stopped = (container: string) => {
    const home = path.join(dataDir, 'homes', container);
    fs.mkdirSync(home, { recursive: true });
    docker.volumes.set(container, { device: home, labels: {} });
  };
  return { docker, containers, stored, reads, time, log, dataDir, stopped, setScript: (s: typeof script) => (script = s), hold: (h: typeof held) => (held = h) };
}

/** Lets everything that can go on without the test go on. */
const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

/** The script of a user's read as something the test ends: which reads are under way, and `finish` for the oldest of them. */
function byHand() {
  const under: Array<{ container: string; end: (result: Result) => void }> = [];
  const script = (container: string) => new Promise<Result>((end) => under.push({ container, end }));
  const finish = async (usedKb: number) => {
    under.shift()!.end(printed({ used_kb: usedKb, at_least_kb: null, agents: {} }));
    await settle();
  };
  return { script, finish, under: () => under.map((read) => read.container) };
}

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => 'no error',
    (error: unknown) => (error instanceof ContainerError ? error.code : `not a ContainerError: ${String(error)}`),
  );

describe('container manager: reading for the stats page', () => {
  it('reads a running container from the inside, without starting or stopping anything', async () => {
    const { docker, containers, stored, reads } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    stored.set(ALICE, { usedKb: 1520, memory: { [ALICE_OWN]: 'likes short answers' } });
    const before = docker.commands.length;

    const answer = await containers.readStats(ALICE, [ALICE_OWN, ALICE_SHOP]);
    expect(answer).toEqual({
      read: {
        usedKb: 1520,
        complete: true,
        agents: [
          { name: ALICE_OWN, setUp: true, memory: { 'MEMORY.md': { text: 'likes short answers', truncated: false }, 'USER.md': null } },
          { name: ALICE_SHOP, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } },
        ],
      },
      measuredAt: 1_000_000,
      capMb: 3072,
    });
    // One command: the script, with a time limit inside the container and without the user's own Python packages.
    expect(docker.commands.slice(before)).toEqual([`exec --env STATS_SECONDS=9 ${ALICE} timeout --signal=KILL 9 python -I ${READ_SCRIPT} ${ALICE_OWN} ${ALICE_SHOP}`]);
    expect(reads.map((r) => r.how)).toEqual(['inside']);
    expect(containers.running()).toEqual([ALICE]);
  });

  it('reads a stopped container from a short-lived one that can only read, and never starts the user\'s own', async () => {
    const { docker, containers, stored, reads, time } = setup({ idleMs: 1000 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    stored.set(ALICE, { usedKb: 2048, memory: { [ALICE_OWN]: 'remembered' } });
    time.t += 5000;
    await containers.sweep();
    expect(containers.running()).toEqual([]);
    const before = docker.commands.length;

    const answer = await containers.readStats(ALICE, [ALICE_OWN]);
    expect(answer.read).toEqual({ usedKb: 2048, complete: true, agents: [{ name: ALICE_OWN, setUp: true, memory: { 'MEMORY.md': { text: 'remembered', truncated: false }, 'USER.md': null } }] });
    expect(containers.running()).toEqual([]);
    expect(docker.containers.has(ALICE)).toBe(false);

    const [, read] = docker.commands.slice(before);
    expect(docker.commands.slice(before)).toHaveLength(2);
    expect(docker.commands[before]).toBe(`volume inspect --format {{index .Options "device"}} ${ALICE}`);
    const args = reads[0]!.args;
    expect(read).toBe(args.join(' '));
    expect(args.slice(0, 2)).toEqual(['run', '--rm']);
    // Its storage read-only, no network, no root, no way to gain rights, and limits of its own.
    expect(args.join(' ')).toContain(`--volume ${ALICE}:/data:ro`);
    expect(args.join(' ')).toContain('--network none');
    for (const flag of ['--read-only', '--cap-drop', '--security-opt', '--memory', '--pids-limit', '--user']) expect(args, flag).toContain(flag);
    expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL');
    expect(args[args.indexOf('--security-opt') + 1]).toBe('no-new-privileges');
    expect(args[args.indexOf('--user') + 1]).toBe('10001:10001');
    // None of the user's container's keys, and no name to collide with the user's own container.
    expect(args.filter((_arg, i) => args[i - 1] === '--env')).toEqual(['STATS_SECONDS=9']);
    expect(docker.calls.every((call) => !call.args.includes(READ_SCRIPT))).toBe(true);
    expect(args).not.toContain('--name');
    expect(args).not.toContain('--publish');
    expect(args.slice(args.indexOf('bugfinder-agent:test'))).toEqual(['bugfinder-agent:test', '--signal=KILL', '9', 'python', '-I', READ_SCRIPT, ALICE_OWN]);
    expect(args[args.indexOf('--entrypoint') + 1]).toBe('timeout');
    // Not taken for a user's container by the manager's own bookkeeping.
    expect(args[args.indexOf('--label') + 1]).toBe('bugfinder.role=agent-read');
  });

  it('answers with nothing for a user who has no storage yet, and makes none', async () => {
    const { docker, containers, reads, dataDir } = setup();
    await containers.start();
    const answer = await containers.readStats(BOB, [BOB_OWN]);
    expect(answer.read).toEqual({ usedKb: 0, complete: true, agents: [{ name: BOB_OWN, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } }] });
    expect(answer.capMb).toBe(3072);
    expect(reads).toEqual([]);
    expect(docker.volumes.has(BOB)).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'homes', BOB))).toBe(false);
    expect(docker.commands.filter((c) => c.startsWith('run ') && c.includes(BOB))).toEqual([]);
  });

  it('says a user has nothing yet only when Docker said so and there is no folder either', async () => {
    const { docker, containers, reads, dataDir, log } = setup({ idleMs: 1000 });
    await containers.start();
    const home = (container: string) => path.join(dataDir, 'homes', container);
    const madeBefore = [...docker.volumes.keys()];

    // Docker does not answer: whether this user has storage is not known, with or without a folder.
    docker.up = false;
    expect(await code(containers.readStats(BOB, [BOB_OWN]))).toBe('docker_unavailable');
    fs.mkdirSync(home(ALICE));
    expect(await code(containers.readStats(ALICE, [ALICE_OWN]))).toBe('docker_unavailable');
    expect(log.at(-1)).toBe(`WARN the storage volume of ${ALICE} could not be looked up for the stats page (code 1): Cannot connect to the Docker daemon`);
    docker.up = true;

    // A folder without its volume, a volume that is another folder, and a volume whose folder is gone.
    expect(await code(containers.readStats(ALICE, [ALICE_OWN]))).toBe('read_failed');
    docker.volumes.set(ALICE, { device: '/elsewhere/homes/a', labels: {} });
    expect(await code(containers.readStats(ALICE, [ALICE_OWN]))).toBe('read_failed');
    docker.volumes.set(ALICE, { device: home(ALICE), labels: {} });
    fs.rmdirSync(home(ALICE));
    expect(await code(containers.readStats(ALICE, [ALICE_OWN]))).toBe('read_failed');
    expect(log.filter((line) => line.includes('do not match'))).toEqual(Array(3).fill(`WARN the storage folder and the storage volume of ${ALICE} do not match, so nothing was read for the stats page`));

    // Neither: a new user. Nothing was made or read for any of it.
    docker.volumes.delete(ALICE);
    expect((await containers.readStats(ALICE, [ALICE_OWN])).read).toMatchObject({ usedKb: 0, complete: true });
    expect(reads).toEqual([]);
    expect([...docker.volumes.keys()]).toEqual(madeBefore);
    expect(fs.readdirSync(path.join(dataDir, 'homes'))).toEqual([]);
  });

  it('keeps showing an earlier read of a stopped container, with the time it is from, while Docker is away', async () => {
    const { docker, containers, stored, time } = setup({ idleMs: 1000 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    stored.set(ALICE, { usedKb: 300, memory: {} });
    time.t += 5000;
    await containers.sweep();
    const measuredAt = time.t;
    await containers.readStats(ALICE, [ALICE_OWN]);
    docker.up = false;
    time.t += 60_000;
    expect(await containers.readStats(ALICE, [ALICE_OWN])).toMatchObject({ read: { usedKb: 300 }, measuredAt });
    time.t += 15 * 60_000;
    expect(await code(containers.readStats(ALICE, [ALICE_OWN]))).toBe('docker_unavailable');
  });

  it('refuses names that are not a user container and its agents, before any command', async () => {
    const { docker, containers } = setup();
    await containers.start();
    const before = docker.commands.length;
    for (const [container, agents] of [
      ['bugfinder-door', [ALICE_OWN]],
      [ALICE_OWN, [ALICE_OWN]],
      [ALICE, []],
      [ALICE, ['--volume', '/:/data']],
      [ALICE, [ALICE_OWN, ALICE_OWN]],
      [ALICE, [`${ALICE_OWN};id`]],
      [`${ALICE} --privileged`, [ALICE_OWN]],
    ] as Array<[string, string[]]>) {
      expect(await code(containers.readStats(container, agents)), `${container} ${agents.join(',')}`).toBe('invalid_name');
    }
    expect(docker.commands.length).toBe(before);
  });

  it('keeps a read for a short while when the container runs, and until it starts when it is stopped', async () => {
    const { containers, stored, reads, time } = setup({ idleMs: 60_000 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    stored.set(ALICE, { usedKb: 100, memory: {} });

    await containers.readStats(ALICE, [ALICE_OWN]);
    stored.set(ALICE, { usedKb: 200, memory: {} });
    time.t += 5000;
    expect((await containers.readStats(ALICE, [ALICE_OWN])).read.usedKb).toBe(100);
    time.t += 6000;
    expect((await containers.readStats(ALICE, [ALICE_OWN])).read.usedKb).toBe(200);
    // Other agents asked about: not the same read.
    expect((await containers.readStats(ALICE, [ALICE_OWN, ALICE_SHOP])).read.agents).toHaveLength(2);
    expect(reads.map((r) => r.how)).toEqual(['inside', 'inside', 'inside']);

    // Stopped: one read from beside serves for minutes, since nothing can change meanwhile.
    time.t += 120_000;
    await containers.sweep();
    expect(containers.running()).toEqual([]);
    stored.set(ALICE, { usedKb: 300, memory: {} });
    expect((await containers.readStats(ALICE, [ALICE_OWN])).read.usedKb).toBe(300);
    time.t += 5 * 60_000;
    stored.set(ALICE, { usedKb: 999, memory: {} });
    expect((await containers.readStats(ALICE, [ALICE_OWN])).read.usedKb).toBe(300);
    expect(reads.filter((r) => r.how === 'beside')).toHaveLength(1);

    // Started again and stopped again: what was kept from before the start is not used.
    await containers.ensure(ALICE, ALICE_OWN);
    time.t += 120_000;
    await containers.sweep();
    expect(containers.running()).toEqual([]);
    expect((await containers.readStats(ALICE, [ALICE_OWN])).read.usedKb).toBe(999);
  });

  it('does not count as use: a container that is only looked at is still stopped when idle', async () => {
    const { containers, time } = setup({ idleMs: 10_000 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    time.t += 9000;
    await containers.readStats(ALICE, [ALICE_OWN]);
    time.t += 2000;
    await containers.sweep();
    expect(containers.running()).toEqual([]);
  });

  it('is not stopped under a read to make room for another user', async () => {
    const { containers, setScript, time } = setup({ maxRunning: 1 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    time.t += 60_000;
    let release: (result: Result) => void = () => undefined;
    setScript(() => new Promise<Result>((resolve) => (release = resolve)));
    const reading = containers.readStats(ALICE, [ALICE_OWN]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Alice's container is the only one that could make room, and it is being read.
    expect(await code(containers.ensure(BOB, BOB_OWN))).toBe('at_capacity');
    release(printed({ used_kb: 5, agents: {} }));
    expect((await reading).read.usedKb).toBe(5);
    setScript(null);
    await containers.ensure(BOB, BOB_OWN);
    expect(containers.running()).toEqual([BOB]);
  });

  it('says the read failed when the script fails or prints something else, and logs one clean line', async () => {
    const { containers, setScript, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    setScript(() => ({ code: 137, stdout: '', stderr: 'Killed\nmore\u001b[31m lines' }));
    expect(await code(containers.readStats(ALICE, [ALICE_OWN]))).toBe('read_failed');
    setScript(() => ({ code: 0, stdout: '{"used_kb":"a lot"}\n', stderr: '' }));
    expect(await code(containers.readStats(ALICE, [ALICE_OWN]))).toBe('read_failed');
    setScript(() => printed({ error: 'not_measured' }));
    expect(await code(containers.readStats(ALICE, [ALICE_OWN]))).toBe('read_failed');
    expect(log.filter((line) => line.includes('stats page'))).toEqual([
      `WARN the storage of ${ALICE} could not be read for the stats page (code 137): Killed`,
      `WARN the storage of ${ALICE} could not be read for the stats page (code 0): `,
      `WARN the storage of ${ALICE} could not be read for the stats page (code 0): `,
    ]);
    // A failed read is not kept: the next one asks again.
    setScript(null);
    expect((await containers.readStats(ALICE, [ALICE_OWN])).read.agents?.[0]?.setUp).toBe(true);
  });

  it('passes on what was read when the storage could not be fully measured, and does not keep that for long', async () => {
    const { containers, setScript, stored, log, time, reads } = setup({ idleMs: 1000 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    time.t += 5000;
    await containers.sweep();
    const agents = { [ALICE_OWN]: { set_up: true, memory: { 'MEMORY.md': { text: 'notes', truncated: false }, 'USER.md': null } } };
    setScript(() => ({ ...printed({ used_kb: null, at_least_kb: 40, agents }), stderr: '[read stats] du ended with code 1: du: cannot read directory\n' }));
    const part = await containers.readStats(ALICE, [ALICE_OWN]);
    expect([part.read.usedKb, part.read.complete, part.read.agents?.[0]?.memory['MEMORY.md']?.text]).toEqual([40, false, 'notes']);
    expect(log.at(-1)).toBe(`WARN the stats of ${ALICE} are incomplete: [read stats] du ended with code 1: du: cannot read directory`);

    // Kept for a few seconds. A full read of a stopped container is kept until it starts; this one is tried again.
    time.t += 5000;
    await containers.readStats(ALICE, [ALICE_OWN]);
    expect(reads).toHaveLength(1);
    setScript(null);
    stored.set(ALICE, { usedKb: 9000, memory: {} });
    time.t += 6000;
    expect((await containers.readStats(ALICE, [ALICE_OWN])).read).toMatchObject({ usedKb: 9000, complete: true });
  });

  it('takes the size an older agent image gives for the least there is, and tells the operator', async () => {
    const { containers, setScript, log } = setup();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    setScript(() => printed({ used_kb: 1520, agents: {} }));
    expect((await containers.readStats(ALICE, [ALICE_OWN])).read).toMatchObject({ usedKb: 1520, complete: false });
    expect(log.at(-1)).toBe(`WARN the stats of ${ALICE} are incomplete: the read script it has is older and does not say whether it measured everything (build the agent image again; a running container has it from its next start)`);
  });

  it('shows nothing of another user: each read has its own storage and nothing else', async () => {
    const { containers, stored, reads, time } = setup({ idleMs: 1000 });
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    await containers.ensure(BOB, BOB_OWN);
    stored.set(ALICE, { usedKb: 10, memory: { [ALICE_OWN]: "alice's notes" } });
    stored.set(BOB, { usedKb: 20, memory: { [BOB_OWN]: "bob's notes" } });
    time.t += 5000;
    await containers.sweep();

    // Asked for Bob's agent in Alice's storage: it is not there, so there is nothing to show.
    const crossed = await containers.readStats(ALICE, [BOB_OWN]);
    expect(crossed.read).toEqual({ usedKb: 10, complete: true, agents: [{ name: BOB_OWN, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } }] });
    const volumes = reads.map((r) => r.args.filter((arg) => arg.includes(':/data')));
    expect(volumes).toEqual([[`${ALICE}:/data:ro`]]);
  });

  it("does not hold up its user's question: neither while a read waits for its slot nor while it runs", async () => {
    const { containers, stopped, setScript, reads, time } = setup({ idleMs: 1000 });
    const hand = byHand();
    await containers.start();
    [ALICE, BOB].forEach(stopped);
    setScript(hand.script);
    const alices = containers.readStats(ALICE, [ALICE_OWN]);
    const bobs = containers.readStats(BOB, [BOB_OWN]);
    await settle();
    // Alice's storage is being read, and Bob's read waits for that.
    expect(hand.under()).toEqual([ALICE]);
    await containers.ensure(BOB, BOB_OWN);
    await containers.ensure(ALICE, ALICE_OWN);
    expect(containers.running()).toEqual([ALICE, BOB].sort());

    await hand.finish(10);
    await hand.finish(20);
    expect([(await alices).read.usedKb, (await bobs).read.usedKb]).toEqual([10, 20]);
    // The containers were started meanwhile, so what was read beside them says nothing about them once they are stopped again.
    time.t += 5000;
    await containers.sweep();
    expect(containers.running()).toEqual([]);
    setScript(() => printed({ used_kb: 30, at_least_kb: null, agents: {} }));
    expect((await containers.readStats(ALICE, [ALICE_OWN])).read.usedKb).toBe(30);
    expect((await containers.readStats(BOB, [BOB_OWN])).read.usedKb).toBe(30);
    expect(reads.map((r) => r.how)).toEqual(['beside', 'beside', 'beside', 'beside']);
  });

  it('drops a read whose caller is gone before it starts anything for it', async () => {
    const { docker, containers, stopped, setScript, reads, hold } = setup();
    const hand = byHand();
    await containers.start();
    [ALICE, BOB].forEach(stopped);
    setScript(hand.script);
    const alices = containers.readStats(ALICE, [ALICE_OWN]);
    const page = new AbortController();
    const bobs = code(containers.readStats(BOB, [BOB_OWN], page.signal));
    await settle();
    page.abort();
    await hand.finish(10);
    await alices;
    expect(await bobs).toBe('read_failed');
    expect(reads.map((r) => r.container)).toEqual([ALICE]);

    // Gone while a container is being started for somebody else: not even a look at the volume.
    let go: () => void = () => undefined;
    hold((args) => (args[0] === 'run' && args.includes('--name') ? new Promise<void>((resolve) => (go = resolve)) : undefined));
    const started = containers.ensure(ALICE, ALICE_OWN);
    await settle();
    const other = new AbortController();
    const dropped = code(containers.readStats(BOB, [BOB_OWN], other.signal));
    await settle();
    other.abort();
    const before = docker.commands.filter((c) => c.includes(BOB)).length;
    go();
    await started;
    expect(await dropped).toBe('read_failed');
    expect(await code(containers.readStats(BOB, [BOB_OWN], other.signal))).toBe('read_failed');
    expect(docker.commands.filter((c) => c.includes(BOB))).toHaveLength(before);
  });

  it('gives a read one deadline that includes the waiting, shorter than the page waits', async () => {
    const { containers, stopped, setScript, reads, time, log } = setup();
    const CAROL = userContainerNameFor('usr_carol');
    const DAVE = userContainerNameFor('usr_dave');
    const hand = byHand();
    await containers.start();
    [ALICE, BOB, CAROL, DAVE].forEach(stopped);
    setScript(hand.script);
    const alices = containers.readStats(ALICE, [ALICE_OWN]);
    const bobs = code(containers.readStats(BOB, [BOB_OWN]));
    await settle();
    time.t += 4000;
    const carols = containers.readStats(CAROL, [ALICE_OWN]);
    await settle();
    time.t += 5000;
    const daves = containers.readStats(DAVE, [ALICE_OWN]);
    await settle();
    // Alice's read ends after 9 seconds. Of Bob's 10 there is 1 left, which is no use; of Carol's there are 5.
    await hand.finish(10);
    expect(hand.under()).toEqual([CAROL]);
    expect(await bobs).toBe('read_failed');
    expect(log.at(-1)).toBe(`WARN the stats of ${BOB} were not read: their turn came too late`);
    await hand.finish(20);
    await hand.finish(30);
    expect([(await alices).read.usedKb, (await carols).read.usedKb, (await daves).read.usedKb]).toEqual([10, 20, 30]);
    // The Docker command gets what is left, and the script in the container a second less.
    expect(reads.map((r) => [r.container, r.timeoutMs, r.args.includes(`STATS_SECONDS=${r.timeoutMs / 1000 - 1}`), r.args[r.args.indexOf('--signal=KILL') + 1]])).toEqual([
      [ALICE, 10_000, true, '9'],
      [CAROL, 5000, true, '4'],
      [DAVE, 10_000, true, '9'],
    ]);
    expect(STATS_READ_MS).toBe(10_000);
    expect(READ_TIMEOUT_MS).toBeGreaterThan(STATS_READ_MS);
  });

  it('serves everybody who asks for the same user with one read, for as long as one of them waits', async () => {
    const { containers, stopped, setScript, reads, time } = setup();
    const hand = byHand();
    await containers.start();
    [ALICE, BOB].forEach(stopped);
    setScript(hand.script);
    const alices = containers.readStats(ALICE, [ALICE_OWN]);
    const pages = [new AbortController(), new AbortController(), new AbortController()];
    const first = containers.readStats(BOB, [BOB_OWN], pages[0]!.signal);
    await settle();
    time.t += 8000;
    // Whoever asks again has the time of a new read.
    const later = pages.slice(1).map((page) => containers.readStats(BOB, [BOB_OWN], page.signal));
    pages[0]!.abort();
    pages[1]!.abort();
    await settle();
    await hand.finish(10);
    expect(hand.under()).toEqual([BOB]);
    await hand.finish(20);
    await alices;
    for (const answer of [first, ...later]) expect((await answer).read.usedKb).toBe(20);
    expect(reads.map((r) => [r.container, r.timeoutMs])).toEqual([[ALICE, 10_000], [BOB, 10_000]]);
  });

  it('lets only so many reads wait, not counting those that nobody waits for any more', async () => {
    const { containers, stopped, setScript } = setup();
    const hand = byHand();
    await containers.start();
    const users = Array.from({ length: 18 }, (_, i) => userContainerNameFor(`usr_${i}`));
    users.forEach(stopped);
    setScript(hand.script);
    const pages = users.map(() => new AbortController());
    const ask = (i: number) => code(containers.readStats(users[i]!, [ALICE_OWN], pages[i]!.signal));
    const taken = users.slice(0, 16).map((_, i) => ask(i));
    await settle();
    expect(await ask(16)).toBe('at_capacity');
    // One more page for a user whose read waits already is not one more read.
    const again = ask(3);
    pages[5]!.abort();
    const next = ask(17);
    await settle();
    expect(hand.under()).toEqual([users[0]]);
    while (hand.under().length > 0) await hand.finish(1);
    const ends = await Promise.all([...taken, again, next]);
    expect(ends.map((end, i) => (end === 'no error' ? null : [i, end])).filter(Boolean)).toEqual([[5, 'read_failed']]);
  });

  it('does not make a container that was started again look idle when the read of the one before it ends', async () => {
    const { docker, containers, setScript, hold, time } = setup({ maxRunning: 1 });
    const hand = byHand();
    await containers.start();
    await containers.ensure(ALICE, ALICE_OWN);
    setScript(hand.script);
    const reading = containers.readStats(ALICE, [ALICE_OWN]);
    await settle();
    docker.containers.get(ALICE)!.running = false;
    let go: () => void = () => undefined;
    hold((args) => (args.some((arg) => arg.endsWith('/ensure_agent.py')) ? new Promise<void>((resolve) => (go = resolve)) : undefined));
    const asked = containers.ensure(ALICE, ALICE_OWN);
    await settle();
    await hand.finish(10);
    await reading;
    time.t += 60_000;
    // Her new container is still being used for her question.
    expect(await code(containers.ensure(BOB, BOB_OWN))).toBe('at_capacity');
    go();
    await asked;
  });

  it('refuses when the folder of all storage is gone, as every other request does', async () => {
    const { containers, dataDir } = setup();
    await containers.start();
    fs.rmSync(dataDir, { recursive: true, force: true });
    expect(await code(containers.readStats(ALICE, [ALICE_OWN]))).toBe('storage_missing');
  });
});
