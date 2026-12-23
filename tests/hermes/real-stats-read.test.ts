/**
 * The read for the stats page of a stopped user's storage, against a real Docker.
 * Skipped unless the agent image is named, for example:
 *
 *   docker build -f deploy/hermes/container/Dockerfile -t bugfinder-agent:0.19.0 deploy/hermes
 *   REAL_AGENT_IMAGE=bugfinder-agent:0.19.0 npx vitest run tests/hermes/real-stats-read.test.ts
 *
 * It makes a storage volume the way the manager does, fills it from a helper container as the
 * agents' own user, and reads it with the manager's own code. No door, no model and no Hermes
 * run for it. What it makes carries its own label, and only that is removed at the end.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContainerProvisioner, defaultDockerRun } from '../../src/hermes/containers.ts';
import type { ContainerProvisioner } from '../../src/hermes/containers.ts';
import { installNames } from '../../src/hermes/install.ts';
import { agentNameFor, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { KEY_SECRET } from './helpers.ts';

const AGENT_IMAGE = process.env.REAL_AGENT_IMAGE;
const docker = (args: string[], input?: string) => execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim();

describe.skipIf(!AGENT_IMAGE)('stats read of a stopped container, with a real Docker', () => {
  const instance = `bftest-${randomBytes(4).toString('hex')}`;
  const user = `usr_${randomBytes(6).toString('hex')}`;
  const container = userContainerNameFor(user);
  /** The volume has the install's name before the container's. */
  const volume = installNames(instance).inDocker(container);
  const own = personalAgentNameFor(user);
  const shop = agentNameFor(user, 'prj_shop');
  const never = agentNameFor(user, 'prj_never_asked');
  const label = `bugfinder.instance=${instance}`;
  let root: string;
  let home: string;
  let provisioner: ContainerProvisioner;
  const logged: string[] = [];

  /** Runs a shell script in the storage as the agents' own user, the only one that can write there. */
  const inStorage = (script: string) => docker(['run', '--rm', '-i', '--label', label, '--network', 'none', '--user', '10001:10001', '--volume', `${volume}:/data`, '--entrypoint', 'sh', AGENT_IMAGE as string, '-s'], script);

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-real-stats-'));
    const dataDir = path.join(root, 'agent-data');
    home = path.join(dataDir, 'homes', container);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    // As the manager makes it: a volume that is this folder.
    docker(['volume', 'create', '--driver', 'local', '--opt', 'type=none', '--opt', 'o=bind', '--opt', `device=${home}`, '--label', 'bugfinder.role=agent-data', '--label', label, volume]);
    inStorage(
      [
        'set -e',
        `mkdir -p /data/hermes/profiles/${own}/memories /data/hermes/profiles/${shop}/memories /data/hermes/logs`,
        `printf '{"version":1}' > /data/hermes/profiles/${own}/.bug-finder-agent`,
        `printf '{"version":1}' > /data/hermes/profiles/${shop}/.bug-finder-agent`,
        `printf 'likes short answers\\n\\302\\247\\n<b>not markup</b>' > /data/hermes/profiles/${own}/memories/MEMORY.md`,
        `printf 'works on the shop' > /data/hermes/profiles/${own}/memories/USER.md`,
        // A link where a memory file should be: it must not be followed.
        `ln -s /etc/passwd /data/hermes/profiles/${shop}/memories/MEMORY.md`,
        // Something that takes room: about 3 MB that is not memory.
        'head -c 3145728 /dev/urandom > /data/hermes/logs/agent.log',
      ].join('\n'),
    );
    provisioner = createContainerProvisioner({
      settings: {
        instance,
        dataDir,
        agentImage: AGENT_IMAGE as string,
        doorImage: 'not-used-by-this-test',
        doorPort: 1,
        modelBaseUrl: 'http://models.invalid/v1',
        modelApiKey: 'example-model-key-not-used',
        modelName: 'local-model',
        contextTokens: 32_000,
        keySecret: KEY_SECRET,
        idleMs: 600_000,
        maxRunning: 2,
        storageCapMb: 3072,
        memoryMb: 400,
        cpus: 1,
        pidsLimit: 256,
        startTimeoutMs: 30_000,
      },
      run: defaultDockerRun('docker'),
      logger: { info: (m) => logged.push(m), warn: (m) => logged.push(m) },
      sweepTimer: false,
    });
  }, 120_000);

  afterAll(() => {
    const mine = ['--filter', `label=${label}`];
    const list = (args: string[]) => {
      try {
        return docker(args).split('\n').filter(Boolean);
      } catch {
        return [];
      }
    };
    for (const name of list(['ps', '-aq', ...mine])) list(['rm', '-f', name]);
    // The files belong to the containers' user: they are removed from inside one.
    try {
      inStorage('rm -rf /data/hermes');
    } catch {
      // Left for the operator of this machine; the folder is under the temporary directory.
    }
    for (const name of list(['volume', 'ls', '-q', ...mine])) list(['volume', 'rm', name]);
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('reads the size and the memory, follows no link, and leaves everything as it was', async () => {
    const listing = () => inStorage('ls -laR --time-style=full-iso /data/hermes');
    const before = listing();

    const answer = await provisioner.readStats(container, [own, shop, never]);
    expect(logged).toEqual([]);
    expect(answer.capMb).toBe(3072);
    // The 3 MB of logs count: the whole storage is measured, not only the memory.
    expect(answer.read.complete).toBe(true);
    expect(answer.read.usedKb).toBeGreaterThanOrEqual(3072);
    expect(answer.read.usedKb).toBeLessThan(8192);
    expect(answer.read.agents).toEqual([
      { name: own, setUp: true, memory: { 'MEMORY.md': { text: 'likes short answers\n\u00a7\n<b>not markup</b>', truncated: false }, 'USER.md': { text: 'works on the shop', truncated: false } } },
      { name: shop, setUp: true, memory: { 'MEMORY.md': null, 'USER.md': null } },
      { name: never, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } },
    ]);

    // Nothing was written, made or started, and the short-lived container is gone.
    expect(listing()).toBe(before);
    expect(docker(['ps', '-a', '--filter', `label=${label}`, '--format', '{{.Names}}'])).toBe('');
    expect(provisioner.running()).toEqual([]);
  }, 120_000);

  it('cannot write to the storage or reach a network from the container it reads with', () => {
    // The same limits as the read, with a shell in place of the script.
    const limits = ['--network', 'none', '--read-only', '--tmpfs', '/tmp:size=16m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', '10001:10001', '--volume', `${volume}:/data:ro`];
    const out = docker(
      ['run', '--rm', '-i', '--label', label, ...limits, '--entrypoint', 'sh', AGENT_IMAGE as string, '-s'],
      [
        `if printf x >> /data/hermes/profiles/${own}/memories/MEMORY.md 2>/dev/null; then echo wrote-memory; else echo memory-read-only; fi`,
        'if mkdir /data/new 2>/dev/null; then echo made-folder; else echo storage-read-only; fi',
        'if printf x > /opt/x 2>/dev/null; then echo wrote-image; else echo image-read-only; fi',
        "python -I -c \"import socket,sys\ntry:\n    socket.create_connection(('192.0.2.1', 53), 2); print('network')\nexcept OSError:\n    print('no-network')\"",
      ].join('\n'),
    );
    expect(out.split('\n')).toEqual(['memory-read-only', 'storage-read-only', 'image-read-only', 'no-network']);
  }, 120_000);
});
