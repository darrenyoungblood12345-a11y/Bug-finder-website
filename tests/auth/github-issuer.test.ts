import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createAuthService, githubIssuer } from '../../src/auth/index.ts';
import { composeServices, silentLogger } from '../../src/compose.ts';
import { ConfigError } from '../../src/config.ts';
import { fixedClock } from '../../src/core/clock.ts';
import { lockDatabase } from '../../src/core/database-lock.ts';
import { AccountNotConfirmedError } from '../../src/core/errors.ts';
import { openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { TEST_KEY, WEB, fakeFetch, json, tempDir, testConfig } from '../github/helpers.ts';

function liveConfigFor(apiBaseUrl: string) {
  const base = testConfig({ mode: 'live' });
  return { ...base, github: { ...base.github, apiBaseUrl } };
}

describe('a live database belongs to one GitHub instance', () => {
  it('records the instance on first start and refuses another one afterwards', () => {
    const file = path.join(tempDir('bf-issuer'), 'app.db');
    const clock = fixedClock();
    let store = openStore({ path: file, clock });
    createAuthService({ config: liveConfigFor('https://api.github.com'), store, clock });
    store.close();

    store = openStore({ path: file, clock });
    // The same instance, spelled with a trailing slash, still matches.
    expect(() => createAuthService({ config: liveConfigFor('https://API.github.com/'), store, clock })).not.toThrow();
    let error: unknown;
    try {
      createAuthService({ config: liveConfigFor('https://github.example.com/api/v3'), store, clock });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toMatch(/belongs to the GitHub instance at https:\/\/api\.github\.com, but GITHUB_API_BASE_URL is now https:\/\/github\.example\.com\/api\/v3/);
    // Refusing changed nothing: the database still names the first instance.
    expect(store.bindGitHubIssuer('https://other.example.com')).toBe('https://api.github.com');
    store.close();
  });

  it('upgrades an existing database with users and adopts the configured instance', () => {
    const file = path.join(tempDir('bf-issuer'), 'app.db');
    const index = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE instance_settings'));
    expect(index).toBeGreaterThan(0);
    const raw = new Database(file);
    for (const sql of MIGRATIONS.slice(0, index)) raw.exec(sql);
    raw.pragma(`user_version = ${index}`);
    raw.prepare("INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at) VALUES ('usr_existing00001', 4242, 'example-dev', 'Example', 0, '2026-01-01T00:00:00.000Z')").run();
    raw.close();

    const clock = fixedClock();
    const store = openStore({ path: file, clock });
    expect(store.getUser('usr_existing00001')).toMatchObject({ githubUserId: 4242, login: 'example-dev' });
    expect(() => createAuthService({ config: liveConfigFor('https://api.github.com'), store, clock })).not.toThrow();
    expect(() => createAuthService({ config: liveConfigFor('https://github.example.com/api/v3'), store, clock })).toThrow(ConfigError);
    store.close();
  });

  it('refuses to start at all, so sessions and tokens of the first instance are never used with another', async () => {
    const dataDir = tempDir('bf-issuer');
    const gh = fakeFetch(() => json({}, 500));
    const compose = (apiBaseUrl: string) => {
      const base = liveConfigFor(apiBaseUrl);
      const config = { ...base, dataDir, databasePath: path.join(dataDir, 'app.db'), lab: { ...base.lab, url: 'http://127.0.0.1:9', sharedSecret: 'x'.repeat(32) } };
      return composeServices(config, { clock: fixedClock(), logger: silentLogger, fetch: gh.fetch });
    };
    const first = compose('https://api.github.com');
    const user = first.store.upsertGitHubUser({ githubUserId: 4242, login: 'example-dev', displayName: 'Example' });
    const { cookieValue } = first.auth.createSession(user.id);
    await first.close();

    expect(() => compose('https://github.example.com/api/v3')).toThrow(ConfigError);
    expect(gh.calls).toEqual([]);

    // Setting the address back gives the same people their sessions again.
    const again = compose('https://api.github.com');
    expect(again.auth.authenticate(cookieValue)?.user.id).toBe(user.id);
    await again.close();
  });

  it('keeps everybody signed in when the instance was on record before accounts carried it', () => {
    const { file, cookie } = existingDatabase({ recorded: PUBLIC });
    const { auth, store } = started(file, PUBLIC);
    expect(auth.authenticate(cookie)?.user.id).toBe(USER);
    expect(store.getGitHubToken(USER)).not.toBeNull();
    // Whatever the account is called by now.
    expect(store.upsertGitHubUser({ githubUserId: 4242, login: 'renamed', displayName: 'Example' }).id).toBe(USER);
    store.close();
  });

  it('is not bound in fixture mode', () => {
    const file = path.join(tempDir('bf-issuer'), 'fixture.db');
    const clock = fixedClock();
    const store = openStore({ path: file, clock });
    createAuthService({ config: testConfig({ mode: 'fixture', publicBaseUrl: 'http://localhost:3000' }), store, clock });
    expect(store.bindGitHubIssuer('https://api.github.com')).toBe('https://api.github.com');
    store.close();
  });

  it('spells an instance one way', () => {
    expect(githubIssuer('https://API.GitHub.com/')).toBe('https://api.github.com');
    expect(githubIssuer('https://github.example.com/api/v3//')).toBe('https://github.example.com/api/v3');
  });
});

const PUBLIC = 'https://api.github.com';
const ENTERPRISE = 'https://github.example.com/api/v3';
const USER = 'usr_existing00001';

/** A database of the version before accounts carried their instance, or (`recorded` null) before any was recorded: one account, signed in. */
function existingDatabase(options: { recorded: string | null }) {
  const file = path.join(tempDir('bf-issuer'), 'app.db');
  const before = (what: string) => MIGRATIONS.findIndex((sql) => sql.includes(what));
  const version = options.recorded === null ? before('CREATE TABLE instance_settings') : before('ADD COLUMN github_issuer');
  expect(version).toBeGreaterThan(0);
  const raw = new Database(file);
  for (const sql of MIGRATIONS.slice(0, version)) raw.exec(sql);
  raw.pragma(`user_version = ${version}`);
  raw.prepare("INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at) VALUES (?, 4242, 'example-dev', 'Example', 0, '2026-01-01T00:00:00.000Z')").run(USER);
  const cookie = 'c'.repeat(43);
  raw.prepare("INSERT INTO sessions VALUES (?, ?, 'csrf', '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')").run(createHash('sha256').update(cookie).digest('hex'), USER);
  raw.prepare("INSERT INTO github_tokens VALUES (?, 'v1.not-a-real-token', NULL, NULL, NULL, '2026-01-01T00:00:00.000Z')").run(USER);
  if (options.recorded !== null) raw.prepare("INSERT INTO instance_settings VALUES ('github_issuer', ?)").run(options.recorded);
  raw.close();
  return { file, cookie };
}

/** The site started on it, with a GitHub that signs in the account it is told to. */
function started(file: string, apiBaseUrl: string) {
  const clock = fixedClock();
  const store = openStore({ path: file, clock });
  let account: unknown = null;
  const gh = fakeFetch((req) => {
    if (req.url.href === `${WEB}/login/oauth/access_token`) return json({ access_token: 'ghu_FAKEaccess', token_type: 'bearer' });
    return req.url.href === `${apiBaseUrl}/user` ? json(account) : json({}, 404);
  });
  const auth = createAuthService({ config: liveConfigFor(apiBaseUrl), store, clock, fetch: gh.fetch });
  const signIn = (id: number, login: string) => {
    account = { id, login, name: login };
    const { redirectUrl, stateCookie } = auth.beginGitHubLogin();
    return auth.completeGitHubLogin({ code: 'c', state: new URL(redirectUrl).searchParams.get('state')!, stateCookieValue: stateCookie.value });
  };
  return { store, auth, signIn };
}

describe('accounts from before the instance was recorded', () => {
  // The address can have been changed in either direction, or not at all: the database cannot tell.
  it.each([PUBLIC, ENTERPRISE])('are not handed to whoever has their number on %s', async (instance) => {
    const { file, cookie } = existingDatabase({ recorded: null });
    const { store, auth, signIn } = started(file, instance);
    // Not even the open session or the stored token is used before the account is known.
    expect(auth.authenticate(cookie)).toBeNull();
    expect(store.getGitHubToken(USER)).toBeNull();
    await expect(signIn(4242, 'somebody-else')).rejects.toThrow(AccountNotConfirmedError);
    expect(store.getUser(USER)).toMatchObject({ login: 'example-dev', displayName: 'Example' });
    expect(auth.authenticate(cookie)).toBeNull();
    // A number that is new here is simply a new account.
    expect((await signIn(7, 'somebody-else')).id).not.toBe(USER);
    store.close();
  });

  it('go on for the same person, who signs in once more', async () => {
    const { file, cookie } = existingDatabase({ recorded: null });
    const { store, auth, signIn } = started(file, ENTERPRISE);
    expect((await signIn(4242, 'Example-Dev')).id).toBe(USER);
    expect(auth.authenticate(auth.createSession(USER).cookieValue)?.user.id).toBe(USER);
    expect(store.getGitHubToken(USER)).not.toBeNull();
    // A session from before stays over; from now on the number alone is enough.
    expect(auth.authenticate(cookie)).toBeNull();
    expect((await signIn(4242, 'renamed')).id).toBe(USER);
    store.close();
  });

  it('are not opened by a site that still runs with the wrong address when the right one is confirmed', async () => {
    const { file } = existingDatabase({ recorded: null });
    const wrong = started(file, PUBLIC);
    const operator = openStore({ path: file, clock: fixedClock() });
    expect(operator.confirmGitHubIssuer(ENTERPRISE)).toBe(1);
    operator.close();
    await expect(wrong.signIn(4242, 'somebody-else')).rejects.toThrow(AccountNotConfirmedError);
    await expect(wrong.signIn(7, 'somebody-else')).rejects.toThrow(AccountNotConfirmedError);
    expect(wrong.store.getUser(USER)).toMatchObject({ login: 'example-dev' });
    // Regression: it opened the sessions of the right instance's people, and sent their tokens to the wrong one.
    const right = started(file, ENTERPRISE);
    expect((await right.signIn(4242, 'example-dev')).id).toBe(USER);
    const cookie = right.auth.createSession(USER).cookieValue;
    expect(right.auth.authenticate(cookie)?.user.id).toBe(USER);
    expect(right.store.getGitHubToken(USER)).not.toBeNull();
    const token = right.store.getGitHubToken(USER)!;
    right.store.close();
    expect(wrong.auth.authenticate(cookie)).toBeNull();
    expect(wrong.store.getGitHubToken(USER)).toBeNull();
    expect(() => wrong.store.putGitHubToken(token)).toThrow(AccountNotConfirmedError);
    wrong.store.close();
    // Nobody of the wrong instance was stored as one of the right one.
    const { store, signIn } = started(file, ENTERPRISE);
    expect((await signIn(4242, 'example-dev')).id).toBe(USER);
    store.close();
  });

  it('are confirmed by the operator all at once, also after a first start with a wrong address', async () => {
    const { file } = existingDatabase({ recorded: null });
    started(file, PUBLIC).store.close();
    expect(() => started(file, ENTERPRISE)).toThrow(/confirm-instance/);
    const env = {
      PATH: process.env['PATH'],
      APP_MODE: 'live',
      DATA_DIR: path.dirname(file),
      PUBLIC_BASE_URL: 'https://bugs.example.com',
      SESSION_SECRET: 'not-a-real-session-secret-not-a-real-session-secret',
      TOKEN_ENCRYPTION_KEY: TEST_KEY,
      GITHUB_APP_SLUG: 'example-app',
      GITHUB_CLIENT_ID: 'Iv1.fake',
      GITHUB_CLIENT_SECRET: 'fake-client-secret',
      GITHUB_WEB_BASE_URL: WEB,
      ALLOWED_GITHUB_LOGINS: 'example-dev',
      APPROVED_REPOS: 'example-org/repo',
      LAB_URL: 'http://127.0.0.1:9',
      LAB_SHARED_SECRET: 'not-a-real-lab-secret-not-a-real-lab-secret',
    };
    const script = path.resolve(import.meta.dirname, '../../src/github/confirm-instance.ts');
    const confirm = (apiBaseUrl: string) => spawnSync(process.execPath, [script], { env: { ...env, GITHUB_API_BASE_URL: apiBaseUrl }, encoding: 'utf8' });
    // Regression: the correction was made under a running website, which went on with the wrong address.
    const website = lockDatabase(file);
    const beside = confirm(ENTERPRISE);
    expect(beside.status).toBe(1);
    expect(beside.stderr).toContain('Nothing was changed: the website has to be stopped first');
    expect(beside.stderr).toContain(`process ${process.pid}`);
    website.release();
    expect(() => started(file, ENTERPRISE)).toThrow(/confirm-instance/);

    const done = confirm(ENTERPRISE);
    expect(done.stderr).not.toMatch(/error/i);
    expect(done.stdout).toContain(`The accounts stored here are of ${ENTERPRISE} (1 confirmed now).`);
    expect(done.status).toBe(0);
    // It leaves no lock behind for the website that starts next.
    lockDatabase(file).release();
    const { store, signIn } = started(file, ENTERPRISE);
    expect((await signIn(4242, 'renamed-long-ago')).id).toBe(USER);
    store.close();

    // Once accounts are known to be of one instance, the command does not move them to another.
    fs.renameSync(file, `${file}.aside`);
    expect(confirm(ENTERPRISE).stderr).toContain('There is no database at');
    expect(fs.existsSync(file)).toBe(false);
    fs.renameSync(`${file}.aside`, file);
    const refused = confirm(PUBLIC);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(`have signed in with ${ENTERPRISE}`);
    const again = started(file, ENTERPRISE);
    expect(again.store.getUser(USER)?.login).toBe('renamed-long-ago');
    again.store.close();
  });
});
