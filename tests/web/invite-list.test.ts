import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../../src/config.ts';
import { AccountNotConfirmedError, NotInvitedError } from '../../src/core/errors.ts';
import type { AuthService } from '../../src/core/ports.ts';
import { Client, closeWorlds, liveConfig, makeWorld } from './helpers.ts';

afterEach(closeWorlds);

const withList =
  (allowedLogins: string[]) =>
  (dir: string): AppConfig => {
    const config = liveConfig(dir);
    return { ...config, github: { ...config.github, allowedLogins } };
  };

describe('invite list on the live site', () => {
  it('answers 403 with a fixed message when GitHub sign-in ends for an account that is not invited', async () => {
    const world = makeWorld({}, withList(['someone-else']));
    (world.services.auth as { completeGitHubLogin: AuthService['completeGitHubLogin'] }).completeGitHubLogin = async () => {
      throw new NotInvitedError();
    };
    const client = new Client(world.app);
    const response = await client.get('/auth/github/callback?code=abc&state=x');
    expect(response.status).toBe(403);
    expect(response.body).toContain('not on the invite list');
    expect(response.body).not.toContain('someone-else');
  });

  it('answers 403 and says what the operator can do when the account cannot be matched to the one on record', async () => {
    const world = makeWorld({}, withList(['someone-else']));
    (world.services.auth as { completeGitHubLogin: AuthService['completeGitHubLogin'] }).completeGitHubLogin = async () => {
      throw new AccountNotConfirmedError();
    };
    const response = await new Client(world.app).get('/auth/github/callback?code=abc&state=x');
    expect(response.status).toBe(403);
    expect(response.body).toContain('src/github/confirm-instance.ts');
  });

  it('treats a session of an account that is off the list as signed out, on pages and on the API', async () => {
    const world = makeWorld({}, withList(['someone-else']));
    const user = world.services.store.upsertGitHubUser({ githubUserId: 4242, login: 'example-user', displayName: 'Example' });
    const { cookieValue } = world.services.auth.createSession(user.id);
    const client = new Client(world.app);
    client.jar.set(world.services.auth.cookieName, cookieValue);
    expect((await client.get('/api/v1/projects')).status).toBe(401);
    const page = await client.get('/projects');
    expect(page.status).toBe(303);
    expect(page.location).toBe('/');
  });
});
