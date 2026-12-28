/**
 * One container per user (AGENT_ISOLATION=containers), the agent manager's side of it.
 *
 * Hermes keeps its profiles apart by convention only: every profile under one account is in
 * reach of every other. So here each user gets a container of their own, with:
 *
 *  - its own storage (a folder under AGENT_DATA_DIR that no other container has),
 *  - its own key, derived from one secret and the container's name,
 *  - a private network whose only other member is the agent door (src/hermes/door.ts), so
 *    it can reach the model server through the door and nothing else,
 *  - no root, no capabilities, a read-only system, and caps on memory, CPU and processes.
 *
 * A container holds all of one user's agents, as Hermes profiles. It is started when its
 * user asks a question and stopped when nobody has asked for a while, and only a few run at
 * the same time: the site sends one question at a time anyway.
 *
 * As in manager.ts, nothing in a request chooses a command, a path, an image or a flag. The
 * two names a request carries are checked against their exact shapes, and every Docker
 * command below is fixed apart from them.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { lockIsHeld } from '../core/process-lock.ts';
import { DOOR_KEY_HEADER, DOOR_ROUTES } from './door.ts';
import { CONFIRMED_LOG, CONFIRM_FILE, INSTALL_ID_FILE, confirmedId, dropConfirmation, folderId, holdsData, installNames, judgeOwner, logConfirmation, newInstallId, placeOf, readInstallId, sameFolder, writeInstallId } from './install.ts';
import type { VolumePlace } from './install.ts';
import { agentKindOf, containerKeyFor, containerModelTokenFor, doorAccessKeyFor, doorControlKeyFor, isUserContainerName } from './names.ts';
import { STATS_READ_MS, emptyStats, parseScriptStats, statsAgentNames } from './stats-read.ts';
import type { HostStatsRead } from './stats-read.ts';

const ROLE_LABEL = 'bugfinder.role';
/** Everything one manager starts carries its instance, so two installs on one machine leave each other's alone. */
const INSTANCE_LABEL = 'bugfinder.instance';
/** The id of the install that made it (install.ts). What versions before that made has none. */
const INSTALL_LABEL = 'bugfinder.install';
const CONFIG_LABEL = 'bugfinder.config';
/** The storage folder of the install that made it. On the claim to the name, the door and its network. */
const STORAGE_LABEL = 'bugfinder.storage';
/** The folder a user's container was started on, as `folderId` names it. */
const HOME_LABEL = 'bugfinder.home';
/** The lock whoever starts and stops the containers holds in the storage folder (manager-startup.ts). */
export const MANAGER_LOCK_FILE = 'manager.lock';
/** The unprivileged user of the agent image (deploy/hermes/container/Dockerfile). */
const CONTAINER_USER = '10001:10001';
const SCRIPTS = '/opt/bugfinder/bin';
/** A container that was asked something this recently is never stopped to make room for another. */
export const EVICT_GRACE_MS = 30_000;
const SWEEP_EVERY_MS = 30_000;
/** Whoever waits for an answer asks for it through the door every other second. After this long without a request nothing is under way behind it. */
export const QUIET_MS = 10_000;
const HEALTH_CACHE_MS = 10_000;
const DOCKER_TIMEOUT_MS = 60_000;
const DOOR_TIMEOUT_MS = 5000;
/** The commands that only look. Before any other the manager makes sure that it may still change what Docker runs. */
const ONLY_LOOKS = /^(version|info|ps|logs|port|inspect|(container|image|network|volume) (inspect|ls))( |$)/;
/** What a Docker command that was killed for taking too long ends with here. */
const TIMED_OUT = 124;
/** Longest setting an agent up, or importing its memory, may take inside a container (seconds), and for the command around it. */
const SCRIPT_SECONDS = 60;
const SCRIPT_TIMEOUT_MS = (SCRIPT_SECONDS + 15) * 1000;
/** A read for the stats page with less than this left (ms) is not started: it could not end in time. */
const STATS_LEAST_MS = 3000;
/** Most reads for the stats page that wait or are under way at a time. A page that comes on top of them is told so at once. */
const STATS_MOST_READS = 16;
/** A read is kept this long while the container runs. Of a stopped container it is kept until it starts: nothing changes in it meanwhile. */
const STATS_FRESH_MS = 10_000;
const STATS_KEPT_MS = 15 * 60_000;

export type DockerRun = (args: string[], options: { timeoutMs: number; input?: string; env?: Record<string, string> }) => Promise<{ code: number; stdout: string; stderr: string }>;

/** The only variables the `docker` command gets from the manager: none of its secrets. */
const PASSED_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_RUNTIME_DIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG'];

