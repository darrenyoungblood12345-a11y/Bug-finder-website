/**
 * Moves the agents of an install that kept them as profiles under one account into one
 * container per user, with what they remember. Run it once, on the agent host, with the agent
 * manager's settings for AGENT_ISOLATION=containers and while no agent manager runs:
 *
 *   npm run agents:move -- --database /path/to/the/site/app.db
 *   npm run agents:move -- --database /path/to/the/site/app.db --apply [--fill-empty]
 *
 * Without --apply it only says what it would do. An agent's name does not say whose it is, so
 * the site's database (opened read-only) is asked for its users and projects, and every name
 * the site could derive from them is matched against the homes under HERMES_HOME.
 *
 * Only memory is moved: an agent's settings and standing instructions are written fresh in its
 * container. The old homes are read and never changed or removed, so going back is a matter of
 * setting AGENT_ISOLATION=profiles again. Memory an agent has in its container is never written
 * over, so running this twice does no harm: a move that was cut off is finished, and one that
 * was finished is left as it is. It ends with status 0 only when every agent it should move has
 * all of its memory in its container. Nothing an agent remembers is printed.
 *
 * An empty memory file may be one that the agent emptied since, or one that never got its memory.
 * Where that cannot be told, the agent counts as not moved until --fill-empty says the second.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ConfigError, loadAgentManagerConfig } from '../config.ts';
import type { AgentManagerConfig } from '../config.ts';
import { ProcessLockError } from '../core/process-lock.ts';
import type { LockProbe } from '../core/process-lock.ts';
import { ContainerError, createContainerProvisioner, defaultDockerRun } from './containers.ts';
import type { ContainerProvisioner, DockerRun } from './containers.ts';
import { assertStillHeld, lockAgentStorage, notTakenOver } from './manager-startup.ts';
import { AGENT_MARKER_FILE } from './manager.ts';
import { agentKindOf, agentNameFor, personalAgentNameFor, userContainerNameFor } from './names.ts';

const MEMORY_FILES = ['MEMORY.md', 'USER.md'];

export interface Owners {
  /** Every agent name the site could derive, with the container of the user it belongs to. */
  containerOf: Map<string, string>;
  users: number;
}

/** Reads the site's users and projects. The database is opened read-only and closed again. */
export function ownersFrom(databasePath: string): Owners {
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const containerOf = new Map<string, string>();
    const users = db.prepare('SELECT id FROM users').all() as Array<{ id: string }>;
    for (const { id } of users) containerOf.set(personalAgentNameFor(id), userContainerNameFor(id));
    for (const { id, user_id: userId } of db.prepare('SELECT id, user_id FROM projects').all() as Array<{ id: string; user_id: string }>) {
      containerOf.set(agentNameFor(userId, id), userContainerNameFor(userId));
    }
    return { containerOf, users: users.length };
  } finally {
    db.close();
  }
}

export interface Plan {
  /** Homes whose owner is known, by the owner's container. */
  moves: Array<{ agent: string; container: string }>;
  /** Homes that are set up but belong to no user or project the site has now. They are left alone. */
  unowned: string[];
  /** Homes a creation that was cut short left behind. They were never used. */
  unfinished: string[];
}

export function planMove(hermesHome: string, owners: Owners): Plan {
  const profiles = path.join(hermesHome, 'profiles');
  const plan: Plan = { moves: [], unowned: [], unfinished: [] };
  let names: string[] = [];
  try {
    names = fs.readdirSync(profiles).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const agent of names) {
    if (agentKindOf(agent) === null) continue;
    if (!fs.existsSync(path.join(profiles, agent, AGENT_MARKER_FILE))) {
      plan.unfinished.push(agent);
      continue;
    }
    const container = owners.containerOf.get(agent);
    if (container === undefined) plan.unowned.push(agent);
    else plan.moves.push({ agent, container });
  }
  // One user's agents after each other, so that each container is started once.
  plan.moves.sort((a, b) => a.container.localeCompare(b.container) || a.agent.localeCompare(b.agent));
  return plan;
}

