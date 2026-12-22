import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore } from '../../src/db/index.ts';
import { AGENT_MARKER_FILE } from '../../src/hermes/manager.ts';
import { memoryOf, ownersFrom, planMove } from '../../src/hermes/move-main.ts';
import { agentNameFor, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-move-'));
  dirs.push(dir);
  return dir;
}

/** A site database with two users and their projects, as the site itself writes it. */
function site() {
  const file = path.join(temp(), 'app.db');
  const store = openStore({ path: file });
  const alice = store.upsertGitHubUser({ githubUserId: 1, login: 'example-alice', displayName: 'Alice' });
  const bob = store.upsertGitHubUser({ githubUserId: 2, login: 'example-bob', displayName: 'Bob' });
  const shop = store.createProject({ userId: alice.id, mode: 'live', repoId: 11, repoFullName: 'example-alice/shop', installationId: 1, defaultBranch: 'main' });
  const blog = store.createProject({ userId: alice.id, mode: 'live', repoId: 12, repoFullName: 'example-alice/blog', installationId: 1, defaultBranch: 'main' });
  const board = store.createProject({ userId: bob.id, mode: 'live', repoId: 13, repoFullName: 'example-bob/board', installationId: 2, defaultBranch: 'main' });
  store.close();
  return { file, alice: alice.id, bob: bob.id, shop: shop.id, blog: blog.id, board: board.id };
}

/** An old agent home, as the agent manager left it under the one account. */
function oldHome(hermesHome: string, agent: string, options: { marker?: boolean; memory?: Record<string, string> } = {}) {
  const dir = path.join(hermesHome, 'profiles', agent);
  fs.mkdirSync(path.join(dir, 'memories'), { recursive: true });
  if (options.marker !== false) fs.writeFileSync(path.join(dir, AGENT_MARKER_FILE), '{"version":1}\n');
  for (const [file, text] of Object.entries(options.memory ?? {})) fs.writeFileSync(path.join(dir, 'memories', file), text);
}

describe('moving agents into their users\' containers', () => {
  it('finds the owner of every agent from the site\'s users and projects, without changing the database', () => {
    const made = site();
    const before = fs.readFileSync(made.file);

    const owners = ownersFrom(made.file);

    expect(owners.users).toBe(2);
    expect(Object.fromEntries(owners.containerOf)).toEqual({
      [personalAgentNameFor(made.alice)]: userContainerNameFor(made.alice),
      [personalAgentNameFor(made.bob)]: userContainerNameFor(made.bob),
      [agentNameFor(made.alice, made.shop)]: userContainerNameFor(made.alice),
      [agentNameFor(made.alice, made.blog)]: userContainerNameFor(made.alice),
      [agentNameFor(made.bob, made.board)]: userContainerNameFor(made.bob),
    });
    expect(fs.readFileSync(made.file).equals(before)).toBe(true);
    expect(() => ownersFrom(path.join(temp(), 'not-there.db'))).toThrow();
  });

  it('sends each old home to its owner\'s container and leaves the rest alone', () => {
    const made = site();
    const hermesHome = temp();
    const aliceOwn = personalAgentNameFor(made.alice);
    const aliceShop = agentNameFor(made.alice, made.shop);
    const bobBoard = agentNameFor(made.bob, made.board);
    const stranger = agentNameFor('usr_deleted', 'prj_gone');
    const cutShort = agentNameFor(made.bob, 'prj_never_finished');
    oldHome(hermesHome, aliceOwn);
    oldHome(hermesHome, aliceShop);
    oldHome(hermesHome, bobBoard);
    oldHome(hermesHome, stranger);
    oldHome(hermesHome, cutShort, { marker: false });
    // The operator's own profiles are not agents and are not looked at.
    oldHome(hermesHome, 'bugfinder-template');
    oldHome(hermesHome, 'default');
    fs.writeFileSync(path.join(hermesHome, 'profiles', 'a-stray-file'), '');

    const plan = planMove(hermesHome, ownersFrom(made.file));

    expect(plan.moves).toEqual(
      [
        { agent: aliceOwn, container: userContainerNameFor(made.alice) },
        { agent: aliceShop, container: userContainerNameFor(made.alice) },
        { agent: bobBoard, container: userContainerNameFor(made.bob) },
      ].sort((a, b) => a.container.localeCompare(b.container) || a.agent.localeCompare(b.agent)),
    );
    expect(plan.unowned).toEqual([stranger]);
    expect(plan.unfinished).toEqual([cutShort]);
  });

  it('has nothing to do on an install that never had an agent', () => {
    const made = site();
    expect(planMove(temp(), ownersFrom(made.file))).toEqual({ moves: [], unowned: [], unfinished: [] });
  });

  it('reads what an agent remembers, and only that', () => {
    const hermesHome = temp();
    const agent = agentNameFor('usr_alice', 'prj_shop');
    oldHome(hermesHome, agent, { memory: { 'MEMORY.md': 'The shop signs its cookies.\n', 'USER.md': 'Likes short answers.\n', 'notes.txt': 'not memory' } });
    fs.writeFileSync(path.join(hermesHome, 'profiles', agent, '.env'), 'API_SERVER_KEY=old-key\n');
    const half = agentNameFor('usr_alice', 'prj_blog');
    oldHome(hermesHome, half, { memory: { 'USER.md': 'Only this.\n' } });
    const none = agentNameFor('usr_alice', 'prj_new');
    oldHome(hermesHome, none);

    expect(memoryOf(hermesHome, agent)).toEqual({ 'MEMORY.md': 'The shop signs its cookies.\n', 'USER.md': 'Likes short answers.\n' });
    expect(memoryOf(hermesHome, half)).toEqual({ 'USER.md': 'Only this.\n' });
    expect(memoryOf(hermesHome, none)).toEqual({});
    expect(memoryOf(hermesHome, agentNameFor('usr_nobody', 'prj_nothing'))).toEqual({});
  });
});
