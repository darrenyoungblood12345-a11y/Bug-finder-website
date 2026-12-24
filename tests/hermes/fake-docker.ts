import fs from 'node:fs';
import path from 'node:path';
import type { DockerRun } from '../../src/hermes/containers.ts';
import { DOOR_KEY_HEADER, DOOR_ROUTES, doorAccessKeyFor } from '../../src/hermes/door.ts';
import { folderId } from '../../src/hermes/install.ts';

type Result = { code: number; stdout: string; stderr: string };
const ok = (stdout = ''): Result => ({ code: 0, stdout: stdout === '' ? '' : `${stdout}\n`, stderr: '' });
const fail = (stderr: string, code = 1): Result => ({ code, stdout: '', stderr });

export interface FakeContainer {
  id: string;
  name: string;
  image: string;
  /** What the image's name stood for when it was started. */
  imageId: string;
  /** The whole `docker run` command it was started with. */
  args: string[];
  /** What the command's own environment held: where secrets travel. */
  env: Record<string, string>;
  labels: Record<string, string>;
  networks: Set<string>;
  running: boolean;
  /** The folder it has mounted, whatever is at that path later. */
  mounted: string | null;
}

export interface FakeDocker {
  run: DockerRun;
  fetch: typeof fetch;
  /** Every command, as its arguments joined by spaces. */
  commands: string[];
  /** Everything every command was given: arguments, environment and standard input. */
  calls: Array<{ args: string[]; env: Record<string, string>; input: string | undefined }>;
  containers: Map<string, FakeContainer>;
  /** `hostOnIt`: this machine has an address on the network, as Docker gives it unless told otherwise. */
  networks: Map<string, { internal: boolean; hostOnIt: boolean; ipv6: boolean; bridge: string | null; labels: Record<string, string> }>;
  volumes: Map<string, { device: string; labels: Record<string, string> }>;
  images: Set<string>;
  /** What an image's name stands for: building it again gives another id. */
  imageIds: Map<string, string>;
  /** Profiles in each user's storage, which outlives the container. */
  profiles: Map<string, Set<string>>;
  memory: Map<string, Record<string, string>>;
  /** Kilobytes `du` reports for a container's storage. */
  storageKb: (container: string) => number;
  /** False: the daemon does not answer. */
  up: boolean;
  /** False: started containers never answer their health check. */
  gatewaysAnswer: boolean;
  /** False: the door's activity route fails. */
  doorCounts: boolean;
  /** What `docker info` says about limits. */
  limits: string;
  /** True imitates a Docker set up to give every new network IPv6 as well. */
  ipv6ByDefault: boolean;
  /** Requests that showed a key where none was needed, as `path: header`. */
  keysShownForNothing: string[];
  /** False imitates a Docker that takes the options that keep this machine off a network and does nothing with them. */
  keepsHostOff: boolean;
  /** What ensure_agent.py prints, when a test wants something else than the usual. */
  ensureScript: ((container: string, agent: string) => Result) | null;
  /** What import_memory.py prints, when a test wants something else than the usual. */
  importScript: (() => Result) | null;
  /** The door's clock, and when it last saw each container asked. */
  doorNow: () => number;
  asked: Map<string, number>;
  doorRequests: string[];
}

function labelsOf(args: string[]): Record<string, string> {
  const labels: Record<string, string> = {};
  args.forEach((arg, i) => {
    if (arg !== '--label') return;
    const [key, ...rest] = (args[i + 1] ?? '').split('=');
    labels[key as string] = rest.join('=');
  });
  return labels;
}

const valueOf = (args: string[], flag: string) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};

function matching<T extends { labels: Record<string, string> }>(all: Map<string, T>, args: string[]): string[] {
  const wanted = args.flatMap((arg, i) => (arg === '--filter' ? [(args[i + 1] ?? '').replace(/^label=/, '')] : []));
  return [...all].filter(([, item]) => wanted.every((want) => Object.entries(item.labels).some(([k, v]) => `${k}=${v}` === want))).map(([name]) => name);
}

/**
 * A stand-in for the Docker command and for the agent door behind it, good for what
 * src/hermes/containers.ts asks of them. It keeps containers, networks, volumes and labels as
 * Docker would, so a test can look at what was really set up, not only at what was typed.
 */
