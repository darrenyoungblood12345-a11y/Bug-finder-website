import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { composeServices, silentLogger } from '../../src/compose.ts';
import type { ServiceOverrides, Services } from '../../src/compose.ts';
import { loadAppConfig } from '../../src/config.ts';
import type { AppConfig } from '../../src/config.ts';
import { buildApp } from '../../src/web/app.ts';
import { FIXTURE_REPOS } from '../../fixtures/manifest.ts';

export const SHOP = FIXTURE_REPOS[0]!;
export const NOTES = FIXTURE_REPOS[1]!;
export const C1 = SHOP.commits[0]!.sha;
export const C2 = SHOP.commits[1]!.sha;
export const C3 = SHOP.commits[2]!.sha;
export const ALL_CHECK_VALUES = ['session-cookie-httponly@1', 'cookie-flags-source@1', 'model-source-review@1'];
export const FIXTURE_BANNER = 'Fixture mode: demo users, repositories and lab. Results are not live; assistants answer from records, not a model.';

export interface World {
  services: Services;
  app: FastifyInstance;
  dir: string;
}

const worlds: World[] = [];

export function fixtureConfig(dir: string): AppConfig {
  return loadAppConfig({ DATA_DIR: dir });
}

export function liveConfig(dir: string): AppConfig {
  const base = fixtureConfig(dir);
  return {
    ...base,
    mode: 'live',
    databasePath: path.join(dir, 'app.db'),
    tokenEncryptionKey: Buffer.alloc(32, 7).toString('base64'),
    github: {
      ...base.github,
      appSlug: 'example-app',
      clientId: 'example-client-id',
      clientSecret: 'example-client-secret-not-real',
      apiBaseUrl: 'https://api.github.example.com',
      webBaseUrl: 'https://github.example.com',
      // As with ALLOWED_GITHUB_LOGINS=*. A test that sets a list is restricted to it.
      anyAccount: true,
    },
    lab: { ...base.lab, url: 'http://lab.example.com', sharedSecret: 'example-shared-secret-not-real-0000000000' },
  };
}

export function makeWorld(overrides: ServiceOverrides = {}, config?: (dir: string) => AppConfig): World {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-web-'));
  const services = composeServices((config ?? fixtureConfig)(dir), { logger: silentLogger, ...overrides });
  services.start();
  const app = buildApp(services);
  const world = { services, app, dir };
  worlds.push(world);
  return world;
}

export async function closeWorlds(): Promise<void> {
  for (const w of worlds.splice(0)) {
    await w.app.close();
    await w.services.close();
    fs.rmSync(w.dir, { recursive: true, force: true });
  }
}

export interface Res {
  status: number;
  body: string;
  headers: Record<string, unknown>;
  location: string | undefined;
  cookies: Array<{ name: string; value: string; httpOnly?: boolean; sameSite?: string; maxAge?: number; expires?: Date; path?: string }>;
  json<T = any>(): T;
}

/** A browser stand-in: keeps cookies between requests. */
export class Client {
  readonly app: FastifyInstance;
  readonly jar = new Map<string, string>();
  constructor(app: FastifyInstance) {
    this.app = app;
  }

  private cookieHeader(): string | undefined {
    if (this.jar.size === 0) return undefined;
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async request(method: 'GET' | 'POST', url: string, options: { form?: Record<string, string | string[]>; json?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const cookie = this.cookieHeader();
    if (cookie) headers['cookie'] = cookie;
    let payload: string | undefined;
    if (options.form) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(options.form)) for (const item of Array.isArray(v) ? v : [v]) params.append(k, item);
      payload = params.toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    } else if (options.json !== undefined) {
      payload = JSON.stringify(options.json);
      headers['content-type'] = 'application/json';
    }
    const res = await this.app.inject({ method, url, headers, payload });
    for (const c of res.cookies as Res['cookies']) {
      const expired = c.maxAge === 0 || (c.expires instanceof Date && c.expires.getTime() < Date.now()) || c.value === '';
      if (expired) this.jar.delete(c.name);
      else this.jar.set(c.name, c.value);
    }
    return {
      status: res.statusCode,
      body: res.body,
      headers: res.headers as Record<string, unknown>,
      location: typeof res.headers.location === 'string' ? res.headers.location : undefined,
      cookies: res.cookies as Res['cookies'],
      json: () => JSON.parse(res.body),
    };
  }

  get(url: string, headers?: Record<string, string>): Promise<Res> {
    return this.request('GET', url, { headers });
  }

  post(url: string, form: Record<string, string | string[]>): Promise<Res> {
    return this.request('POST', url, { form });
  }

  /** The session's CSRF token, read from a signed-in page. */
  async csrf(): Promise<string> {
    return formValue((await this.get('/projects')).body, '_csrf');
  }
}

export function formValue(body: string, name: string): string {
  const match = new RegExp(`name="${name}" value="([^"]*)"`).exec(body);
  if (!match) throw new Error(`no form field ${name}`);
  return match[1]!;
}

export async function signIn(app: FastifyInstance, login = 'fixture-alex'): Promise<Client> {
  const client = new Client(app);
  const page = await client.get('/');
  expect(page.status).toBe(200);
  const res = await client.post('/auth/fixture', { _csrf: formValue(page.body, '_csrf'), login });
  expect(res.status).toBe(303);
  expect(res.location).toBe('/projects');
  return client;
}

/** Adds the repository and returns the project id. */
export async function addProject(client: Client, repoId: number): Promise<string> {
  const res = await client.post('/projects', { _csrf: await client.csrf(), repoId: String(repoId) });
  expect(res.status).toBe(303);
  const id = /^\/projects\/(prj_[0-9a-z]+)$/.exec(res.location ?? '')?.[1];
  if (!id) throw new Error(`unexpected redirect ${res.location}`);
  return id;
}

export interface ReviewForm {
  _csrf: string;
  requestToken: string;
  commitSha: string;
  checks: string[];
}

export async function reviewForm(client: Client, projectId: string, sha: string, checks = ALL_CHECK_VALUES): Promise<ReviewForm> {
  const page = await client.get(`/projects/${projectId}`);
  expect(page.status).toBe(200);
  return { _csrf: formValue(page.body, '_csrf'), requestToken: formValue(page.body, 'requestToken'), commitSha: sha, checks };
}

/** Starts a review through the form and returns the run id. */
export async function startReview(client: Client, projectId: string, sha: string, checks = ALL_CHECK_VALUES): Promise<string> {
  const form = await reviewForm(client, projectId, sha, checks);
  const res = await client.post(`/projects/${projectId}/reviews`, { ...form });
  expect(res.status, res.body).toBe(303);
  const id = /^\/runs\/(run_[0-9a-z]+)$/.exec(res.location ?? '')?.[1];
  if (!id) throw new Error(`unexpected redirect ${res.location}`);
  return id;
}

/** Waits for the in-process lab, then opens the run page (which syncs the run). */
export async function finishRun(world: World, client: Client, runId: string): Promise<Res> {
  await world.services.labEngine!.idle();
  const page = await client.get(`/runs/${runId}`);
  expect(page.status).toBe(200);
  return page;
}

export function userIdOf(world: World, client: Client): string {
  return world.services.auth.authenticate(client.jar.get(world.services.auth.cookieName))!.user.id;
}

export { escapeHtml } from '../../src/web/html.ts';
