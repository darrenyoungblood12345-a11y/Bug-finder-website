import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OUTAGE_TEXT } from '../../src/assistant/index.ts';
import { createAuthService } from '../../src/auth/index.ts';
import { AGENT_STOP_LIMIT_MS } from '../../src/compose.ts';
import { loadAppConfig } from '../../src/config.ts';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import type { AgentDirectory, LabAdapter, ModelClient } from '../../src/core/ports.ts';
import { openStore } from '../../src/db/index.ts';
import { PERSONAL_STOPPED_TEXT } from '../../src/personal-agent/index.ts';
import { GATEWAY, MANAGER, MANAGER_SECRET, SHARED_KEY, fakeHost } from '../hermes/helpers.ts';
import type { FakeHost, RunEnd } from '../hermes/helpers.ts';
import { closeWorlds, formValue, liveConfig, makeWorld } from './helpers.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const cleanups: Array<() => void> = [];
afterEach(async () => {
  vi.useRealTimers();
  await closeWorlds();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** The in-memory agent host of the other tests, behind a real port: /gateway and /manager. */
async function serve(host: FakeHost): Promise<string> {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const target = (req.url ?? '').replace(/^\/gateway/, GATEWAY).replace(/^\/manager/, MANAGER);
    const answer = await host.fetch(target, { method: req.method, headers: { authorization: req.headers.authorization ?? '' }, ...(body ? { body } : {}) });
    res.writeHead(answer.status, { 'content-type': 'application/json' }).end(await answer.text());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function until(what: string, test: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (await test()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`waited in vain for: ${what}`);
}

/** A live site's settings and database, with one signed-in user, ready to be started as its own process. */
async function liveSite(host: FakeHost) {
  const agentHost = await serve(host);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-shutdown-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const env = {
    PATH: process.env['PATH'],
    APP_MODE: 'live',
    PORT: String(port),
    DATA_DIR: dir,
    SESSION_SECRET: 'example-session-secret-not-real-0000000000',
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    GITHUB_APP_SLUG: 'example-app',
    GITHUB_CLIENT_ID: 'example-client-id',
    GITHUB_CLIENT_SECRET: 'example-client-secret-not-real',
    GITHUB_API_BASE_URL: agentHost,
    GITHUB_WEB_BASE_URL: agentHost,
    ALLOWED_GITHUB_LOGINS: 'example-user',
    APPROVED_REPOS: 'example-user/api',
    LAB_URL: agentHost,
    LAB_SHARED_SECRET: 'example-shared-secret-not-real-0000000000',
    HERMES_BASE_URL: `${agentHost}/gateway`,
    HERMES_API_KEY: SHARED_KEY,
    AGENT_MANAGER_URL: `${agentHost}/manager`,
    AGENT_MANAGER_SECRET: MANAGER_SECRET,
  };
  const config = loadAppConfig(env);
  const store = openStore({ path: config.databasePath });
  const auth = createAuthService({ config, store });
  const user = store.upsertGitHubUser({ githubUserId: 4242, login: 'example-user', displayName: 'Example' });
  const project = store.createProject({ userId: user.id, mode: 'live', repoId: 1, repoFullName: 'example-user/api', installationId: 7, defaultBranch: 'main' });
  const cookie = `${auth.cookieName}=${auth.createSession(user.id).cookieValue}`;
  store.close();

  const url = `http://127.0.0.1:${port}`;
  interface SiteProcess { child: ChildProcess; exited: Promise<number | null>; output: () => string }
  function run(settings: Record<string, string> = {}): SiteProcess {
    let output = '';
    const child = spawn(process.execPath, ['src/server.ts'], { cwd: ROOT, env: { ...env, ...settings }, stdio: ['ignore', 'pipe', 'pipe'] });
    cleanups.push(() => child.kill('SIGKILL'));
    child.stdout!.on('data', (d) => (output += d));
    child.stderr!.on('data', (d) => (output += d));
    const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
    return { child, exited, output: () => output };
  }
  async function start(): Promise<SiteProcess> {
    const site = run();
    await until(`the site to listen (${site.output()})`, () => site.output().includes('listening on'));
    return site;
  }
  async function post(where: string, question: string): Promise<Response> {
    const page = await (await fetch(`${url}/agent`, { headers: { cookie } })).text();
    return fetch(`${url}${where}`, { method: 'POST', redirect: 'manual', headers: { cookie }, body: new URLSearchParams({ _csrf: formValue(page, '_csrf'), question }) });
  }
  return { dir, run, start, post, user, project, open: () => openStore({ path: config.databasePath }) };
}

describe('the site process', () => {
  it('gives every accepted question its answer and stops the run in progress before it exits on SIGTERM', { timeout: 40_000 }, async () => {
    const host = fakeHost();
    host.answer = () => new Promise<RunEnd>(() => undefined); // an answer that takes longer than the site lives
    const site = await liveSite(host);
    const { child, exited, output } = await site.start();
    for (const question of ['first question', 'second question']) expect((await site.post('/agent/ask', question)).status).toBe(303);
    await until('the first question to reach the agent host', () => host.runStarts().length === 1);
    // This request stays open until its answer is there, which must not hold up the end of the site.
    const held = site.post(`/projects/${site.project.id}/assistant/ask`, 'question to the project agent').then((r) => r.status, () => 0);
    await new Promise((resolve) => setTimeout(resolve, 300));

    child.kill('SIGTERM');
    expect(await exited, output()).toBe(0);
    expect(await held).toBe(303);

    const [run] = [...host.runs.values()];
    expect(host.stops).toEqual([run!.id]);
    expect(host.deletedSessions).toEqual([run!.id]);
    const store = site.open();
    const messages = store.listPersonalAgentMessages(site.user.id);
    for (const question of messages.filter((m) => m.role === 'user')) {
      const replies = messages.filter((m) => m.role === 'assistant' && m.turnId === question.turnId);
      expect(replies.map((m) => m.source), question.content).toEqual(['records']);
      expect(replies[0]!.content.startsWith(PERSONAL_STOPPED_TEXT)).toBe(true);
    }
    expect(messages).toHaveLength(4);
    expect(store.listAssistantMessages(site.user.id, site.project.id).map((m) => m.source)).toEqual(['user', 'outage', 'records']);
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });

  it('cleans up, when it starts, the run it left behind when it was killed, and does not ask the question again', { timeout: 40_000 }, async () => {
    const host = fakeHost();
    host.answer = () => new Promise<RunEnd>(() => undefined);
    const site = await liveSite(host);
    const first = await site.start();
    expect((await site.post('/agent/ask', 'lost question')).status).toBe(303);
    await until('the question to reach the agent host', () => host.calls.some((c) => c.method === 'GET' && /\/v1\/runs\/run_/.test(c.path)));
    first.child.kill('SIGKILL');
    await first.exited;
    const [run] = [...host.runs.values()];
    expect(run!.status).toBe('running');

    const second = await site.start();
    await until('the run to be cleaned up', () => host.deletedSessions.includes(run!.id));
    expect(host.stops).toEqual([run!.id]);
    expect(host.runStarts()).toHaveLength(1);
    second.child.kill('SIGTERM');
    expect(await second.exited, second.output()).toBe(0);
  });

  it('refuses to start beside another one on the same database, and leaves the answer in progress alone', { timeout: 40_000 }, async () => {
    const host = fakeHost();
    let finish: (end: RunEnd) => void = () => undefined;
    host.answer = () => new Promise<RunEnd>((resolve) => (finish = resolve));
    const site = await liveSite(host);
    const first = await site.start();
    expect((await site.post('/agent/ask', 'a question that takes a while')).status).toBe(303);
    await until('the question to reach the agent host', () => host.runStarts().length === 1);
    const [run] = [...host.runs.values()];

    // On the same port and on one of its own, where nothing but the lock is in its way.
    for (const second of [site.run(), site.run({ PORT: String(await freePort()) })]) {
      expect(await second.exited, second.output()).toBe(1);
      expect(second.output()).toContain(`Another website (process ${first.child.pid}) holds`);
      expect(second.output()).toContain('stop it first');
    }
    expect(host.stops).toEqual([]);
    expect(host.deletedSessions).toEqual([]);

    finish('the whole answer');
    const store = site.open();
    await until('the answer to be stored', () => store.listPersonalAgentMessages(site.user.id).length === 2);
    expect(store.listPersonalAgentMessages(site.user.id)[1]).toMatchObject({ role: 'assistant', source: 'agent' });
    store.close();
    expect(run!.status).toBe('completed');

    first.child.kill('SIGTERM');
    expect(await first.exited, first.output()).toBe(0);
    expect(fs.readdirSync(site.dir).filter((name) => name.endsWith('.lock'))).toEqual([]);
  });
});

describe('stopping the services', () => {
  const lab: LabAdapter = {
    health: async () => ({ online: false, detail: 'not reachable in tests' }),
    submit: async () => {
      throw new Error('not used');
    },
    status: async () => null,
    cancel: async () => null,
  };
  const model: ModelClient = {
    describe: () => ({ configured: true, model: 'stand-in', contextTokens: 1_048_576, maxOutputTokens: 4096, replyReserveTokens: 4096 }),
    available: async () => true,
    estimateTokens: (text) => Math.ceil(text.length / 3.5),
    // Never answers; ends only when it is told to.
    chat: (request) => new Promise((_resolve, reject) => request.signal!.addEventListener('abort', () => reject(new InferenceUnavailableError('cancelled')))),
  };

  it('does not wait for the bare model: the question gets its answer from the records before the database closes', async () => {
    const { services } = makeWorld({ lab, model, agents: null }, liveConfig);
    const { store } = services;
    const user = store.upsertGitHubUser({ githubUserId: 4242, login: 'example-user', displayName: 'Example' });
    const project = store.createProject({ userId: user.id, mode: 'live', repoId: 1, repoFullName: 'example-user/api', installationId: 7, defaultBranch: 'main' });
    void services.assistant.ask(user, project.id, 'How are we doing?'); // whoever asked has closed the page since
    await services.stopAnswering();
    expect(store.listAssistantMessages(user.id, project.id).map((m) => m.source)).toEqual(['user', 'outage', 'records']);
    expect(store.listAssistantMessages(user.id, project.id)[1]!.content).toBe(OUTAGE_TEXT);
  });

  it('gives an agent host that does not react a limited time', async () => {
    const unused = async () => {
      throw new Error('not used');
    };
    const agents: AgentDirectory = { describe: () => ({ configured: true, kind: 'hermes' }), available: async () => true, clientFor: unused, personalClientFor: unused, stop: () => new Promise(() => undefined) };
    const { services } = makeWorld({ lab, model, agents }, liveConfig);
    vi.useFakeTimers();
    let stopped = false;
    const done = services.stopAnswering().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(AGENT_STOP_LIMIT_MS - 1);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
  });
});
