import { afterEach, describe, expect, it } from 'vitest';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import type { AgentDirectory, GitHubProvider, LabAdapter, ModelChatRequest, ModelClient } from '../../src/core/ports.ts';
import { PERSONAL_OUTAGE_TEXT } from '../../src/personal-agent/index.ts';
import { NO_PROJECTS_TEXT } from '../../src/personal-agent/records.ts';
import { escapeHtml } from '../../src/web/html.ts';
import { C1, C2, Client, FIXTURE_BANNER, NOTES, SHOP, addProject, closeWorlds, finishRun, liveConfig, makeWorld, signIn, startReview } from './helpers.ts';
import type { World } from './helpers.ts';

afterEach(closeWorlds);

/** A cited run as the page links it: the id, and inside the same link the project the record belongs to. */
const labelled = (runId: string, repository: string) => `<a href="/runs/${runId}">${runId} <span class="citation__project">· ${repository}</span></a>`;

/** The page with the real personal agent service behind it: nothing here is replaced by a fake of the service. */
async function ask(client: Client, question: string) {
  const res = await client.post('/agent/chats/new/ask', { _csrf: await client.csrf(), question });
  expect(res.status, res.body).toBe(303);
  // The page opens the chat the question went into, at its newest message.
  expect(res.location).toMatch(/^\/agent\/chats\/chat_[0-9a-z]+#newest$/);
  const page = await client.get(res.location!.replace('#newest', ''));
  expect(page.status).toBe(200);
  return page.body;
}

describe('personal agent, fixture mode, real service', () => {
  it('answers about every project from the stored records, with each cited record under its project', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const shop = await addProject(alex, SHOP.id);
    await addProject(alex, NOTES.id);
    const first = await startReview(alex, shop, C1);
    await finishRun(world, alex, first);
    const second = await startReview(alex, shop, C2);
    await finishRun(world, alex, second);

    const empty = await alex.get('/agent');
    expect(empty.status).toBe(200);
    expect(empty.body).toContain(FIXTURE_BANNER);
    expect(empty.body).toContain(SHOP.fullName);
    expect(empty.body).toContain(NOTES.fullName);
    expect(empty.body).toContain(`href="/projects/${shop}"`);

    const body = await ask(alex, 'What changed since my last run?');
    expect(body).toContain('What changed since my last run?');
    expect(body).toContain('From the records');
    // Both projects are covered, and the run the answer rests on is linked and labelled with its project.
    expect(body).toContain(`Project ${SHOP.fullName}`);
    expect(body).toContain(`Project ${NOTES.fullName}`);
    expect(body).toContain(labelled(second, SHOP.fullName));

    // The conversation is Alex's alone.
    const blake = await signIn(world.app, 'fixture-blake');
    const other = await blake.get('/agent');
    expect(other.status).toBe(200);
    expect(other.body).not.toContain('What changed since my last run?');
    expect(other.body).not.toContain(SHOP.fullName);
    expect(other.body).not.toContain(second);
  });

  it('answers a user who has no project yet', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const body = await ask(alex, 'Anything to look at?');
    expect(body).toContain('From the records');
    expect(body).toContain(NO_PROJECTS_TEXT);
  });
});

const github: GitHubProvider = {
  mode: 'live',
  installUrl: () => 'https://github.example.com/apps/example-app/installations/new',
  listAuthorizedRepos: async () => ({ installationCount: 0, repos: [], notApproved: [] }),
  checkRepoAccess: async () => null,
  listCommits: async () => [],
  getCommit: async () => null,
  compareCommits: async () => 'unknown',
  commitsSince: async () => ({ relation: 'unknown', count: null }),
  prepareSnapshot: async () => {
    throw new Error('not used');
  },
  discardSnapshot: async () => {},
};

const offlineLab: LabAdapter = {
  health: async () => ({ online: false, detail: 'not reachable in tests' }),
  submit: async () => {
    throw new Error('not used');
  },
  status: async () => null,
  cancel: async () => null,
};

const noModel: ModelClient = {
  describe: () => ({ configured: false, model: null, contextTokens: 1_048_576, maxOutputTokens: 4096, replyReserveTokens: 4096 }),
  available: async () => false,
  chat: async () => {
    throw new InferenceUnavailableError();
  },
  estimateTokens: (text) => Math.ceil(text.length / 3.5),
};

/** A stand-in agent host with one personal agent per user. No project agent is ever asked for here. */
function agentHost(reply: (userId: string, request: ModelChatRequest) => string, options: { down?: boolean } = {}) {
  const asked: Array<{ userId: string; request: ModelChatRequest }> = [];
  const directory: AgentDirectory = {
    describe: () => ({ configured: true, kind: 'hermes' }),
    available: async () => !options.down,
    clientFor: async () => {
      throw new Error('a project agent was asked for');
    },
    personalReadiness: async () => (options.down ? { gateway: false, agent: 'unavailable' } : { gateway: true, agent: 'ready' }),
    async personalClientFor(userId) {
      if (options.down) throw new InferenceUnavailableError('The agent host could not be reached');
      return {
        ...noModel,
        describe: () => ({ ...noModel.describe(), configured: true }),
        available: async () => true,
        async chat(request) {
          asked.push({ userId, request });
          return { content: reply(userId, request), model: 'stand-in-agent', usage: null };
        },
      };
    },
  };
  return { directory, asked };
}

const RUN = { commitCommittedAt: null, checksRequested: [{ id: 'session-cookie-httponly', version: '1' }], idempotencyKey: 'key-of-the-owner', snapshotId: 'd'.repeat(64), commitRelations: {} };

