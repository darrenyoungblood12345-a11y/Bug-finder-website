import { afterEach, describe, expect, it } from 'vitest';
import { GitHubAuthRequiredError, InferenceUnavailableError } from '../../src/core/errors.ts';
import type { GitHubProvider, LabAdapter, ModelClient } from '../../src/core/ports.ts';
import { Client, FIXTURE_BANNER, closeWorlds, liveConfig, makeWorld } from './helpers.ts';

afterEach(closeWorlds);

const INSTALL_URL = 'https://github.example.com/apps/example-app/installations/new';

function fakeGitHub(overrides: Partial<GitHubProvider> = {}): GitHubProvider {
  return {
    mode: 'live',
    installUrl: () => INSTALL_URL,
    async listAuthorizedRepos() {
      return { installationCount: 0, repos: [], notApproved: [] };
    },
    async checkRepoAccess() {
      return null;
    },
    async listCommits() {
      return [];
    },
    async getCommit() {
      return null;
    },
    async compareCommits() {
      return 'unknown';
    },
    async commitsSince() {
      return { relation: 'unknown', count: null };
    },
    async prepareSnapshot() {
      throw new Error('not used');
    },
    async discardSnapshot() {},
    ...overrides,
  };
}

const offlineLab: LabAdapter = {
  async health() {
    return { online: false, detail: 'not reachable in tests' };
  },
  async submit() {
    throw new Error('not used');
  },
  async status() {
    return null;
  },
  async cancel() {
    return null;
  },
};

const noModel: ModelClient = {
  describe: () => ({ configured: false, model: null, contextTokens: 1_048_576, maxOutputTokens: 4096, replyReserveTokens: 4096 }),
  available: async () => false,
  chat: async () => {
    throw new InferenceUnavailableError();
  },
  estimateTokens: (text) => Math.ceil(text.length / 3.5),
};

function liveWorld(github: GitHubProvider = fakeGitHub()) {
  return makeWorld({ github, lab: offlineLab, model: noModel }, liveConfig);
}

/** Signs a GitHub user in directly through the services (the OAuth exchange is tested in the auth module). */
function signInLive(world: ReturnType<typeof liveWorld>): Client {
  const user = world.services.store.upsertGitHubUser({ githubUserId: 4242, login: 'example-user', displayName: 'Example User' });
  const { cookieValue } = world.services.auth.createSession(user.id);
  const client = new Client(world.app);
  client.jar.set(world.services.auth.cookieName, cookieValue);
  return client;
}

describe('live mode', () => {
  it('shows the GitHub sign-in link and no fixture buttons', async () => {
    const world = liveWorld();
    const client = new Client(world.app);
    const page = await client.get('/');
    expect(page.status).toBe(200);
    expect(page.body).toContain('href="/auth/github"');
    expect(page.body).toContain('Sign in with GitHub');
    expect(page.body).toContain('installing the GitHub App');
    expect(page.body).not.toContain('/auth/fixture');
    expect(page.body).not.toContain(FIXTURE_BANNER);

    const fixtureLogin = await client.post('/auth/fixture', { login: 'fixture-alex', _csrf: 'x'.repeat(43) });
    expect(fixtureLogin.status).toBe(403);

    const begin = await client.get('/auth/github');
    expect(begin.status).toBe(302);
    expect(begin.location?.startsWith('https://github.example.com/login/oauth/authorize?')).toBe(true);
    const state = begin.cookies.find((c) => c.name === 'bf_oauth_state')!;
    expect(state.httpOnly).toBe(true);
    expect(state.sameSite).toBe('Lax');

    const callback = await client.get('/auth/github/callback?code=abc&state=wrong');
    expect(callback.status).toBe(400);
    expect(callback.body).toContain('Sign in with GitHub');
    expect(callback.cookies.some((c) => c.name === 'bf_oauth_state' && c.value === '')).toBe(true);

    expect((await client.get('/healthz')).json()).toEqual({ ok: true, mode: 'live' });
  });

  it('explains the missing installation with a link to install the app', async () => {
    const world = liveWorld();
    const client = signInLive(world);
    const page = await client.get('/projects');
    expect(page.status).toBe(200);
    expect(page.body).toContain('The GitHub App is not installed on any of your repositories yet');
    expect(page.body).toContain(`href="${INSTALL_URL}"`);
    expect(page.body).not.toContain(FIXTURE_BANNER);
  });

  it('distinguishes an expired GitHub sign-in from GitHub being unavailable', async () => {
    const expired = liveWorld(
      fakeGitHub({
        async listAuthorizedRepos() {
          throw new GitHubAuthRequiredError();
        },
      }),
    );
    const page = await signInLive(expired).get('/projects');
    expect(page.status).toBe(200);
    expect(page.body).toContain('Sign in with GitHub again');

    const down = liveWorld(
      fakeGitHub({
        async listAuthorizedRepos() {
          throw new Error('network down');
        },
      }),
    );
    const downPage = await signInLive(down).get('/projects');
    expect(downPage.status).toBe(200);
    expect(downPage.body).toContain('GitHub is unavailable right now');
  });
});
