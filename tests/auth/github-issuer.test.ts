import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createAuthService, githubIssuer } from '../../src/auth/index.ts';
import { composeServices, silentLogger } from '../../src/compose.ts';
import { ConfigError } from '../../src/config.ts';
import { fixedClock } from '../../src/core/clock.ts';
import { openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { fakeFetch, json, tempDir, testConfig } from '../github/helpers.ts';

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