function liveUser(world: World, githubUserId: number, login: string) {
  const user = world.services.store.upsertGitHubUser({ githubUserId, login, displayName: login });
  const client = new Client(world.app);
  client.jar.set(world.services.auth.cookieName, world.services.auth.createSession(user.id).cookieValue);
  return { user, client };
}

describe('personal agent, live mode, real service with a stand-in agent host', () => {
  it("shows the agent's own answer and sends it only this user's records", async () => {
    const host = agentHost((_userId, request) => {
      const records = request.messages.at(-1)!.content;
      const run = /run_[0-9a-z]{8,40}/.exec(records)?.[0];
      return run ? `In example-user/api, the latest review is [${run}].` : 'You have no reviews yet.';
    });
    const world = makeWorld({ github, lab: offlineLab, model: noModel, agents: host.directory }, liveConfig);
    const { store } = world.services;
    const owner = liveUser(world, 4242, 'example-user');
    const stranger = liveUser(world, 4343, 'other-user');
    const project = store.createProject({ userId: owner.user.id, mode: 'live', repoId: 1, repoFullName: 'example-user/api', installationId: 7, defaultBranch: 'main' });
    const theirs = store.createProject({ userId: stranger.user.id, mode: 'live', repoId: 2, repoFullName: 'other-user/secret-plans', installationId: 8, defaultBranch: 'main' });
    const run = store.createRun({ userId: owner.user.id, projectId: project.id, mode: 'live', commitSha: 'a'.repeat(40), commitSummary: 'Add sign-in', ...RUN });
    store.createRun({ userId: stranger.user.id, projectId: theirs.id, mode: 'live', commitSha: 'b'.repeat(40), commitSummary: 'Secret work', ...RUN, idempotencyKey: 'key-of-the-other-user' });

    const before = await owner.client.get('/agent');
    expect(before.body).not.toContain(FIXTURE_BANNER);
    expect(before.body).toContain('example-user/api');
    expect(before.body).not.toContain('secret-plans');

    const body = await ask(owner.client, 'How is my project doing?');
    expect(body).toContain('Your agent');
    expect(body).toContain(labelled(run.id, 'example-user/api'));

    // One question went to this user's personal agent, with this user's records and nobody else's.
    expect(host.asked).toHaveLength(1);
    expect(host.asked[0]!.userId).toBe(owner.user.id);
    const sent = JSON.stringify(host.asked[0]!.request);
    expect(sent).toContain('example-user/api');
    expect(sent).toContain(run.id);
    expect(sent).not.toContain('secret-plans');
    expect(sent).not.toContain('Secret work');

    const other = await stranger.client.get('/agent');
    expect(other.body).not.toContain('How is my project doing?');
    expect(other.body).not.toContain('example-user/api');
  });

  it('takes a question without waiting for its answer, shows it as waiting, and shows the answer when it is there', async () => {
    const release: Array<(answer: string) => void> = [];
    const host = agentHost(() => 'unused');
    const personalClientFor = host.directory.personalClientFor.bind(host.directory);
    host.directory.personalClientFor = async (userId) => ({
      ...(await personalClientFor(userId)),
      chat: async () => ({ content: await new Promise<string>((resolve) => release.push(resolve)), model: 'stand-in-agent', usage: null }),
    });
    const world = makeWorld({ github, lab: offlineLab, model: noModel, agents: host.directory }, liveConfig);
    const owner = liveUser(world, 4242, 'example-user');

    // The stand-in agent has not answered, and both posts are back already.
    let action = '/agent/chats/new/ask';
    for (const question of ['First question', 'Second question']) {
      const res = await owner.client.post(action, { _csrf: await owner.client.csrf(), question });
      expect(res.status, res.body).toBe(303);
      action = res.location!.replace('#newest', '/ask');
    }
    const address = action.replace(/\/ask$/, '');
    const waiting = await owner.client.get(address);
    expect(waiting.body).toContain('data-pending="true"');
    expect(waiting.body).toContain('First question');
    expect(waiting.body).toContain('Being answered now.');
    expect(waiting.body).toContain('Second question');
    expect(waiting.body).toContain('Waiting in line: 1 question is ahead of this one.');
    expect(release).toHaveLength(1); // the second question is not sent before the first has its answer

    release[0]!('The first answer.');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const half = await owner.client.get(address);
    expect(half.body).toContain('The first answer.');
    expect(half.body).toContain('data-pending="true"');
    expect(half.body).toContain('Being answered now.');
    expect(half.body).not.toContain('Waiting in line');

    release[1]!('The second answer.');
    await world.services.personalAgent.idle();
    const done = await owner.client.get(address);
    expect(done.body).toContain('The second answer.');
    expect(done.body).not.toContain('data-pending');
    expect(done.body.indexOf('The first answer.')).toBeLessThan(done.body.indexOf('Second question'));
  });

  it('says the agent is unavailable and answers from the records when the agent host is down', async () => {
    const host = agentHost(() => 'never asked', { down: true });
    const world = makeWorld({ github, lab: offlineLab, model: noModel, agents: host.directory }, liveConfig);
    const { client } = liveUser(world, 4242, 'example-user');
    const body = await ask(client, 'Anything new?');
    expect(body).toContain('Outage notice');
    expect(body).toContain(escapeHtml(PERSONAL_OUTAGE_TEXT));
    expect(body).toContain('From the records');
    expect(host.asked).toHaveLength(0);
  });
});