export function fakeDocker(doorPort: number, clock: () => number): FakeDocker {
  let started = 0;
  /** Docker takes an id wherever it takes the name of a container. */
  const nameOf = (nameOrId: string) => [...world.containers.values()].find((c) => c.id === nameOrId)?.name ?? nameOrId;
  /** Puts an item's labels into a format that asks for them. */
  const withLabels = (format: string, at: string, labels: Record<string, string>) => format.replace(new RegExp(`\\{\\{index ${at} "([^"]+)"\\}\\}`, 'g'), (_all, label: string) => labels[label] ?? '');
  const idOf = (image: string) => world.imageIds.get(image) ?? 'sha256:abc';
  /** What `ls` and `ps` print: names, with a label after them when the format asks for one. */
  const lines = (names: string[], all: Map<string, { labels: Record<string, string> }>, args: string[]) => {
    const label = /\{\{\.Label "([^"]+)"\}\}/.exec(valueOf(args, '--format') ?? '')?.[1];
    return ok(names.map((name) => (label === undefined ? name : `${name}|${all.get(name)?.labels[label] ?? ''}`)).join('\n'));
  };
  /** The door published on a port of this machine, when it runs. */
  const doorAt = (port: string) => [...world.containers.values()].find((c) => c.labels['bugfinder.role'] === 'door' && c.running && c.args.includes(`127.0.0.1:${port}:8080`));
  const world: FakeDocker = {
    commands: [],
    calls: [],
    containers: new Map(),
    networks: new Map(),
    volumes: new Map(),
    images: new Set(['bugfinder-agent:test', 'bugfinder-door:test']),
    imageIds: new Map(),
    profiles: new Map(),
    memory: new Map(),
    storageKb: () => 1500,
    up: true,
    gatewaysAnswer: true,
    doorCounts: true,
    limits: 'true true true',
    keepsHostOff: true,
    ipv6ByDefault: true,
    keysShownForNothing: [],
    ensureScript: null,
    importScript: null,
    doorNow: clock,
    asked: new Map(),
    doorRequests: [],

    run: async (args, options) => {
      world.commands.push(args.join(' '));
      world.calls.push({ args, env: options.env ?? {}, input: options.input });
      if (!world.up) return fail('Cannot connect to the Docker daemon');
      const [command, sub] = args;
      const last = nameOf(args.at(-1) as string);

      if (command === 'version') return ok('29.0.0');
      if (command === 'info') return ok(world.limits);
      if (command === 'image' && sub === 'inspect') return world.images.has(last) ? ok(idOf(last)) : fail(`Error response from daemon: No such image: ${last}`);

      if (command === 'ps') {
        const names = matching(world.containers, args).filter((name) => args.includes('-a') || world.containers.get(name)?.running);
        return lines(names, world.containers, args);
      }
      if (command === 'inspect' || (command === 'container' && sub === 'inspect')) {
        const container = world.containers.get(last);
        // Plain `inspect` goes on to volumes and networks of that name, which have no state.
        if (!container && command === 'inspect' && (world.networks.has(last) || world.volumes.has(last))) return fail('template parsing error: map has no entry for key "State"');
        if (!container) return fail(command === 'inspect' ? `Error: No such object: ${last}` : `Error response from daemon: No such container: ${last}`);
        const format = valueOf(args, '--format') ?? '';
        return ok(withLabels(format, '\\.Config\\.Labels', container.labels).replaceAll('{{.Id}}', container.id).replaceAll('{{.State.Running}}', String(container.running)).replaceAll('{{.Image}}', container.imageId));
      }
      if (command === 'run') {
        const name = valueOf(args, '--name') as string;
        if (world.containers.has(name)) return fail(`Conflict. The container name "/${name}" is already in use`, 125);
        if (!world.images.has(last)) return fail(`Unable to find image '${last}' locally`, 125);
        const network = valueOf(args, '--network') as string;
        if (!world.networks.has(network)) return fail(`network ${network} not found`, 125);
        const volume = valueOf(args, '--volume')?.split(':')[0];
        if (volume !== undefined && !world.volumes.has(volume)) return fail(`volume ${volume} not found`, 125);
        const home = volume === undefined ? undefined : world.volumes.get(volume)?.device;
        // The gateway keeps something in the user's storage from its first start.
        if (home !== undefined && fs.existsSync(home)) fs.writeFileSync(path.join(home, 'started'), 'yes');
        const id = `id-${String(++started).padStart(4, '0')}`;
        world.containers.set(name, { id, name, image: last, imageId: idOf(last), args, env: options.env ?? {}, labels: labelsOf(args), networks: new Set([network]), running: true, mounted: home === undefined ? null : folderId(home) });
        return ok(id);
      }
      if (command === 'port') {
        const container = world.containers.get(args[1] as string);
        const published = container && /^(127\.0\.0\.1:\d+):8080$/.exec(valueOf(container.args, '--publish') ?? '')?.[1];
        return container?.running && published ? ok(published) : fail(`Error: No public port '8080/tcp' published for ${last}`);
      }
      if (command === 'stop') {
        const container = world.containers.get(last);
        if (!container) return fail(`No such container: ${last}`);
        container.running = false;
        return ok(last);
      }
      if (command === 'rm') {
        return world.containers.delete(last) ? ok(last) : ok();
      }
      if (command === 'logs') return ok('the last line of the log');

      if (command === 'network') {
        if (sub === 'ls') return lines(matching(world.networks, args), world.networks, args);
        if (sub === 'inspect') {
          const network = world.networks.get(last);
          if (!network) return fail(`Error response from daemon: network ${last} not found`);
          if (!(valueOf(args, '--format') ?? '').includes('.Internal')) return ok(withLabels(valueOf(args, '--format') ?? '', '\\.Labels', network.labels));
          return ok(`${network.internal} ${network.ipv6} ${network.labels['bugfinder.instance'] ?? ''} [${network.hostOnIt ? '172.30.0.1' : 'invalid IP'}]${network.ipv6 ? ' [fd00::1]' : ''}`);
        }
        if (sub === 'create') {
          if (world.networks.has(last)) return fail(`network with name ${last} already exists`);
          const asksHostOff = args.includes('com.docker.network.bridge.gateway_mode_ipv4=isolated') && args.includes('com.docker.network.bridge.inhibit_ipv4=true');
          const bridge = args.find((arg) => arg.startsWith('com.docker.network.bridge.name='))?.split('=')[1] ?? null;
          world.networks.set(last, { internal: args.includes('--internal'), hostOnIt: !(asksHostOff && world.keepsHostOff), ipv6: world.ipv6ByDefault && !args.includes('--ipv6=false'), bridge, labels: labelsOf(args) });
          return ok('net-id');
        }
        if (sub === 'connect') {
          const network = args.at(-2) as string;
          const container = world.containers.get(last);
          if (!world.networks.has(network) || !container) return fail('No such network or container');
          if (container.networks.has(network)) return fail(`endpoint with name ${last} already exists in network ${network}`);
          container.networks.add(network);
          return ok();
        }
        if (sub === 'disconnect') {
          world.containers.get(last)?.networks.delete(args.at(-2) as string);
          return ok();
        }
        if (sub === 'rm') {
          if ([...world.containers.values()].some((c) => c.networks.has(last))) return fail(`network ${last} has active endpoints`);
          return world.networks.delete(last) ? ok(last) : fail(`network ${last} not found`);
        }
      }

      if (command === 'volume') {
        if (sub === 'ls') return lines(matching(world.volumes, args), world.volumes, args);
        if (sub === 'inspect') {
          const format = valueOf(args, '--format') ?? '';
          const asked = args.slice(args.indexOf(format) + 1);
          const missing = asked.find((name) => !world.volumes.has(name));
          if (missing !== undefined) return fail(`Error response from daemon: get ${missing}: no such volume`);
          return ok(asked.map((name) => withLabels(format, '\\.Labels', world.volumes.get(name)?.labels ?? {}).replace('{{.Name}}', name).replace('{{index .Options "device"}}', world.volumes.get(name)?.device ?? '')).join('\n'));
        }
        if (sub === 'rm') return world.volumes.delete(last) ? ok(last) : fail('no such volume');
        if (sub === 'create') {
          // One that is there is kept as it is, without a word about it.
          if (world.volumes.has(last)) return ok(last);
          const device = args.find((arg) => arg.startsWith('device='))?.slice('device='.length) ?? '';
          world.volumes.set(last, { device, labels: labelsOf(args) });
          return ok(last);
        }
      }

      if (command === 'exec') {
        const rest = args.slice(1).filter((arg) => arg !== '--interactive');
        const container = world.containers.get(rest[0] as string);
        if (!container?.running) return fail(`Error response from daemon: container ${rest[0]} is not running`);
        if (rest[1] === 'stat') return ok(container.mounted ?? '');
        if (rest[1] === 'du') return ok(`${world.storageKb(container.name)}\t/data`);
        const agent = rest.at(-1) as string;
        const profiles = world.profiles.get(container.name) ?? new Set<string>();
        world.profiles.set(container.name, profiles);
        const script = rest.find((arg) => arg.endsWith('.py')) ?? '';
        // Scripts run with a time limit inside the container, and without the user's own Python packages.
        if (rest.slice(1, 6).join(' ') !== 'timeout --signal=KILL 60 python -I') return fail('fake docker: a script must run under timeout and python -I', 64);
        if (script.endsWith('/ensure_agent.py')) {
          if (world.ensureScript) return world.ensureScript(container.name, agent);
          const created = !profiles.has(agent);
          profiles.add(agent);
          return ok(JSON.stringify({ created }));
        }
        if (script.endsWith('/import_memory.py')) {
          if (world.importScript) return world.importScript();
          const key = `${container.name}/${agent}`;
          if (world.memory.has(key)) return { code: 3, stdout: `${JSON.stringify({ error: 'has_memory' })}\n`, stderr: '' };
          const files = JSON.parse(options.input ?? '{}') as Record<string, string>;
          world.memory.set(key, files);
          return ok(JSON.stringify({ written: Object.keys(files).sort() }));
        }
      }
      return fail(`fake docker: unexpected command: ${args.join(' ')}`, 64);
    },

    fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      const door = doorAt(url.port);
      if (url.hostname !== '127.0.0.1' || (!door && url.port !== String(doorPort))) throw new TypeError(`unexpected request to ${url.origin}`);
      world.doorRequests.push(url.pathname);
      if (!door) throw new TypeError('fetch failed');
      const shown = new Headers(init.headers);
      if (url.pathname === DOOR_ROUTES.health) {
        for (const header of ['authorization', DOOR_KEY_HEADER]) if (shown.has(header)) world.keysShownForNothing.push(`${url.pathname}: ${header}`);
        return json({ ok: true });
      }
      if (url.pathname === DOOR_ROUTES.activity) {
        if (shown.get('authorization') !== `Bearer ${door.env.DOOR_CONTROL_KEY}`) return json({ error: { code: 'unauthorized' } }, 401);
        if (shown.has(DOOR_KEY_HEADER)) world.keysShownForNothing.push(`${url.pathname}: ${DOOR_KEY_HEADER}`);
        if (!world.doorCounts) return json({ error: 'broken' }, 500);
        return json({ now: world.doorNow(), containers: Object.fromEntries(world.asked) });
      }
      const match = /^\/u\/(bfu-[0-9a-f]{24})\/health$/.exec(url.pathname);
      if (match) {
        if (shown.get(DOOR_KEY_HEADER) !== doorAccessKeyFor(door.env.DOOR_CONTROL_KEY ?? '')) return json({ error: { code: 'unauthorized' } }, 401);
        if (shown.has('authorization')) world.keysShownForNothing.push(`${url.pathname}: authorization`);
        // As Docker's name service answers the door: by a container's name or alias, on the networks they share.
        const reachable = [...world.containers.values()].some((c) => c.running && (c.name === match[1] || c.args.includes(`--network-alias=${match[1]}`)) && [...c.networks].some((network) => door.networks.has(network)));
        if (!reachable || !world.gatewaysAnswer) return json({ error: { code: 'container_unreachable' } }, 503);
        return json({ status: 'ok' });
      }
      return json({ error: { code: 'not_found' } }, 404);
    }) as typeof fetch,
  };
  return world;
}