export function defaultDockerRun(bin: string, source: NodeJS.ProcessEnv = process.env): DockerRun {
  const base: NodeJS.ProcessEnv = {};
  for (const key of PASSED_ENV) if (source[key] !== undefined) base[key] = source[key];
  return (args, options) =>
    new Promise((resolve) => {
      // A secret for a container is never an argument, where every account on the machine
      // could read it: it is put in the command's environment and named by `-e NAME` alone.
      // A command that takes too long is killed outright: the Docker command would catch a
      // polite signal and end as if it had succeeded.
      const child = execFile(bin, args, { env: { ...base, ...options.env }, timeout: options.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        const failed = error as (Error & { code?: unknown; killed?: boolean; signal?: unknown }) | null;
        const code = failed === null ? 0 : failed.killed || failed.signal ? TIMED_OUT : typeof failed.code === 'number' ? failed.code : 1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(options.input ?? '');
    });
}

export class ContainerError extends Error {
  readonly code: 'invalid_name' | 'docker_unavailable' | 'door_unavailable' | 'start_failed' | 'storage_missing' | 'storage_moved' | 'storage_full' | 'at_capacity' | 'instructions_missing' | 'create_failed' | 'not_set_up' | 'has_memory' | 'memory_conflict' | 'memory_unclear' | 'import_partial' | 'import_failed' | 'read_failed' | 'not_owner' | 'other_install';
  constructor(code: ContainerError['code'], message: string) {
    super(message);
    this.name = 'ContainerError';
    this.code = code;
  }
}

export interface ContainerSettings {
  /**
   * Names this install on its machine: the door is the container `<instance>-door`, on a
   * network of the same name. Lowercase letters, digits and dashes. Any other than
   * `bugfinder` is also put before the names of the users' containers (install.ts).
   */
  instance: string;
  /** Where every user's storage and the manager's own index live. */
  dataDir: string;
  agentImage: string;
  doorImage: string;
  /** Port on the loopback address where the door is published for the website. */
  doorPort: number;
  modelBaseUrl: string;
  modelApiKey: string | null;
  modelName: string;
  contextTokens: number;
  /** The secret every container's key, and the door's control key, are derived from. */
  keySecret: string;
  /** A container that nobody has asked anything for this long is stopped. */
  idleMs: number;
  /** Most user containers running at the same time. */
  maxRunning: number;
  /** Most storage one user may hold, in megabytes. A user over it gets no container until it is cleared. */
  storageCapMb: number;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  /** Longest a new container may take until its gateway answers. */
  startTimeoutMs: number;
}

export interface ContainerProvisionerOptions {
  settings: ContainerSettings;
  run: DockerRun;
  fetch?: typeof fetch;
  logger?: { info(msg: string): void; warn(msg: string): void };
  /** Test hooks. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** False: no timer; the caller runs `sweep` itself. */
  sweepTimer?: boolean;
  /** How recently a container must have been asked something to be safe from making room. */
  evictGraceMs?: number;
  /**
   * Whether this process may still change what Docker runs for this install: false once another
   * one has taken the storage folder over (src/hermes/manager-startup.ts). Always, when left out.
   */
  owned?: () => boolean;
}

/** A read for the stats page: what was read, when (ms), and the most storage the user may hold. */
export interface StatsAnswer {
  read: HostStatsRead;
  measuredAt: number;
  capMb: number;
}

export interface Health {
  ok: boolean;
  problem: string | null;
  /** The id of the image the running door was made from, null when Docker did not say. Only when the door answers. */
  doorImage?: string | null;
}

export interface ContainerProvisioner {
  /** Brings the door up and takes stock of containers an earlier manager left running. */
  start(): Promise<void>;
  /** Makes sure the user's container runs and the agent exists in it. Safe to repeat. */
  ensure(container: string, agent: string): Promise<{ created: boolean }>;
  /** Whether the agent was set up in this user's container before. Starts nothing. */
  isSetUp(container: string, agent: string): boolean;
  /** Whether a question could be served now: Docker answers, both images exist, the door answers. Starts nothing. */
  health(): Promise<Health>;
  /** Stops containers nobody has used for the idle time. Runs on a timer unless that is switched off. */
  sweep(): Promise<void>;
  /**
   * Gives a moved agent the memory it had before, and finishes an import that was cut off.
   * Resolves only when all of it is in the container: `already` when an earlier import had
   * brought it. Memory the agent has of its own is never written over. `fillEmpty`: an empty file
   * of which nobody can tell whether the agent emptied it is one that was never brought.
   */
  importMemory(container: string, agent: string, files: Record<string, string>, how?: { fillEmpty?: boolean }): Promise<{ written: string[]; already?: boolean }>;
  /**
   * For the stats page: how much storage the user holds, and the memory of the agents named.
   * Only reads, and never starts the user's container: when it does not run, a short-lived
   * container without a network reads the storage instead. A read has STATS_READ_MS, waiting
   * included. `caller` aborts when nobody waits for the answer any more: a read that was not
   * started by then is dropped.
   */
  readStats(container: string, agents: string[], caller?: AbortSignal): Promise<StatsAnswer>;
  /** Names of the user containers that run now. */
  running(): string[];
  /** Stops the timer. Containers keep running: the next manager takes them over. */
  stop(): Promise<void>;
}

interface Running {
  /** When the manager last started it or was asked for it. */
  usedAt: number;
  /** How many requests are being served with it right now. It is not stopped while there are any. */
  busy: number;
  /** The folder it has as its storage (folderId). */
  home: string | null;
}

/** One line of what a command or a container said, for the log: what a container says is not trusted to be a line. */
const firstLine = (text: string) => (text.trim().split('\n')[0] ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 300);

export function createContainerProvisioner(options: ContainerProvisionerOptions): ContainerProvisioner {
  const { settings, run } = options;
  const doFetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.logger;
  const homesDir = path.join(settings.dataDir, 'homes');
  const indexDir = path.join(settings.dataDir, 'index');
  const doorUrl = `http://127.0.0.1:${settings.doorPort}`;
  const controlKey = doorControlKeyFor(settings.keySecret);
  const accessKey = doorAccessKeyFor(settings.keySecret);
  const evictGraceMs = options.evictGraceMs ?? EVICT_GRACE_MS;
  const names = installNames(settings.instance);
  /** The door, and the network it is started on. Its published port is how the website reaches it. */
  const DOOR_CONTAINER = names.door;
  const DOOR_NETWORK = names.door;
  const mine = `${INSTANCE_LABEL}=${settings.instance}`;
  /** This install's id, once `claim` has found that what Docker runs under its name is its own. */
  let installId: string | null = null;
  const ownLabels = () => ['--label', mine, ...(installId === null ? [] : ['--label', `${INSTALL_LABEL}=${installId}`])];
  const running = new Map<string, Running>();
  let queue: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | null = null;
  let healthSeen: { at: number; answer: Health } | null = null;
  /** The door that runs is made from an older image, or it could not be told: looked at again until it is not. */
  let doorDue = false;
  /** How many doors were started so far: a health check can tell by it that what it saw was the one before. */
  let doorStarts = 0;
  let closing = false;

  /** Runs one piece of work after the ones before it: containers are only ever changed one at a time. */
  function inTurn<T>(work: () => T | Promise<T>): Promise<T> {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  }

  /** One container's own work (waiting for it to start, setting an agent up in it) in order, without holding up other users. */
  const turns = new Map<string, Promise<unknown>>();
  function inContainerTurn<T>(container: string, work: () => Promise<T>): Promise<T> {
    const next = (turns.get(container) ?? Promise.resolve()).then(work, work);
    const settled = next.catch(() => undefined);
    turns.set(container, settled);
    void settled.then(() => {
      if (turns.get(container) === settled) turns.delete(container);
    });
    return next;
  }

  /**
   * Every Docker command goes through here. This is where the name of a user's container, network
   * or volume gets the install's name put before it: everything else in this file calls them
   * what a request calls them.
   */
  const docker: (args: string[], extra?: { timeoutMs?: number; input?: string; env?: Record<string, string> }) => ReturnType<DockerRun> = async (args, extra = {}) => {
    // Looked at before every step and not once per piece of work: a start can take minutes, and
    // what another manager has begun meanwhile is not this one's to end.
    if (!ONLY_LOOKS.test(args.slice(0, 2).join(' '))) requireOwned();
    return run(args.map(names.inDocker), { timeoutMs: extra.timeoutMs ?? DOCKER_TIMEOUT_MS, input: extra.input, env: extra.env });
  };

  async function must(args: string[], failure: ContainerError['code'], what: string, extra: { timeoutMs?: number; env?: Record<string, string> } = {}): Promise<string> {
    const result = await docker(args, extra);
    if (result.code !== 0) {
      log?.warn(`${what} failed (docker ${args[0]} ended with code ${result.code}): ${firstLine(result.stderr)}`);
      throw new ContainerError(failure, `${what} failed.`);
    }
    return result.stdout;
  }

  const networkOf = (container: string) => `${container}-net`;

  /**
   * The folder all storage is under is never made here. When it is on a drive that is not
   * mounted it has to be missing, and every user's agents unavailable: made anew on another
   * disk, each agent would quietly start again with an empty memory.
   */
  function requireStorage(): void {
    if (fs.statSync(settings.dataDir, { throwIfNoEntry: false })?.isDirectory() !== true) {
      throw new ContainerError('storage_missing', 'The folder for the storage of the agents is not there.');
    }
  }

  /** Two managers must never start and stop the same containers under each other's hands. */
  function requireOwned(): void {
    if (options.owned?.() === false) throw new ContainerError('not_owner', 'Another agent manager has taken over the storage of the agents.');
  }

  // ---- the manager's own index: which agents were set up for which user -------------------
  // The storage of a container belongs to the container's own user, which the manager's
  // account cannot read. What the website needs to know without starting a container, whether
  // an agent exists yet, is therefore kept here as well. The container stays the truth.

  function readIndex(container: string): string[] {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(indexDir, `${container}.json`), 'utf8'));
      const agents = (parsed as { agents?: unknown }).agents;
      return Array.isArray(agents) ? agents.filter((a): a is string => agentKindOf(a) !== null) : [];
    } catch {
      return [];
    }
  }

  function addToIndex(container: string, agent: string): void {
    const agents = readIndex(container);
    if (agents.includes(agent)) return;
    requireStorage();
    fs.mkdirSync(indexDir, { recursive: true, mode: 0o700 });
    const file = path.join(indexDir, `${container}.json`);
    const staged = `${file}.new`;
    fs.writeFileSync(staged, `${JSON.stringify({ agents: [...agents, agent].sort() })}\n`, { mode: 0o600 });
    fs.renameSync(staged, file);
  }

  // ---- the door ----------------------------------------------------------------------------

  /** One request to the door. Each route gets the key it needs and no other: whatever answers on the door's port while the door is down learns as little as can be. */
  async function doorGet(route: string, key: 'none' | 'access' | 'control', at = doorUrl): Promise<Response> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (key === 'access') headers[DOOR_KEY_HEADER] = accessKey;
    if (key === 'control') headers.authorization = `Bearer ${controlKey}`;
    return doFetch(`${at}${route}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(DOOR_TIMEOUT_MS),
      redirect: 'error',
    });
  }

  async function doorAnswers(): Promise<boolean> {
    try {
      const response = await doorGet(DOOR_ROUTES.health, 'none');
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Asks a few times before the door counts as gone: replacing it stops every user's container. */
  async function doorAnswersSoon(): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      if (await doorAnswers()) return true;
      if (attempt === 3) return false;
      await sleep(500);
    }
  }

  /** When each container was last asked something through the door. Null when the door cannot say. */
  async function doorActivity(at = doorUrl): Promise<Map<string, number> | null> {
    try {
      const response = await doorGet(DOOR_ROUTES.activity, 'control', at);
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const parsed = (await response.json()) as { now?: unknown; containers?: unknown };
      if (typeof parsed.now !== 'number' || typeof parsed.containers !== 'object' || parsed.containers === null) return null;
      // The door has its own clock: what counts is how long ago, by that clock.
      const seen = new Map<string, number>();
      for (const [name, at] of Object.entries(parsed.containers)) {
        if (isUserContainerName(name) && typeof at === 'number') seen.set(name, now() - Math.max(0, parsed.now - at));
      }
      return seen;
    } catch {
      return null;
    }
  }

  /**
   * Whether nobody is being answered behind the door. Null when that cannot be told: the door does
   * not answer, or was started with another secret.
   */
  async function quiet(at = doorUrl): Promise<boolean | null> {
    if ([...running.values()].some((state) => state.busy > 0)) return false;
    const asked = await doorActivity(at);
    if (asked === null) return null;
    return [...asked.values(), ...[...running.values()].map((state) => state.usedAt)].every((last) => now() - last >= QUIET_MS);
  }

  /** The same, waiting for it at most so long. */
  async function quietWithin(ms: number): Promise<boolean | null> {
    const until = now() + ms;
    for (;;) {
      const seen = await quiet();
      if (seen !== false || closing || now() >= until) return seen;
      await sleep(1000);
    }
  }

  /**
   * Before the door is replaced for other settings: waits until nobody is being answered behind
   * it. This manager answers nobody yet, but the website may still wait for an answer to what it
   * asked before, and a manager of a version without the lock may be at work beside this one.
   */
  async function untilQuiet(): Promise<void> {
    // The door that is there may be published on the port that was set before.
    const published = await docker(['port', DOOR_CONTAINER, '8080/tcp']);
    const port = /^127\.0\.0\.1:(\d+)\s*$/m.exec(published.stdout)?.[1];
    const at = port === undefined ? doorUrl : `http://127.0.0.1:${port}`;
    for (let told = -Infinity; (await quiet(at)) === false; ) {
      if (closing) throw new ContainerError('door_unavailable', 'The agent manager is stopping.');
      requireOwned();
      if (now() - told >= 60_000) {
        told = now();
        log?.warn('the agent door has to be started again with other settings, and an agent behind it was asked something a moment ago: waiting until nothing is under way. If another agent manager is still running, stop it.');
      }
      await sleep(1000);
    }
  }

  /** Everything the door was started with. A door that was started with something else is replaced. */
  function doorConfig(): string {
    return createHash('sha256')
      .update(JSON.stringify([settings.doorImage, settings.doorPort, settings.modelBaseUrl, settings.modelApiKey, controlKey]), 'utf8')
      .digest('hex')
      .slice(0, 32);
  }

  /** A label Docker does not have is empty in one of its answers and `<no value>` in another. */
  const labelIn = (text: string | undefined) => (text === undefined || text === '' || text === '<no value>' ? null : text);

  /** What Docker has of one kind under this install's name, by its name in requests, with the id of the install that made it. */
  async function listed(kind: 'ps' | 'network' | 'volume', role: string): Promise<Array<{ name: string; install: string | null }>> {
    const filters = ['--filter', `label=${ROLE_LABEL}=${role}`, '--filter', `label=${mine}`];
    const format = (name: string) => ['--format', `{{.${name}}}|{{.Label "${INSTALL_LABEL}"}}`];
    const args = kind === 'ps' ? ['ps', '-a', ...filters, ...format('Names')] : [kind, 'ls', ...filters, ...format('Name')];
    const out = await must(args, 'docker_unavailable', 'Listing what Docker runs');
    return out.split('\n').map((line) => line.trim().split('|')).flatMap(([name, install]) => (name ? [{ name: names.fromDocker(name), install: labelIn(install) }] : []));
  }

  /** Some of what Docker knows of a container, with its id and labels. Null when there is no such container. */
  async function containerSeen(container: string, labels: string[]): Promise<{ id: string; running: boolean; image: string; labels: Array<string | null> } | null> {
    // `container inspect`, because plain `inspect` goes on to the network of the same name.
    const seen = await docker(['container', 'inspect', '--format', ['{{.Id}}', '{{.State.Running}}', '{{.Image}}', ...labels.map((label) => `{{index .Config.Labels "${label}"}}`)].join('|'), container]);
    if (seen.code !== 0) {
      if (/no such (container|object)/i.test(seen.stderr)) return null;
      log?.warn(`looking at the container ${container} failed (code ${seen.code}): ${firstLine(seen.stderr)}`);
      throw new ContainerError('docker_unavailable', 'Docker did not say whether a container is there.');
    }
    const [id, state, image, ...values] = seen.stdout.trim().split('|');
    return { id: id ?? container, running: state === 'true', image: image ?? '', labels: labels.map((_label, i) => labelIn(values[i])) };
  }

  /** The door as Docker has it, whoever started it. Null when there is none. */
  async function doorSeen(): Promise<{ id: string; running: boolean; image: string; config: string | null; install: string | null; storage: string | null } | null> {
    const seen = await containerSeen(DOOR_CONTAINER, [CONFIG_LABEL, INSTALL_LABEL, STORAGE_LABEL]);
    if (seen === null) return null;
    const [config = null, install = null, storage = null] = seen.labels;
    return { id: seen.id, running: seen.running, image: seen.image, config, install, storage };
  }

  /** The labels of a network or a volume. Null when there is none of that name. */
  async function labelsSeen(kind: 'network' | 'volume', name: string, labels: string[]): Promise<Array<string | null> | null> {
    const seen = await docker([kind, 'inspect', '--format', labels.map((label) => `{{index .Labels "${label}"}}`).join('|'), name]);
    if (seen.code === 0) {
      const values = seen.stdout.trim().split('|');
      return labels.map((_label, i) => labelIn(values[i]));
    }
    if (/no such (network|volume)|network \S+ not found/i.test(seen.stderr)) return null;
    log?.warn(`looking at the ${kind} ${name} failed (code ${seen.code}): ${firstLine(seen.stderr)}`);
    throw new ContainerError('docker_unavailable', `Docker did not say whether a ${kind} is there.`);
  }

  /** What an image's tag stands for now: building it again under the same tag gives another id. Null when Docker does not say. */
  async function imageBuilt(image: string): Promise<string | null> {
    const seen = await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
    return (seen.code === 0 && seen.stdout.trim()) || null;
  }

  /** The folder a user's volume leads to. Null when there is no such volume. */
  async function volumeFolder(container: string): Promise<string | null> {
    const seen = await docker(['volume', 'inspect', '--format', '{{index .Options "device"}}', container]);
    if (seen.code === 0) return seen.stdout.trim();
    if (/no such volume/i.test(seen.stderr)) return null;
    log?.warn(`looking up the storage volume of ${container} failed (code ${seen.code}): ${firstLine(seen.stderr)}`);
    throw new ContainerError('docker_unavailable', 'Docker did not say where the storage of this user is.');
  }

  /** The same for many at once: with one command each, a start would take longer with every user. */
  async function volumeFolders(containers: string[]): Promise<Map<string, string>> {
    if (containers.length === 0) return new Map();
    const out = await must(['volume', 'inspect', '--format', '{{.Name}}|{{index .Options "device"}}', ...containers], 'docker_unavailable', 'Looking up the storage volumes');
    return new Map(out.split('\n').filter(Boolean).map((line) => [names.fromDocker(line.slice(0, line.indexOf('|'))), line.slice(line.indexOf('|') + 1).trim()]));
  }

  const homeOf = (container: string) => path.join(homesDir, container);

  /** How many users the storage folder has files of. */
  function usersKept(): number {
    try {
      return fs.readdirSync(homesDir).filter((name) => isUserContainerName(name) && holdsData(homeOf(name))).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
  }

  /** What Docker has under this install's name. */
  interface Found {
    door: Awaited<ReturnType<typeof doorSeen>>;
    agents: string[];
    networks: string[];
    volumes: Map<string, { device: string; place: VolumePlace }>;
    /** The claim to the name: whose it is and for which storage folder. Null when nobody has made one. */
    claimed: { install: string | null; storage: string | null } | null;
    /** Whether that names this storage folder. */
    claimedForHere: boolean;
    /** The id to go on with. Null when nothing has one yet. */
    id: string | null;
    /** What could be seen when only the operator's word ties the storage folder to that id. Null when it is not needed. */
    onlyConfirmed: string | null;
  }

  const otherInstall = (warning: string, message = 'The containers or volumes under the name of this install belong to another one.') => {
    log?.warn(warning);
    return new ContainerError('other_install', message);
  };

  async function claimSeen(): Promise<Found['claimed']> {
    const seen = await labelsSeen('volume', names.claim, [INSTALL_LABEL, STORAGE_LABEL]);
    return seen && { install: seen[0] ?? null, storage: seen[1] ?? null };
  }

  /**
   * Looks at everything Docker has under this install's name, and stops when it is another
   * install's. Changes nothing. `counted` false: what is there is judged without the claim to the
   * name, which this install has only just made.
   */
  async function lookAround(counted = true): Promise<Found> {
    const door = await doorSeen();
    const agents = await listed('ps', 'agent');
    const networks = await listed('network', 'agent-net');
    const volumes = await listed('volume', 'agent-data');
    const doorNetworks = await listed('network', 'door-net');
    const claimed = counted ? await claimSeen() : null;
    const places = new Map<string, { device: string; place: VolumePlace }>();
    const folders = await volumeFolders(volumes.map((one) => one.name).filter(isUserContainerName));
    for (const [name, device] of folders) places.set(name, { device, place: placeOf(device, homeOf(name)) });

    const keptId = readInstallId(settings.dataDir);
    const ids = new Set([door?.install, claimed?.install, ...[...agents, ...networks, ...volumes, ...doorNetworks].map((one) => one.install)].filter((id) => typeof id === 'string'));
    // The word of the operator counts for the very id that Docker has, and only where the folder has none.
    const confirmation = keptId === null ? confirmedId(settings.dataDir) : null;
    const ownId = keptId ?? (confirmation !== null && ids.has(confirmation) ? confirmation : null);
    const homesThere = fs.existsSync(homesDir);
    const usedBefore = ownId !== null || homesThere;
    const sameDoor = door?.config === doorConfig();
    // The claim is made anew when the storage is moved; what else there is may still name the folder before.
    const madeFor = claimed?.storage ?? door?.storage ?? (doorNetworks.length === 0 ? null : (await labelsSeen('network', DOOR_NETWORK, [STORAGE_LABEL]))?.[0] ?? null);
    const madeForHere = madeFor !== null && sameFolder(madeFor, settings.dataDir);
    const evidence = {
      ids,
      containers: door !== null || agents.length > 0,
      sameDoor,
      volumes: [...places.values()].map((one) => one.place),
      madeFor: madeFor === null ? null : madeForHere ? 'here' : 'elsewhere',
      bare: door === null && agents.length + networks.length + volumes.length + doorNetworks.length === 0,
      usedBefore,
    } as const;
    const verdict = judgeOwner({ ...evidence, ownId });
    const doorSays = sameDoor ? "Its agent door was started with this install's settings and secret." : door === null ? 'It has no agent door.' : "Its agent door was started with other settings than this install's.";
    const madeForSays = madeFor === null ? 'Nothing says which storage folder it was made for.' : `It was made for the storage folder ${madeFor}.`;
    const strays = [...places.values()].filter((one) => one.place === 'elsewhere');
    if (!verdict.ours) {
      const idFile = path.join(settings.dataDir, INSTALL_ID_FILE);
      const [only] = ids;
      if (ownId === null && usedBefore && places.size === 0 && ids.size === 1) {
        // Nothing here ties this folder to what Docker has. It may be a backup of this install, an old
        // one, or another install's. The operator knows. What can be checked for them is said.
        const kept = usersKept();
        throw otherInstall(
          `the storage folder ${settings.dataDir} was used before but has no ${INSTALL_ID_FILE}, and what Docker has under the name "${settings.instance}" carries the id ${only}. ${doorSays} ${madeForSays} The folder has ${kept === 0 ? 'no files of any user' : `files of ${kept} user(s), in ${homesDir}`}.${confirmation === null ? '' : ` The id in ${CONFIRM_FILE} is another one, so it says nothing about this.`} That does not show that they belong together, and nothing was changed. If you are sure that this folder is the storage of that install, and no other install uses the name, confirm it and start once more: echo ${only} > '${path.join(settings.dataDir, CONFIRM_FILE)}'. If another install uses the name, give this one a name of its own (AGENT_INSTANCE). See "Backups" in deploy/hermes/README.md.`,
        );
      }
      const where = strays[0] !== undefined ? `its storage is in other folders, such as ${strays[0].device}` : madeFor !== null && !madeForHere ? `it was made for the storage folder ${madeFor}` : `it does not carry the id in ${idFile}`;
      throw otherInstall(
        `what Docker has under the name "${settings.instance}" is not this install's: ${where}. Nothing was changed. If two installs share this Docker, give this one a name of its own (AGENT_INSTANCE). If you changed AGENT_DATA_DIR, copy all of the old folder to the new one first. To start with empty memories, remove the old containers and volumes by hand, ${names.claim} among them. See "Moving the storage" and "Two installs on one Docker" in deploy/hermes/README.md.`,
      );
    }
    // The storage was copied here. Its old place must be out of use, or two managers serve the same users.
    const before = new Set([...places.values()].filter((one) => one.place === 'copied').map((one) => path.dirname(path.dirname(one.device))));
    if (madeFor !== null && !madeForHere) before.add(madeFor);
    for (const other of before) {
      if (!lockIsHeld(other, MANAGER_LOCK_FILE)) continue;
      throw otherInstall(
        `the storage was copied here from ${other}, where another agent manager still runs. Nothing was changed. Stop that one first, or give this install a name of its own (AGENT_INSTANCE).`,
        'The storage this one was copied from is still in use.',
      );
    }
    // The operator's word is not needed, and not noted, where what is there says the same.
    const alone = confirmation !== null && ownId === confirmation && !judgeOwner({ ...evidence, ownId: null, usedBefore: homesThere }).ours;
    const onlyConfirmed = alone ? `${doorSays} ${madeForSays} The folder had files of ${usersKept()} user(s), and ${places.size} storage volume(s) of users were in Docker.` : null;
    if (counted && strays.length > 0) log?.warn(`${strays.length} user(s) have their storage in another folder, such as ${strays[0]?.device}, and nothing in this one. They get no agent until it is copied to ${homesDir}, or their old volume is removed by hand to start afresh.`);
    return { door, agents: agents.map((one) => one.name).filter(isUserContainerName), networks: networks.map((one) => one.name), volumes: places, claimed, claimedForHere: claimed !== null && madeForHere, id: verdict.id, onlyConfirmed };
  }

  const storageLabel = () => ['--label', `${STORAGE_LABEL}=${fs.realpathSync(settings.dataDir)}`];

  /**
   * Makes sure that the name of this install is its own, and stops when it is another one's:
   * nothing has been changed then, in Docker or in the storage folder.
   */
  async function claim(): Promise<Found> {
    requireStorage();
    let found = await lookAround();
    const id = found.id ?? newInstallId();
    if (found.onlyConfirmed !== null) {
      // On record before anything is changed, in Docker or in the folder.
      logConfirmation(settings.dataDir, `${new Date(now()).toISOString()} The operator confirmed that this folder is the storage of the install ${id} ("${settings.instance}"). ${found.onlyConfirmed}`);
      log?.warn(`the storage folder ${settings.dataDir} had no ${INSTALL_ID_FILE}, and the operator confirmed that it belongs to the install ${id}: it goes on as that one. ${found.onlyConfirmed} This is noted in ${CONFIRMED_LOG} in that folder.`);
    }
    if (found.claimed?.install !== id || !found.claimedForHere) {
      // The labels of a volume cannot be changed: after a move the claim is made anew.
      if (found.claimed?.install === id) await must(['volume', 'rm', names.claim], 'docker_unavailable', 'Renewing the claim to the name of this install');
      // Docker keeps a volume that is there as it is, and says nothing. So it is asked whose it is.
      await must(['volume', 'create', '--driver', 'local', '--label', `${ROLE_LABEL}=install`, '--label', mine, '--label', `${INSTALL_LABEL}=${id}`, ...storageLabel(), names.claim], 'docker_unavailable', 'Claiming the name of this install');
      if ((await claimSeen())?.install !== id) {
        throw otherInstall(`the name "${settings.instance}" has just been taken by another install on this Docker (volume ${names.claim}). Nothing was changed. Give this one a name of its own (AGENT_INSTANCE).`);
      }
      // Something of another install may have been made between the look and the claim.
      try {
        found = { ...(await lookAround(false)), claimed: found.claimed };
      } catch (error) {
        await docker(['volume', 'rm', names.claim]);
        throw error;
      }
    }
    installId = id;
    if (readInstallId(settings.dataDir) !== id) writeInstallId(settings.dataDir, id);
    dropConfirmation(settings.dataDir);
    return found;
  }

  /** `id`: the container that was looked at, so that another one that has got its name since is left alone. */
  async function tearDown(container: string, id = container): Promise<void> {
    requireOwned();
    running.delete(container);
    await docker(['stop', '--time', '10', id]);
    await docker(['rm', '--force', id]);
    if (id !== container && (await lookAtAgent(container)) !== null) return;
    await docker(['network', 'disconnect', '--force', networkOf(container), DOOR_CONTAINER]);
    await docker(['network', 'rm', networkOf(container)]);
  }

  /** The folder a running container really has as its storage. One of a version that did not note it is asked itself. */
  async function homeInside(container: string, noted: string | null): Promise<string | null> {
    if (noted !== null) return noted;
    const seen = await docker(['exec', container, 'stat', '-c', '%d:%i', '/data']);
    return seen.code === 0 && /^\d+:\d+$/.test(seen.stdout.trim()) ? seen.stdout.trim() : null;
  }

  const lookAtAgent = async (container: string) => {
    const seen = await containerSeen(container, [HOME_LABEL]);
    return seen && { id: seen.id, running: seen.running, home: seen.labels[0] ?? null };
  };

  /**
   * Takes over what an earlier manager left behind a door that stays. The containers may be in
   * the middle of an answer: they are left as they are, and stopped once they are idle.
   */
  async function adopt({ agents, networks, volumes }: Found): Promise<void> {
    for (const name of agents) {
      const seen = await lookAtAgent(name);
      if (seen === null) continue;
      const volume = volumes.get(name);
      // What it learned from here on would be missing after its next start, when its storage is another.
      if (seen.running && volume?.place !== 'here') {
        log?.warn(`container ${name} is stopped: its storage is not the one in ${homesDir}, but ${volume?.device || 'unknown'}`);
        await tearDown(name, seen.id);
      } else if (seen.running) {
        const home = await homeInside(name, seen.home);
        if (home !== null && home === folderId(homeOf(name))) {
          // One this manager already counts keeps its count: requests may be under way in it.
          running.set(name, running.get(name) ?? { usedAt: now(), busy: 0, home });
        } else {
          log?.warn(`container ${name} is stopped: the folder it uses is not the one that is at ${homeOf(name)} now`);
          await tearDown(name, seen.id);
        }
      } else await tearDown(name, seen.id);
    }
    // A network whose container is gone altogether is of no use, and one more place to watch.
    for (const network of networks) {
      const container = network.replace(/-net$/, '');
      if (running.has(container) || (await lookAtAgent(container)) !== null) continue;
      await docker(['network', 'disconnect', '--force', network, DOOR_CONTAINER]);
      await docker(['network', 'rm', network]);
    }
    if (running.size > 0) log?.info(`took over ${running.size} running user container(s)`);
  }

  /** `patience`: how long it may wait for the moment to replace a door that is made from an older image. */
  async function startDoor(patience = 0): Promise<void> {
    let found = await claim();
    const wanted = doorConfig();
    const built = await imageBuilt(settings.doorImage);
    healthSeen = null;
    if (found.door?.running && found.door.config === wanted) {
      const old = built !== null && found.door.image !== built;
      doorDue = built === null || old;
      if (built === null) log?.warn(`the image ${settings.doorImage} could not be looked up: the agent door that runs is kept, and compared with it as soon as that is possible`);
      // Replacing the door ends what is under way behind it. When the door cannot tell, only the
      // start of the manager, before it has answered anybody, is the moment for it.
      const replace = old && ((await quietWithin(patience)) ?? running.size === 0);
      if (replace) log?.info(`the image ${settings.doorImage} was built again since the agent door was started: the door is replaced`);
      else if (old) log?.warn(`the image ${settings.doorImage} was built again since the agent door was started: the door is replaced as soon as nothing is under way behind it`);
      if (!replace && (await doorAnswers())) return adopt(found);
    } else if (found.door?.running) {
      await untilQuiet();
      found = await claim();
    }
    // A new door knows none of the users' networks, so nothing may be left on them.
    for (const name of found.agents) await tearDown(name, (await lookAtAgent(name))?.id);
    for (const network of found.networks) await docker(['network', 'rm', network]);
    if (found.door !== null) await docker(['rm', '--force', found.door.id]);
    const network = await labelsSeen('network', DOOR_NETWORK, [INSTALL_LABEL]);
    if (network !== null && network[0] !== null && network[0] !== installId) {
      throw otherInstall(`the network ${DOOR_NETWORK} was made by another install. If two installs share this Docker, give this one a name of its own (AGENT_INSTANCE).`);
    }
    if (network === null) {
      await must(['network', 'create', '--label', `${ROLE_LABEL}=door-net`, ...ownLabels(), ...storageLabel(), DOOR_NETWORK], 'door_unavailable', 'Creating the network of the agent door');
    }
    const env: Record<string, string> = { DOOR_MODEL_BASE_URL: settings.modelBaseUrl, DOOR_CONTROL_KEY: controlKey };
    if (settings.modelApiKey) env.DOOR_MODEL_API_KEY = settings.modelApiKey;
    await must(
      [
        'run', '--detach', '--name', DOOR_CONTAINER,
        '--label', `${ROLE_LABEL}=door`, ...ownLabels(), ...storageLabel(), '--label', `${CONFIG_LABEL}=${wanted}`,
        '--network', DOOR_NETWORK,
        '--publish', `127.0.0.1:${settings.doorPort}:8080`,
        '--restart', 'unless-stopped',
        '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--memory', '128m', '--pids-limit', '128', '--user', CONTAINER_USER,
        ...Object.keys(env).flatMap((name) => ['--env', name]),
        settings.doorImage,
      ],
      'door_unavailable',
      'Starting the agent door',
      { env },
    );
    const deadline = now() + settings.startTimeoutMs;
    while (!(await doorAnswers())) {
      if (now() >= deadline) throw new ContainerError('door_unavailable', 'The agent door did not answer after it was started.');
      await sleep(250);
    }
    doorDue = false;
    doorStarts += 1;
    healthSeen = null;
    log?.info(`agent door started, published on 127.0.0.1:${settings.doorPort}`);
  }

  /** Replaces a door that is made from an older image than its name stands for, once that ends nobody's answer. */
  async function renewDoor(): Promise<void> {
    if (!doorDue) return;
    const built = await imageBuilt(settings.doorImage);
    const door = await doorSeen();
    // One that is not running is started again, from the image there is then, with the next question.
    if (built === null || !door?.running) return;
    if (door.image === built) doorDue = false;
    else if ((await quiet()) === true) await startDoor();
  }

  /** Says, once at start, which of the limits this Docker will really enforce. */
  async function reportLimits(): Promise<void> {
    const info = await docker(['info', '--format', '{{.MemoryLimit}} {{.CpuCfsQuota}} {{.PidsLimit}}']);
    if (info.code !== 0) return;
    const [memory, cpu, pids] = info.stdout.trim().split(/\s+/);
    const missing = [memory !== 'true' ? 'memory' : null, cpu !== 'true' ? 'CPU' : null, pids !== 'true' ? 'process count' : null].filter(Boolean);
    if (missing.length > 0) log?.warn(`this Docker does not enforce limits on ${missing.join(', ')} (for rootless Docker, see "Limiting resources" in its documentation). Containers still keep users apart, but one of them can use more than its share.`);
  }

  // ---- one user's container ----------------------------------------------------------------

  async function ensureVolume(container: string): Promise<void> {
    const home = homeOf(container);
    requireStorage();
    const device = await volumeFolder(container);
    if (device !== null && placeOf(device, home) === 'elsewhere') {
      log?.warn(`the storage of ${container} is in ${device || 'a volume this manager did not make'}, and there is nothing in ${home}. It is not started with an empty memory: copy the old folder to the new place, or remove the volume by hand ("docker volume rm ${names.inDocker(container)}") to start afresh.`);
      throw new ContainerError('storage_moved', 'The storage of this user is still in another folder.');
    }
    // A volume is made after its folder, so a folder that is missing was there. Made anew, the
    // agent would quietly start again with an empty memory: its drive may not be mounted, or a link
    // may lead to a place that nothing was copied to. An empty one is as good as missing when an
    // agent was set up in it.
    if (device !== null && !holdsData(home) && (folderId(home) === null || readIndex(container).length > 0)) {
      log?.warn(`the storage of ${container} was in ${home}, and there is nothing there now. It is not started with an empty memory: put the folder back, or remove the volume by hand ("docker volume rm ${names.inDocker(container)}") to start afresh.`);
      throw new ContainerError('storage_moved', 'The storage of this user is not in its folder any more.');
    }
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    if (device === home) return;
    // A volume that points somewhere else (the storage was moved) only loses its name here:
    // the folder it pointed to is not touched.
    if (device !== null) await must(['volume', 'rm', container], 'start_failed', `Renewing the storage volume of ${container}`);
    // The first container to use the volume makes the folder its own user's, as /data is in
    // the image. From then on the manager's account can no longer read or change what is in it.
    await must(['volume', 'create', '--driver', 'local', '--opt', 'type=none', '--opt', 'o=bind', '--opt', `device=${home}`, '--label', `${ROLE_LABEL}=agent-data`, ...ownLabels(), container], 'start_failed', `Creating the storage volume of ${container}`);
  }

  async function gatewayAnswers(container: string): Promise<boolean> {
    try {
      const response = await doorGet(DOOR_ROUTES.user(container, '/health'), 'access');
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * The private network of one user's container: no way out of it, and no address of this
   * machine on it. Without the second, the machine itself would be one hop away from the
   * container, with everything that listens on it.
   */
  async function ensureNetwork(container: string): Promise<void> {
    const network = networkOf(container);
    const format = `{{.Internal}} {{.EnableIPv6}} {{index .Labels "${INSTANCE_LABEL}"}} {{range .IPAM.Config}}[{{.Gateway}}]{{end}}`;
    let seen = await docker(['network', 'inspect', '--format', format, network]);
    if (seen.code !== 0) {
      await must(
        [
          'network', 'create', '--internal', '--ipv6=false',
          '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated',
          '--opt', 'com.docker.network.bridge.inhibit_ipv4=true',
          // A name an operator's firewall can match all of these networks by (see the README).
          '--opt', `com.docker.network.bridge.name=${names.bridge(container)}`,
          '--label', `${ROLE_LABEL}=agent-net`, ...ownLabels(), network,
        ],
        'start_failed',
        `Creating the private network of ${container}`,
      );
      seen = await docker(['network', 'inspect', '--format', format, network]);
    }
    const [internal, ipv6, instance, ...gateways] = seen.stdout.trim().split(/\s+/);
    // An older Docker takes the options and does nothing with them. So what was made is looked
    // at, and a network that is not what it must be is not used. Docker prints "invalid IP"
    // for a network that has no address of the machine on it.
    const machineOnIt = gateways.join(' ').replace(/\[(invalid IP)?\]/g, '').trim() !== '';
    if (seen.code !== 0 || internal !== 'true' || ipv6 !== 'false' || instance !== settings.instance || machineOnIt) {
      log?.warn(`the network ${network} is not private to its container (it must be internal, made by this manager, and without an address of this machine on it; that needs Docker 28 or later). Remove it with "docker network rm ${names.inDocker(network)}" once that is so.`);
      throw new ContainerError('start_failed', 'The private network of the container is not private.');
    }
  }

  /** Starts a user's container. It counts as running from here on; whether it answers is found out afterwards. */
  async function launch(container: string): Promise<void> {
    const network = networkOf(container);
    // Whatever an earlier attempt left behind under these names is cleared first.
    await docker(['rm', '--force', container]);
    await ensureVolume(container);
    const home = folderId(homeOf(container));
    try {
      await ensureNetwork(container);
      const joined = await docker(['network', 'connect', '--alias', 'door', network, DOOR_CONTAINER]);
      if (joined.code !== 0 && !/already exists/i.test(joined.stderr)) {
        log?.warn(`connecting the agent door to ${network} failed: ${firstLine(joined.stderr)}`);
        throw new ContainerError('door_unavailable', 'The agent door could not be connected.');
      }
      await must(
        [
          'run', '--detach', '--name', container,
          '--label', `${ROLE_LABEL}=agent`, ...ownLabels(), '--label', `${HOME_LABEL}=${home}`,
          '--network', network,
          // The door looks a container up by the name in the request.
          ...(names.alias(container) === null ? [] : [`--network-alias=${names.alias(container)}`]),
          '--read-only', '--tmpfs', '/tmp:size=64m',
          '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          '--memory', `${settings.memoryMb}m`, '--memory-swap', `${settings.memoryMb}m`,
          '--cpus', String(settings.cpus), '--pids-limit', String(settings.pidsLimit),
          '--user', CONTAINER_USER,
          '--volume', `${container}:/data`,
          '--env', 'API_SERVER_KEY',
          '--env', 'AGENT_MODEL_TOKEN',
          '--env', `AGENT_MODEL_NAME=${settings.modelName}`,
          '--env', `AGENT_MODEL_CONTEXT_TOKENS=${settings.contextTokens}`,
          settings.agentImage,
        ],
        'start_failed',
        `Starting the container ${container}`,
        { env: { API_SERVER_KEY: containerKeyFor(settings.keySecret, container), AGENT_MODEL_TOKEN: containerModelTokenFor(settings.keySecret, container) } },
      );
    } catch (error) {
      await tearDown(container);
      throw error;
    }
    running.set(container, { usedAt: now(), busy: 0, home });
    // What was read of its storage while it was stopped is out of date from here on.
    statsSeen.delete(container);
    starts += 1;
    log?.info(`container ${container} started (${running.size} of ${settings.maxRunning} running)`);
  }

  /** Whether a container runs on something else than what the name of the agent image stands for now. False when Docker does not say. */
  async function onOlderImage(container: string): Promise<boolean> {
    const built = await imageBuilt(settings.agentImage);
    const seen = await docker(['container', 'inspect', '--format', '{{.Image}}', container]);
    return built !== null && seen.code === 0 && seen.stdout.trim() !== built;
  }

  /** Waits for a container that was just started to answer, and checks that its storage is within the cap. */
  async function untilReady(container: string): Promise<void> {
    const deadline = now() + settings.startTimeoutMs;
    while (!(await gatewayAnswers(container))) {
      if (now() >= deadline) {
        const logs = await docker(['logs', '--tail', '5', container]);
        log?.warn(`container ${container} did not answer within ${settings.startTimeoutMs} ms: ${firstLine(logs.stderr || logs.stdout)}`);
        throw new ContainerError('start_failed', 'The container did not answer after it was started.');
      }
      await sleep(250);
    }
    const used = await docker(['exec', container, 'du', '-sk', '/data']);
    const kilobytes = Number(/^(\d+)\s/.exec(used.stdout)?.[1]);
    if (used.code !== 0 || !Number.isFinite(kilobytes)) throw new ContainerError('start_failed', 'The storage of the container could not be measured.');
    if (kilobytes > settings.storageCapMb * 1024) {
      log?.warn(`container ${container} holds ${Math.round(kilobytes / 1024)} MB, over the cap of ${settings.storageCapMb} MB. It is not started until its storage is cleared (or AGENT_STORAGE_CAP_MB is raised).`);
      throw new ContainerError('storage_full', 'The storage of this user is over its cap.');
    }
  }

  /** When each running container was last used, by the door's count or the manager's own, whichever is later. */
  async function lastUsed(): Promise<Map<string, number> | null> {
    const asked = await doorActivity();
    if (asked === null) return null;
    const used = new Map<string, number>();
    for (const [name, state] of running) used.set(name, Math.max(state.usedAt, asked.get(name) ?? 0));
    return used;
  }

  /** Stops the container that has been idle the longest, when the limit is reached. */
  async function makeRoom(): Promise<void> {
    if (running.size < settings.maxRunning) return;
    const used = await lastUsed();
    // One that a request is being served with right now is never the one to go.
    const oldest = used === null ? undefined : [...used].filter(([name]) => (running.get(name)?.busy ?? 0) === 0).sort((a, b) => a[1] - b[1])[0];
    // Without the door's count nobody can tell an idle container from one that is answering.
    if (oldest === undefined || now() - oldest[1] < evictGraceMs) throw new ContainerError('at_capacity', 'Every container that may run is in use.');
    log?.info(`container ${oldest[0]} stopped to make room`);
    await tearDown(oldest[0]);
  }

  /** Makes sure the container is started. True when it was started just now. Changes containers, so it runs in the one turn. */
  async function ensureStarted(container: string): Promise<boolean> {
    requireOwned();
    // Without the door no container can be reached or counted. A door that has gone is
    // started again, which also clears what was behind it.
    if (!(await doorAnswersSoon())) {
      log?.warn('the agent door does not answer: starting it again');
      await startDoor();
    }
    await renewDoor();
    const state = running.get(container);
    if (state) {
      const seen = await lookAtAgent(container);
      const sameHome = state.home !== null && state.home === folderId(homeOf(container));
      if (seen?.running && sameHome) {
        state.usedAt = now();
        return false;
      }
      // It ended by itself (out of memory, a crash, stopped by hand), or it goes on writing to a
      // folder that was exchanged under it: what it is told now would be missing later.
      log?.warn(seen?.running ? `container ${container} is started again: the folder it uses is not the one that is at ${homeOf(container)} now` : `container ${container} was found stopped and is started again`);
      await tearDown(container);
    }
    requireStorage();
    await makeRoom();
    await launch(container);
    return true;
  }

  function scriptAnswer(stdout: string): { created?: unknown; written?: unknown; error?: unknown; state?: unknown; version?: unknown } {
    try {
      const parsed: unknown = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
      return typeof parsed === 'object' && parsed !== null ? parsed : {};
    } catch {
      return {};
    }
  }

  function checked(container: string, agent: string): void {
    if (!isUserContainerName(container) || agentKindOf(agent) === null) throw new ContainerError('invalid_name', 'Not the name of a user container and an agent.');
  }

  /**
   * One of the image's scripts, run in a container. `-I` keeps Python from loading anything
   * out of the user's storage, and `timeout` ends the script inside the container when it
   * takes too long: ending the Docker command alone would leave it running there.
   */
  const script = (container: string, name: string, agent: string, input?: string, flags: string[] = []) =>
    docker(['exec', ...(input === undefined ? [] : ['--interactive']), container, 'timeout', '--signal=KILL', String(SCRIPT_SECONDS), 'python', '-I', `${SCRIPTS}/${name}`, ...flags, agent], { timeoutMs: SCRIPT_TIMEOUT_MS, input });

  async function setUp(container: string, agent: string): Promise<{ created: boolean }> {
    const result = await script(container, 'ensure_agent.py', agent);
    const answer = scriptAnswer(result.stdout);
    if (result.code !== 0 || typeof answer.created !== 'boolean') {
      log?.warn(`agent ${agent} in ${container}: setup ended with code ${result.code}: ${firstLine(result.stderr)}`);
      throw new ContainerError(answer.error === 'instructions_missing' ? 'instructions_missing' : 'create_failed', 'The agent could not be set up in its container.');
    }
    addToIndex(container, agent);
    if (answer.created) log?.info(`agent ${agent} created in ${container}`);
    return { created: answer.created };
  }

  /**
   * Does something with a user's container, started for it when it does not run. Containers
   * are started and stopped one at a time, for all users. What happens in one container
   * (waiting for it to answer, the scripts in it) is in order for that container only: a
   * container that hangs holds up its own user and nobody else.
   */
  function withContainer<T>(container: string, work: () => Promise<T>): Promise<T> {
    return inContainerTurn(container, async () => {
      const fresh = await inTurn(async () => {
        const started = await ensureStarted(container);
        (running.get(container) as Running).busy += 1;
        return started;
      });
      try {
        if (fresh) {
          try {
            await untilReady(container);
          } catch (error) {
            await inTurn(() => tearDown(container));
            throw error;
          }
        }
        return await work();
      } finally {
        const state = running.get(container);
        if (state) {
          state.busy = Math.max(0, state.busy - 1);
          state.usedAt = now();
        }
      }
    });
  }

  // ---- reading for the stats page ------------------------------------------------------------

  const statsSeen = new Map<string, { key: string; at: number; live: boolean; answer: StatsAnswer }>();
  /** How many user containers were started so far: a read can tell by it that one was started meanwhile. */
  let starts = 0;

  /** A read that waits or is under way, for everybody who asks for the same meanwhile. */
  interface Reading {
    container: string;
    agents: string[];
    /** How many still wait for the answer. */
    callers: number;
    /** When it must be over (ms): counted from the last one who asked. */
    until: number;
    answer?: Promise<StatsAnswer>;
  }
  const readings = new Map<string, Reading>();

  /** How long the next command of a read may take. Throws when there is no use in starting it any more. */
  function timeLeft(reading: Reading): number {
    if (reading.callers === 0) throw new ContainerError('read_failed', 'Nobody waits for this read any more.');
    const left = reading.until - now();
    if (left < STATS_LEAST_MS) {
      log?.warn(`the stats of ${reading.container} were not read: their turn came too late`);
      throw new ContainerError('read_failed', 'The storage of this user could not be read in time.');
    }
    return left;
  }

  /** The short-lived containers run one at a time, whoever they read for: many pages opened at once do not become many containers. */
  let besideTurn: Promise<unknown> = Promise.resolve();
  function oneBeside<T>(work: () => Promise<T>): Promise<T> {
    const next = besideTurn.then(work, work);
    besideTurn = next.catch(() => undefined);
    return next;
  }

  /** The script gets a second less than the command around it, and is told so: it stops measuring in time to print what it has. */
  const scriptSeconds = (timeoutMs: number) => String(Math.floor(timeoutMs / 1000) - 1);

  /** The read-only script, in the user's running container. */
  const readInside = (container: string, agents: string[], timeoutMs: number) =>
    docker(
      ['exec', '--env', `STATS_SECONDS=${scriptSeconds(timeoutMs)}`, container, 'timeout', '--signal=KILL', scriptSeconds(timeoutMs), 'python', '-I', `${SCRIPTS}/read_stats.py`, ...agents],
      { timeoutMs },
    );

  /**
   * The same script in a container of its own that ends with it: the user's storage read-only,
   * no network at all, and nothing of the user's container's keys in it. This is how a stopped
   * container's storage is read without starting the container.
   */
  const readBeside = (container: string, agents: string[], timeoutMs: number) =>
    docker(
      [
        'run', '--rm',
        '--label', `${ROLE_LABEL}=agent-read`, '--label', mine,
        '--network', 'none',
        '--read-only', '--tmpfs', '/tmp:size=16m',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--memory', '128m', '--memory-swap', '128m', '--cpus', '1', '--pids-limit', '64',
        '--user', CONTAINER_USER,
        '--volume', `${container}:/data:ro`,
        '--env', `STATS_SECONDS=${scriptSeconds(timeoutMs)}`,
        '--entrypoint', 'timeout',
        settings.agentImage,
        '--signal=KILL', scriptSeconds(timeoutMs), 'python', '-I', `${SCRIPTS}/read_stats.py`, ...agents,
      ],
      { timeoutMs },
    );

  /**
   * Whether the user has storage here. False only when Docker said that there is no such volume
   * and there is no folder either: that is a user who has nothing yet. Anything else that does
   * not fit together throws, because what the user holds is then not known.
   */
  async function hasStorage(container: string, timeoutMs: number): Promise<boolean> {
    requireStorage();
    const home = path.join(homesDir, container);
    const volume = await docker(['volume', 'inspect', '--format', '{{index .Options "device"}}', container], { timeoutMs });
    const noVolume = volume.code !== 0 && /no such volume/i.test(volume.stderr);
    if (volume.code !== 0 && !noVolume) {
      log?.warn(`the storage volume of ${container} could not be looked up for the stats page (code ${volume.code}): ${firstLine(volume.stderr)}`);
      throw new ContainerError('docker_unavailable', 'Docker did not say whether this user has storage.');
    }
    if (noVolume && fs.lstatSync(home, { throwIfNoEntry: false }) === undefined) return false;
    if (!noVolume && volume.stdout.trim() === home && fs.statSync(home, { throwIfNoEntry: false })?.isDirectory() === true) return true;
    log?.warn(`the storage folder and the storage volume of ${container} do not match, so nothing was read for the stats page`);
    throw new ContainerError('read_failed', 'The storage of this user could not be read.');
  }

  /** One that lacks something is kept for a short while only, so that the rest is soon tried again. */
  const isWhole = (read: HostStatsRead) => read.complete && read.agents !== null;

  /**
   * Not in the container's own turn, where a question of the same user would have to wait for a
   * page. So the user's container can be started, and can write, while a short-lived one reads
   * the same storage. That does no harm: the short-lived one has the storage read-only and
   * shares nothing else with it, and what it reads is what a read inside the running container
   * would get. Only keeping the answer would be wrong, because it says nothing about what the
   * storage holds once the container is stopped again.
   */
  async function readStatsNow(reading: Reading): Promise<StatsAnswer> {
    const { container, agents } = reading;
    const key = agents.join(' ');
    // Held as busy while it is read, so that it is not stopped under the read. It is not started
    // for one, and a read does not count as use: looking at a page keeps no container running.
    const { state, startsBefore } = await inTurn(() => {
      timeLeft(reading);
      const up = running.get(container);
      if (up && up.home !== folderId(homeOf(container))) {
        log?.warn(`the stats of ${container} were not read: the folder it uses is not the one that is at ${homeOf(container)} now. It is started again on that one with its user's next question.`);
        throw new ContainerError('read_failed', 'The storage of this user could not be read.');
      }
      if (up) up.busy += 1;
      return { state: up, startsBefore: starts };
    });
    const live = state !== undefined;
    try {
      const seen = statsSeen.get(container);
      if (seen && seen.key === key && seen.live === live && now() - seen.at < (live || !isWhole(seen.answer.read) ? STATS_FRESH_MS : STATS_KEPT_MS)) return seen.answer;
      let result: Awaited<ReturnType<DockerRun>>;
      if (live) {
        result = await readInside(container, agents, timeLeft(reading));
      } else {
        // A user who never asked anything has no storage yet, and nothing is made for a read.
        if (!(await hasStorage(container, timeLeft(reading)))) return { read: emptyStats(agents), measuredAt: now(), capMb: settings.storageCapMb };
        result = await oneBeside(async () => readBeside(container, agents, timeLeft(reading)));
      }
      const read = result.code === 0 ? parseScriptStats(result.stdout, agents) : null;
      if (read === null) {
        log?.warn(`the storage of ${container} could not be read for the stats page (code ${result.code}): ${firstLine(result.stderr)}`);
        throw new ContainerError('read_failed', 'The storage of this user could not be read.');
      }
      if (!isWhole(read)) log?.warn(`the stats of ${container} are incomplete: ${firstLine(result.stderr) || 'the read script it has is older and does not say whether it measured everything (build the agent image again; a running container has it from its next start)'}`);
      const answer = { read, measuredAt: now(), capMb: settings.storageCapMb };
      for (const [name, kept] of statsSeen) if (now() - kept.at >= STATS_KEPT_MS) statsSeen.delete(name);
      if (live || starts === startsBefore) statsSeen.set(container, { key, at: now(), live, answer });
      return answer;
    } finally {
      // The count it was added to: a container started again since then has one of its own.
      if (state) state.busy = Math.max(0, state.busy - 1);
    }
  }

  /** Joins the read of the same that is waiting or under way, or starts one. */
  function readStatsFor(container: string, agents: string[], caller?: AbortSignal): Promise<StatsAnswer> {
    if (caller?.aborted) return Promise.reject(new ContainerError('read_failed', 'Nobody waits for this read any more.'));
    const id = [container, ...agents].join(' ');
    const reading: Reading = readings.get(id) ?? { container, agents, callers: 0, until: 0 };
    // One that everybody has left is dropped when its turn comes, and takes nobody's place.
    if (reading.callers === 0 && [...readings.values()].filter((other) => other.callers > 0).length >= STATS_MOST_READS) {
      return Promise.reject(new ContainerError('at_capacity', 'Too many reads for the stats page are waiting.'));
    }
    reading.callers += 1;
    reading.until = now() + STATS_READ_MS;
    caller?.addEventListener('abort', () => (reading.callers -= 1), { once: true });
    readings.set(id, reading);
    reading.answer ??= readStatsNow(reading).finally(() => readings.delete(id));
    return reading.answer;
  }

  async function sweepNow(): Promise<void> {
    await renewDoor();
    if (running.size === 0) return;
    requireOwned();
    const used = await lastUsed();
    if (used === null) return;
    for (const [name, at] of used) {
      if (now() - at < settings.idleMs || (running.get(name)?.busy ?? 0) > 0) continue;
      log?.info(`container ${name} stopped after ${Math.round((now() - at) / 1000)} s without a question`);
      await tearDown(name);
    }
  }

  const wrong = (problem: string): Health => ({ ok: false, problem });

  async function healthNow(): Promise<Health> {
    try {
      requireStorage();
    } catch {
      return wrong('the folder in AGENT_DATA_DIR is not there (is its drive mounted?)');
    }
    if (options.owned?.() === false) return wrong('another agent manager has taken over the folder in AGENT_DATA_DIR: stop one of the two');
    let built = '';
    for (const image of [settings.agentImage, settings.doorImage]) {
      const seen = await docker(['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 10_000 });
      if (seen.code !== 0) return wrong(/no such image/i.test(seen.stderr) ? `the image ${image} is not built on this machine` : 'Docker does not answer');
      built = seen.stdout.trim();
    }
    if (!(await doorAnswers())) return wrong('the agent door does not answer');
    const doorImage = (await doorSeen().catch(() => null))?.image || null;
    if (doorImage !== null && built !== '' && doorImage !== built) {
      doorDue = true;
      return { ...wrong(`the agent door runs on an older image than ${settings.doorImage} is now: it is replaced as soon as nothing is under way behind it`), doorImage };
    }
    return { ok: true, problem: null, doorImage };
  }

  return {
    start: () =>
      inTurn(async () => {
        requireStorage();
        await must(['version', '--format', '{{.Server.Version}}'], 'docker_unavailable', 'Reaching Docker', { timeoutMs: 15_000 });
        await reportLimits();
        // A site that was stopped just before has only now ended its last answer. No question is let
        // in before the start is over, so unless another site still waits for one, this is short.
        // Going on with the old door would take longer, and the manager is not ready with that.
        await startDoor(QUIET_MS + 1000);
        fs.mkdirSync(homesDir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(indexDir, { recursive: true, mode: 0o700 });
        if (options.sweepTimer !== false && timer === null) {
          timer = setInterval(() => void inTurn(sweepNow).catch((error: unknown) => log?.warn(`idle containers could not be checked: ${error instanceof Error ? error.message : String(error)}`)), SWEEP_EVERY_MS);
          timer.unref();
        }
      }),

    ensure(container, agent) {
      try {
        checked(container, agent);
      } catch (error) {
        return Promise.reject(error);
      }
      return withContainer(container, () => setUp(container, agent));
    },

    isSetUp: (container, agent) => isUserContainerName(container) && agentKindOf(agent) !== null && readIndex(container).includes(agent),

    async health() {
      if (healthSeen && now() - healthSeen.at < HEALTH_CACHE_MS) return healthSeen.answer;
      const before = doorStarts;
      const answer = await healthNow();
      if (doorStarts === before) healthSeen = { at: now(), answer };
      return answer;
    },

    sweep: () => inTurn(sweepNow),

    importMemory(container, agent, files, how = {}) {
      try {
        checked(container, agent);
      } catch (error) {
        return Promise.reject(error);
      }
      const bring = () => withContainer(container, async () => {
        await setUp(container, agent);
        const result = await script(container, 'import_memory.py', agent, JSON.stringify(files), how.fillEmpty ? ['--fill-empty'] : []);
        const answer = scriptAnswer(result.stdout);
        if (result.code !== 0 || !Array.isArray(answer.written)) {
          // An earlier script took an empty file for one that the agent had emptied: its word for it is not enough.
          const sure = typeof answer.version === 'number' && answer.version >= 2;
          if (answer.error === 'has_memory' && answer.state === 'already' && sure) return { written: [], already: true };
          if (answer.error === 'has_memory' && answer.state === 'unclear') throw new ContainerError('memory_unclear', 'It cannot be told whether all of the memory was brought before.');
          if (answer.error === 'has_memory' && answer.state === 'conflict') throw new ContainerError('memory_conflict', 'The agent has other memory in its container.');
          // The script of an older image does not say whether that is all of the memory it was given.
          if (answer.error === 'has_memory') throw new ContainerError('has_memory', 'The agent already has memory in its container.');
          log?.warn(`agent ${agent} in ${container}: memory import ended with code ${result.code}: ${firstLine(result.stderr)}`);
          if (answer.error === 'partial') throw new ContainerError('import_partial', 'Only a part of the memory could be imported.');
          throw new ContainerError('import_failed', 'The memory could not be imported.');
        }
        return { written: answer.written.filter((file): file is string => typeof file === 'string') };
      });
      return bring().catch(async (error: unknown) => {
        // Said by an older script. When the image was built again since this container was started, the
        // newer one can tell. Nobody asks anything during a move, so the container may be stopped for it,
        // and nothing else would stop it: a container left running would give this answer every time.
        if (!(error instanceof ContainerError) || error.code !== 'has_memory' || !(await onOlderImage(container))) throw error;
        await inTurn(() => tearDown(container));
        return bring();
      });
    },

    readStats(container, agents, caller) {
      if (!isUserContainerName(container) || statsAgentNames(agents) === null) return Promise.reject(new ContainerError('invalid_name', 'Not the name of a user container and of its agents.'));
      return readStatsFor(container, agents, caller);
    },

    running: () => [...running.keys()].sort(),

    async stop() {
      closing = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
      await Promise.all([...turns.values()]);
      await queue;
    },
  };
}
