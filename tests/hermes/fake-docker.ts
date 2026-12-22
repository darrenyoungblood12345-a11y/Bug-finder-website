import type { DockerRun } from '../../src/hermes/containers.ts';
import { DOOR_KEY_HEADER, DOOR_ROUTES, doorAccessKeyFor } from '../../src/hermes/door.ts';

type Result = { code: number; stdout: string; stderr: string };
const ok = (stdout = ''): Result => ({ code: 0, stdout: stdout === '' ? '' : `${stdout}\n`, stderr: '' });
const fail = (stderr: string, code = 1): Result => ({ code, stdout: '', stderr });

export interface FakeContainer {
  name: string;
  image: string;
  /** The whole `docker run` command it was started with. */
  args: string[];
  /** What the command's own environment held: where secrets travel. */
  env: Record<string, string>;
  labels: Record<string, string>;
  networks: Set<string>;
  running: boolean;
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
  const world: FakeDocker = {
    commands: [],
    calls: [],
    containers: new Map(),
    networks: new Map(),
    volumes: new Map(),
    images: new Set(['bugfinder-agent:test', 'bugfinder-door:test']),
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
      const last = args.at(-1) as string;

      if (command === 'version') return ok('29.0.0');
      if (command === 'info') return ok(world.limits);
      if (command === 'image' && sub === 'inspect') return world.images.has(last) ? ok('sha256:abc') : fail(`Error response from daemon: No such image: ${last}`);

      if (command === 'ps') {
        const names = matching(world.containers, args).filter((name) => args.includes('-a') || world.containers.get(name)?.running);
        return ok(names.join('\n'));
      }
      if (command === 'inspect') {
        const container = world.containers.get(last);
        if (!container) return fail(`Error: No such object: ${last}`);
        const format = valueOf(args, '--format') ?? '';
        return ok(format.includes('Labels') ? `${container.running} ${container.labels['bugfinder.config'] ?? ''}` : String(container.running));
      }
      if (command === 'run') {
        const name = valueOf(args, '--name') as string;
        if (world.containers.has(name)) return fail(`Conflict. The container name "/${name}" is already in use`, 125);
        if (!world.images.has(last)) return fail(`Unable to find image '${last}' locally`, 125);
        const network = valueOf(args, '--network') as string;
        if (!world.networks.has(network)) return fail(`network ${network} not found`, 125);
        const volume = valueOf(args, '--volume')?.split(':')[0];
        if (volume !== undefined && !world.volumes.has(volume)) return fail(`volume ${volume} not found`, 125);
        world.containers.set(name, { name, image: last, args, env: options.env ?? {}, labels: labelsOf(args), networks: new Set([network]), running: true });
        return ok('0123456789ab');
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
        if (sub === 'ls') return ok(matching(world.networks, args).join('\n'));
        if (sub === 'inspect') {
          const network = world.networks.get(last);
          if (!network) return fail(`Error response from daemon: network ${last} not found`);
          if (!(valueOf(args, '--format') ?? '').includes('.Internal')) return ok(last);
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
        if (sub === 'inspect') {
          const volume = world.volumes.get(last);
          return volume ? ok(volume.device) : fail(`Error response from daemon: get ${last}: no such volume`);
        }
        if (sub === 'rm') return world.volumes.delete(last) ? ok(last) : fail('no such volume');
        if (sub === 'create') {
          const device = args.find((arg) => arg.startsWith('device='))?.slice('device='.length) ?? '';
          world.volumes.set(last, { device, labels: labelsOf(args) });
          return ok(last);
        }
      }

      if (command === 'exec') {
        const rest = args.slice(1).filter((arg) => arg !== '--interactive');
        const container = world.containers.get(rest[0] as string);
        if (!container?.running) return fail(`Error response from daemon: container ${rest[0]} is not running`);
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
      if (url.origin !== `http://127.0.0.1:${doorPort}`) throw new TypeError(`unexpected request to ${url.origin}`);
      world.doorRequests.push(url.pathname);
      const doorRuns = [...world.containers.values()].some((c) => c.labels['bugfinder.role'] === 'door' && c.running);
      if (!doorRuns) throw new TypeError('fetch failed');
      const shown = new Headers(init.headers);
      if (url.pathname === DOOR_ROUTES.health) {
        for (const header of ['authorization', DOOR_KEY_HEADER]) if (shown.has(header)) world.keysShownForNothing.push(`${url.pathname}: ${header}`);
        return json({ ok: true });
      }
      if (url.pathname === DOOR_ROUTES.activity) {
        const key = [...world.containers.values()].find((c) => c.labels['bugfinder.role'] === 'door')?.env.DOOR_CONTROL_KEY;
        if (shown.get('authorization') !== `Bearer ${key}`) return json({ error: { code: 'unauthorized' } }, 401);
        if (shown.has(DOOR_KEY_HEADER)) world.keysShownForNothing.push(`${url.pathname}: ${DOOR_KEY_HEADER}`);
        if (!world.doorCounts) return json({ error: 'broken' }, 500);
        return json({ now: world.doorNow(), containers: Object.fromEntries(world.asked) });
      }
      const match = /^\/u\/(bfu-[0-9a-f]{24})\/health$/.exec(url.pathname);
      if (match) {
        const doorKey = [...world.containers.values()].find((c) => c.labels['bugfinder.role'] === 'door')?.env.DOOR_CONTROL_KEY;
        if (shown.get(DOOR_KEY_HEADER) !== doorAccessKeyFor(doorKey ?? '')) return json({ error: { code: 'unauthorized' } }, 401);
        if (shown.has('authorization')) world.keysShownForNothing.push(`${url.pathname}: authorization`);
        const container = world.containers.get(match[1] as string);
        const door = [...world.containers.values()].find((c) => c.labels['bugfinder.role'] === 'door');
        const reachable = container?.running && [...container.networks].some((network) => door?.networks.has(network));
        if (!reachable || !world.gatewaysAnswer) return json({ error: { code: 'container_unreachable' } }, 503);
        return json({ status: 'ok' });
      }
      return json({ error: { code: 'not_found' } }, 404);
    }) as typeof fetch,
  };
  return world;
}