/** What an agent remembers in its old home. A file that is not there is left out. */
export function memoryOf(hermesHome: string, agent: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const file of MEMORY_FILES) {
    try {
      files[file] = fs.readFileSync(path.join(hermesHome, 'profiles', agent, 'memories', file), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return files;
}

/** How the agents of a plan fared, each counted once. */
export interface MoveResult {
  /** All of its memory is in its container now. */
  complete: number;
  /** An earlier run had brought all of it. */
  already: number;
  /** Writing failed with a part of it in the container. */
  partial: number;
  /** The agent has other memory there, which is not written over. */
  conflicting: number;
  /** A memory file is empty there, or holds nothing of this memory, and nobody can tell whether it had arrived. */
  doubtful: number;
  /** The agent has memory there, and the agent image is too old to say whether it is this. */
  unclear: number;
  failed: number;
  /** Whether every agent has all of its memory in its container. */
  done: boolean;
}

/** Moves one agent after the other. One that cannot be moved does not stop the rest. */
export async function moveAll(options: {
  moves: Plan['moves'];
  containers: Pick<ContainerProvisioner, 'importMemory'>;
  memory: (agent: string) => Record<string, string>;
  /** Writes empty files of which nobody can tell whether the memory had arrived in them. */
  fillEmpty?: boolean;
  say: { info(line: string): void; error(line: string): void };
}): Promise<MoveResult> {
  const { say } = options;
  const count = { complete: 0, already: 0, partial: 0, conflicting: 0, doubtful: 0, unclear: 0, failed: 0 };
  for (const { agent, container } of options.moves) {
    try {
      const { written, already } = await options.containers.importMemory(container, agent, options.memory(agent), { fillEmpty: options.fillEmpty });
      if (already) {
        count.already += 1;
        say.info(`  ${agent} was moved to ${container} before: left as it is`);
      } else {
        count.complete += 1;
        say.info(`  ${agent} is in ${container}${written.length > 0 ? `, with ${written.join(' and ')}` : ', with no memory to bring'}`);
      }
    } catch (error) {
      const code = error instanceof ContainerError ? error.code : null;
      if (code === 'import_partial') {
        count.partial += 1;
        say.error(`  ${agent} is in ${container} with only a part of its memory: writing the rest failed. Run this again to bring it`);
      } else if (code === 'memory_conflict') {
        count.conflicting += 1;
        say.error(`  ${agent} has other memory in ${container}, which was not written over. Compare it with its old home by hand`);
      } else if (code === 'memory_unclear') {
        count.doubtful += 1;
        say.error(`  ${agent} has a memory file in ${container} that is empty or holds nothing of what it had in its old home, and it cannot be told whether that had arrived. Nothing was written. If the agent dropped it itself, empty the same file in the old home (keep a copy); if it never arrived, run this again with --fill-empty`);
      } else if (code === 'has_memory') {
        count.unclear += 1;
        say.error(`  ${agent} already has memory in ${container}, and this agent image cannot tell whether it is all of it. Build the agent image again, then run this again`);
      } else {
        count.failed += 1;
        say.error(`  ${agent} could not be moved: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return { ...count, done: count.partial + count.conflicting + count.doubtful + count.unclear + count.failed === 0 };
}

function listening(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(2000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * Moves the agents of a plan. The agent manager's lock is held meanwhile, so neither a manager
 * nor a second run of this starts and stops the same containers under its hands.
 */
export async function applyMove(options: {
  config: AgentManagerConfig;
  moves: Plan['moves'];
  fillEmpty?: boolean;
  logger: { info(msg: string): void; warn(msg: string): void };
  say: { info(line: string): void; error(line: string): void };
  /** For tests, as in manager-startup.ts. */
  run?: DockerRun;
  fetch?: typeof fetch;
  lockProbe?: LockProbe;
}): Promise<MoveResult> {
  const { config, logger } = options;
  const settings = config.containers;
  if (settings === null) throw new Error('the container settings are missing');
  const lock = lockAgentStorage(settings.dataDir, options.lockProbe);
  if (lock.warning) logger.warn(lock.warning);
  const releaseOnExit = () => lock.release();
  process.once('exit', releaseOnExit);
  // Nobody is asking anything while this runs, so a container makes room as soon as it is done with.
  const containers = createContainerProvisioner({
    settings,
    run: options.run ?? defaultDockerRun(settings.dockerBin),
    fetch: options.fetch,
    logger,
    sweepTimer: false,
    evictGraceMs: 0,
    owned: notTakenOver(lock),
  });
  try {
    assertStillHeld(lock);
    await containers.start();
    return await moveAll({ moves: options.moves, containers, memory: (agent) => memoryOf(config.hermesHome, agent), fillEmpty: options.fillEmpty, say: options.say });
  } finally {
    await containers.stop();
    process.removeListener('exit', releaseOnExit);
    lock.release();
  }
}

async function main(argv: string[]): Promise<number> {
  const apply = argv.includes('--apply');
  const at = argv.indexOf('--database');
  const databasePath = at === -1 ? undefined : argv[at + 1];
  if (databasePath === undefined || databasePath.startsWith('--')) {
    console.error('Usage: npm run agents:move -- --database <the site\'s database file> [--apply [--fill-empty]]');
    return 2;
  }
  const config = loadAgentManagerConfig();
  if (config.containers === null) {
    console.error('AGENT_ISOLATION is not "containers" in these settings: there is nowhere to move the agents to.');
    return 2;
  }
  const owners = ownersFrom(path.resolve(databasePath));
  const plan = planMove(config.hermesHome, owners);
  const perUser = new Map<string, number>();
  for (const move of plan.moves) perUser.set(move.container, (perUser.get(move.container) ?? 0) + 1);

  console.log(`The site has ${owners.users} user(s). Under ${config.hermesHome} there are ${plan.moves.length + plan.unowned.length} agent home(s) that are set up.`);
  for (const [container, count] of [...perUser].sort()) console.log(`  ${container}: ${count} agent(s) to move`);
  if (plan.unowned.length > 0) console.log(`  Left alone, because no user or project of the site has them now: ${plan.unowned.join(', ')}`);
  if (plan.unfinished.length > 0) console.log(`  Left alone, because their setup never finished: ${plan.unfinished.join(', ')}`);
  if (!apply) {
    console.log('Nothing was changed. Run again with --apply to move them.');
    return 0;
  }
  if (plan.moves.length === 0) {
    console.log('There is nothing to move.');
    return 0;
  }
  // A manager from before the lock that applyMove takes shows itself only by its port.
  if (await listening(config.host, config.port)) {
    console.error(`Something answers on ${config.host}:${config.port}: stop the agent manager first, and start it again when this is done.`);
    return 1;
  }

  const logger = { info: (msg: string) => console.log(`[move] ${msg}`), warn: (msg: string) => console.warn(`[move] ${msg}`) };
  const say = { info: (line: string) => console.log(line), error: (line: string) => console.error(line) };
  const result = await applyMove({ config, moves: plan.moves, fillEmpty: argv.includes('--fill-empty'), logger, say });
  console.log(
    `${result.complete} moved, ${result.already} moved before, ${result.partial} moved in part, ${result.conflicting} with other memory in the way, ${result.doubtful + result.unclear} that cannot be told, ${result.failed} failed. The old homes under ${config.hermesHome} were not changed.`,
  );
  if (!result.done) console.error('The move is not complete: see the lines above.');
  return result.done ? 0 : 1;
}

// Only when run as a program: the tests import the pieces above.
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === import.meta.filename) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      if (error instanceof ConfigError) console.error(`Configuration error: ${error.message}`);
      else if (error instanceof ContainerError) console.error(`Nothing was moved: ${error.message} (${error.code}; see the warnings above)`);
      else if (error instanceof ProcessLockError) console.error(`Nothing was moved: ${error.message}`);
      else console.error(error);
      process.exitCode = 1;
    },
  );
}
