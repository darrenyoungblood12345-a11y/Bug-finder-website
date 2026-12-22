/**
 * Moves the agents of an install that kept them as profiles under one account into one
 * container per user, with what they remember. Run it once, on the agent host, with the agent
 * manager's settings for AGENT_ISOLATION=containers and while no agent manager runs:
 *
 *   npm run agents:move -- --database /path/to/the/site/app.db
 *   npm run agents:move -- --database /path/to/the/site/app.db --apply
 *
 * Without --apply it only says what it would do. An agent's name does not say whose it is, so
 * the site's database (opened read-only) is asked for its users and projects, and every name
 * the site could derive from them is matched against the homes under HERMES_HOME.
 *
 * Only memory is moved: an agent's settings and standing instructions are written fresh in its
 * container. The old homes are read and never changed or removed, so going back is a matter of
 * setting AGENT_ISOLATION=profiles again. An agent that already has memory in its container
 * keeps it, so running this twice does no harm. Nothing an agent remembers is printed.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ConfigError, loadAgentManagerConfig } from '../config.ts';
import { ContainerError, createContainerProvisioner, defaultDockerRun } from './containers.ts';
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

async function main(argv: string[]): Promise<number> {
  const apply = argv.includes('--apply');
  const at = argv.indexOf('--database');
  const databasePath = at === -1 ? undefined : argv[at + 1];
  if (databasePath === undefined || databasePath.startsWith('--')) {
    console.error('Usage: npm run agents:move -- --database <the site\'s database file> [--apply]');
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
  // Two managers would start and stop the same containers under each other's hands.
  if (await listening(config.host, config.port)) {
    console.error(`Something answers on ${config.host}:${config.port}: stop the agent manager first, and start it again when this is done.`);
    return 1;
  }

  const logger = { info: (msg: string) => console.log(`[move] ${msg}`), warn: (msg: string) => console.warn(`[move] ${msg}`) };
  // Nobody is asking anything while this runs, so a container makes room as soon as it is done with.
  const containers = createContainerProvisioner({ settings: config.containers, run: defaultDockerRun(config.containers.dockerBin), logger, sweepTimer: false, evictGraceMs: 0 });
  await containers.start();
  let moved = 0;
  let kept = 0;
  let failed = 0;
  for (const { agent, container } of plan.moves) {
    try {
      const { written } = await containers.importMemory(container, agent, memoryOf(config.hermesHome, agent));
      moved += 1;
      console.log(`  ${agent} is in ${container}${written.length > 0 ? `, with ${written.join(' and ')}` : ', with no memory to bring'}`);
    } catch (error) {
      if (error instanceof ContainerError && error.code === 'has_memory') {
        kept += 1;
        console.log(`  ${agent} already has memory in ${container}: kept as it is`);
        continue;
      }
      failed += 1;
      console.error(`  ${agent} could not be moved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await containers.stop();
  console.log(`${moved} moved, ${kept} kept as they were, ${failed} failed. The old homes under ${config.hermesHome} were not changed.`);
  return failed === 0 ? 0 : 1;
}

// Only when run as a program: the tests import the pieces above.
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === import.meta.filename) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof ConfigError ? `Configuration error: ${error.message}` : error);
      process.exitCode = 1;
    },
  );
}
