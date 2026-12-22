/**
 * End-to-end test against a real Hermes Agent install. Skipped unless REAL_HERMES_BIN names
 * the `hermes` command, for example:
 *   REAL_HERMES_BIN=/path/to/venv/bin/hermes npx vitest run tests/hermes/real-hermes.test.ts
 *
 * It starts a real Hermes gateway on a throwaway home, the agent manager, and a stand-in
 * model server, then drives them through the website's own assistant service. Nothing in it
 * touches an existing Hermes home.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_OUTAGE_TEXT, createAssistantService } from '../../src/assistant/index.ts';
import type { AgentDirectory, AssistantService } from '../../src/core/ports.ts';
import { createHermesAgents } from '../../src/hermes/agents.ts';
import { createHermesAgentClient } from '../../src/hermes/client.ts';
import { AGENT_MARKER_FILE, createAgentProvisioner, createManagerServer, defaultHermesRun } from '../../src/hermes/manager.ts';
import { agentNameFor, personalAgentNameFor } from '../../src/hermes/names.ts';
import { SHA_1, addRun, failResult, fakeModel, fakeReviews, world } from '../assistant/helpers.ts';
import type { World } from '../assistant/helpers.ts';
import { MANAGER_SECRET } from './helpers.ts';

const HERMES_BIN = process.env.REAL_HERMES_BIN;
const TEMPLATE = 'bugfinder-template';
const GATEWAY_KEY = 'example-gateway-key-not-real-000000000000';
const DEPLOY = path.resolve(import.meta.dirname, '../../deploy/hermes');

interface ModelRequest {
  tools: string[];
  system: string;
  messages: Array<{ role: string; content: string }>;
  bytes: number;
}

/** A stand-in model server. Asked to "REMEMBER: x", it calls the agent's memory tool once. */
function startModel(port: number, seen: ModelRequest[], probes: string[] = []): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      if (req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'local-model', object: 'model' }] }));
      }
      // Hermes also probes other routes (for example an Ollama-style model lookup). Only chat counts.
      if (!req.url?.endsWith('/chat/completions')) {
        probes.push(`${req.method} ${req.url}`);
        res.statusCode = 404;
        return res.end('{}');
      }
      let parsed: any = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        // answered below as an empty conversation
      }
      const messages: Array<{ role: string; content: unknown }> = parsed.messages ?? [];
      const text = (m: { content: unknown } | undefined) => (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? ''));
      seen.push({
        tools: (parsed.tools ?? []).map((t: any) => t.function?.name),
        system: messages.filter((m) => m.role === 'system').map(text).join('\n'),
        messages: messages.map((m) => ({ role: m.role, content: text(m) })),
        bytes: Buffer.byteLength(body),
      });
      const lastUser = text(messages.filter((m) => m.role === 'user').at(-1));
      const remember = /Question: .*REMEMBER: (.+)$/m.exec(lastUser);
      const toolDone = messages.some((m) => m.role === 'tool');
      if (/Question: .*SLOW/.test(lastUser)) await new Promise((resolve) => setTimeout(resolve, 8000));
      if (res.destroyed) return;
      const toolCall = remember && !toolDone ? [{ index: 0, id: 'call_memory_1', type: 'function', function: { name: 'memory', arguments: JSON.stringify({ action: 'add', target: 'user', content: remember[1] }) } }] : null;
      const content = toolCall ? null : toolDone ? 'Noted. I will keep that in mind.' : /Question: .*EMPTYANSWER/.test(lastUser) ? '' : 'The records show what the lab observed.';
      const finish = toolCall ? 'tool_calls' : 'stop';
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (delta: unknown, finish_reason: string | null = null) =>
          res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'local-model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
        chunk({ role: 'assistant', content: toolCall ? null : '', ...(toolCall ? { tool_calls: toolCall } : {}) });
        if (content) chunk({ content });
        chunk({}, finish);
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'local-model', choices: [], usage })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', model: 'local-model', choices: [{ index: 0, message: { role: 'assistant', content, ...(toolCall ? { tool_calls: toolCall } : {}) }, finish_reason: finish }], usage }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const stop = (server: http.Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

describe.skipIf(!HERMES_BIN)('with a real Hermes install', () => {
  const bin = HERMES_BIN as string;
  let root: string;
  let hermesHome: string;
  let modelPort: number;
  let gatewayUrl: string;
  let managerUrl: string;
  let env: NodeJS.ProcessEnv;
  let model: http.Server;
  let gateway: ChildProcess;
  let gatewayLog = '';
  let manager: ReturnType<typeof createManagerServer>;
  let agents: AgentDirectory;
  let assistant: AssistantService;
  let w: World;
  const seen: ModelRequest[] = [];
  const bareModel = fakeModel();
  const logged: string[] = [];
  const logger = { info: () => undefined, warn: (m: string) => logged.push(m), error: (m: string) => logged.push(m) };
  const homeOf = (userId: string, projectId: string) => path.join(hermesHome, 'profiles', agentNameFor(userId, projectId));
  const memoryOf = (dir: string) => {
    const memories = path.join(dir, 'memories');
    if (!fs.existsSync(memories)) return '';
    return fs.readdirSync(memories).map((f) => fs.readFileSync(path.join(memories, f), 'utf8')).join('\n');
  };
  const agentHomes = () => fs.readdirSync(path.join(hermesHome, 'profiles')).filter((name) => name.startsWith('bf-'));
  const directory = (timeoutMs: number) =>
    createHermesAgents({
      hermes: { baseUrl: gatewayUrl, apiKey: GATEWAY_KEY, agentKeySecret: null, managerUrl, managerSecret: MANAGER_SECRET, managerTimeoutMs: 150_000 },
      model: { contextTokens: 1_048_576, maxOutputTokens: 4096, timeoutMs },
      logger,
    });
  /** What Hermes has stored of an agent's conversations. */
  async function storedSessions(agent: string): Promise<unknown[]> {
    const response = await fetch(`${gatewayUrl}/p/${agent}/api/sessions`, { headers: { authorization: `Bearer ${GATEWAY_KEY}` } });
    expect(response.status).toBe(200);
    return ((await response.json()) as { data: unknown[] }).data;
  }

  async function startGateway(): Promise<void> {
    gatewayLog = '';
    gateway = spawn(bin, ['gateway', 'run'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    gateway.stdout?.on('data', (d) => (gatewayLog += d));
    gateway.stderr?.on('data', (d) => (gatewayLog += d));
    const deadline = Date.now() + 90_000;
    for (;;) {
      try {
        if ((await fetch(`${gatewayUrl}/health`)).ok) return;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline || gateway.exitCode !== null) throw new Error(`the Hermes gateway did not start:\n${gatewayLog.slice(-3000)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  async function stopGateway(): Promise<void> {
    if (!gateway || gateway.exitCode !== null) return;
    gateway.kill('SIGTERM');
    await new Promise<void>((resolve) => gateway.once('exit', () => resolve()));
  }

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-real-hermes-'));
    hermesHome = path.join(root, 'hermes-home');
    const userHome = path.join(root, 'user-home');
    fs.mkdirSync(hermesHome, { recursive: true });
    fs.mkdirSync(userHome, { recursive: true });
    modelPort = await freePort();
    const gatewayPort = await freePort();
    gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
    model = await startModel(modelPort, seen);

    // The default home, from the files in deploy/hermes, pointed at the stand-in model.
    const pointAtModel = (yaml: string) => yaml.replace(/base_url: .*/, `base_url: http://127.0.0.1:${modelPort}/v1`).replace(/api_key: .*/, 'api_key: local');
    fs.writeFileSync(path.join(hermesHome, 'config.yaml'), pointAtModel(fs.readFileSync(path.join(DEPLOY, 'gateway-config.yaml'), 'utf8')));
    fs.writeFileSync(path.join(hermesHome, '.env'), `API_SERVER_ENABLED=true\nAPI_SERVER_KEY=${GATEWAY_KEY}\nAPI_SERVER_PORT=${gatewayPort}\nAPI_SERVER_HOST=127.0.0.1\n`);

    // The template profile, created the way deploy/hermes/README.md says.
    env = { ...process.env, HOME: userHome, HERMES_HOME: hermesHome };
    for (const key of Object.keys(env)) if (/TOKEN|SECRET|ACCESS_KEY/.test(key)) delete env[key];
    const run = defaultHermesRun(bin, hermesHome, env);
    const created = await run(['profile', 'create', TEMPLATE, '--no-alias', '--no-skills'], { timeoutMs: 120_000 });
    expect(created.code, created.stderr).toBe(0);
    const templateDir = path.join(hermesHome, 'profiles', TEMPLATE);
    fs.writeFileSync(path.join(templateDir, 'config.yaml'), pointAtModel(fs.readFileSync(path.join(DEPLOY, 'template-config.yaml'), 'utf8')));
    fs.copyFileSync(path.join(DEPLOY, 'SOUL.md'), path.join(templateDir, 'SOUL.md'));
    fs.copyFileSync(path.join(DEPLOY, 'SOUL.personal.md'), path.join(templateDir, 'SOUL.personal.md'));
    // Something the template "knows" that no agent may inherit.
    fs.mkdirSync(path.join(templateDir, 'memories'), { recursive: true });
    fs.writeFileSync(path.join(templateDir, 'memories', 'USER.md'), 'template-only-memory\n');

    await startGateway();

    const provisioner = createAgentProvisioner({ hermesHome, templateProfile: TEMPLATE, run });
    manager = createManagerServer({ provisioner, sharedSecret: MANAGER_SECRET });
    await manager.listen({ host: '127.0.0.1', port: 0 });
    managerUrl = `http://127.0.0.1:${(manager.server.address() as AddressInfo).port}`;

    agents = directory(180_000);
    w = world();
    addRun(w.store, w.project, { sha: SHA_1, results: [failResult('alice-shop-detail')] });
    addRun(w.store, w.otherProject, { sha: SHA_1, results: [failResult('alice-blog-detail')] });
    addRun(w.store, w.bobProject, { sha: SHA_1, results: [failResult('bob-app-detail')] });
    assistant = createAssistantService({ store: w.store, model: bareModel, agents, reviews: fakeReviews(w.store), mode: 'live' });
  }, 240_000);

  afterAll(async () => {
    await stopGateway();
    await manager?.close();
    if (model?.listening) await stop(model);
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('gives each user, and each project of one user, an agent home of its own on the first question', async () => {
    expect(await assistant.status()).toMatchObject({ available: true, backend: 'agent' });
    expect(agentHomes()).toEqual([]);

    const asks: Array<[typeof w.alice, string]> = [
      [w.alice, w.project.id],
      [w.alice, w.otherProject.id],
      [w.bob, w.bobProject.id],
    ];
    for (const [user, projectId] of asks) {
      const replies = await assistant.ask(user, projectId, 'What did the last review find?');
      expect(replies.map((r) => r.source)).toEqual(['agent']);
      expect(replies[0]!.content).toBe('The records show what the lab observed.');
    }

    const homes = asks.map(([user, projectId]) => homeOf(user.id, projectId));
    expect(new Set(homes).size).toBe(3);
    for (const home of homes) {
      expect(fs.existsSync(path.join(home, AGENT_MARKER_FILE))).toBe(true);
      expect(fs.readFileSync(path.join(home, 'SOUL.md'), 'utf8')).toBe(fs.readFileSync(path.join(DEPLOY, 'SOUL.md'), 'utf8'));
      // Nothing of the gateway's listener, and nothing the template remembered, ends up in an agent's home.
      expect(fs.existsSync(path.join(home, '.env')) ? fs.readFileSync(path.join(home, '.env'), 'utf8') : '').not.toContain('API_SERVER');
      expect(memoryOf(home)).not.toContain('template-only-memory');
    }
    expect(agentHomes().sort()).toEqual(homes.map((h) => path.basename(h)).sort());
    expect(bareModel.requests).toHaveLength(0);
  }, 240_000);

  it('offers each agent its memory tool and nothing else, and sends it only its own project', () => {
    expect(seen).toHaveLength(3);
    const details = ['alice-shop-detail', 'alice-blog-detail', 'bob-app-detail'];
    seen.forEach((request, index) => {
      expect(request.tools).toEqual(['memory']);
      // Hermes puts the agent's SOUL.md first and the website's rules after its own instructions.
      expect(request.system).toContain('You are the Bug Finder assistant of one person');
      expect(request.system).toContain("Only the lab's checks decide pass or fail");
      expect(request.system).toContain('If your memory and the <records> block disagree');
      expect(request.system).not.toContain('template-only-memory');
      const all = request.messages.map((m) => m.content).join('\n');
      details.forEach((detail, other) => {
        if (other === index) expect(all).toContain(detail);
        else expect(all).not.toContain(detail);
      });
    });
  });

  it('gives the default home, which the same key reaches, nothing but memory either', async () => {
    const response = await fetch(`${gatewayUrl}/v1/toolsets`, { headers: { authorization: `Bearer ${GATEWAY_KEY}` } });
    const enabled = ((await response.json()) as { data: Array<{ name: string; enabled: boolean }> }).data.filter((t) => t.enabled).map((t) => t.name);
    expect(enabled).toEqual(['memory']);
  });

  it("keeps what one agent remembers in that agent's home only, and shows it from the very next question", async () => {
    const replies = await assistant.ask(w.alice, w.project.id, 'REMEMBER: Prefers answers in three short bullet points.');
    expect(replies.map((r) => r.source)).toEqual(['agent']);
    expect(replies[0]!.content).toBe('Noted. I will keep that in mind.');

    expect(memoryOf(homeOf(w.alice.id, w.project.id))).toContain('Prefers answers in three short bullet points.');
    expect(memoryOf(homeOf(w.alice.id, w.otherProject.id))).not.toContain('three short bullet points');
    expect(memoryOf(homeOf(w.bob.id, w.bobProject.id))).not.toContain('three short bullet points');
    expect(memoryOf(hermesHome)).not.toContain('three short bullet points');
    expect(memoryOf(path.join(hermesHome, 'profiles', TEMPLATE))).not.toContain('three short bullet points');

    // The next question: only that agent is shown the memory.
    seen.length = 0;
    await assistant.ask(w.alice, w.project.id, 'What is open?');
    await assistant.ask(w.alice, w.otherProject.id, 'What is open?');
    await assistant.ask(w.bob, w.bobProject.id, 'What is open?');
    expect(seen).toHaveLength(3);
    expect(seen[0]!.system).toContain('Prefers answers in three short bullet points.');
    expect(seen[1]!.system).not.toContain('three short bullet points');
    expect(seen[2]!.system).not.toContain('three short bullet points');
    // The earlier exchange reaches the agent as real turns.
    expect(seen[0]!.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user', 'assistant', 'user']);
  }, 240_000);

  it('passes a long prompt through whole and leaves no copy of it in the agent home', async () => {
    seen.length = 0;
    const name = agentNameFor(w.alice.id, w.project.id);
    const client = createHermesAgentClient({ baseUrl: gatewayUrl, agentName: name, apiKey: GATEWAY_KEY, contextTokens: 1_048_576, maxOutputTokens: 4096, timeoutMs: 180_000 });
    const filler = 'record line with some words in it\n'.repeat(60_000); // about 2 MB, roughly half a million tokens
    const question = `${filler}END-OF-RECORDS-MARKER`;
    for (let i = 0; i < 3; i++) {
      const reply = await client.chat({ system: 'site rules', messages: [{ role: 'user', content: question }] });
      expect(reply.content).toBe('The records show what the lab observed.');
    }
    expect(seen).toHaveLength(3);
    const user = seen[0]!.messages.filter((m) => m.role === 'user').at(-1)!.content;
    expect(user.length).toBe(question.length);
    expect(user === question).toBe(true);

    // Hermes stores every conversation in the agent's home. The site removes each one when
    // its answer is in, so the records are not kept there and the store does not keep growing.
    for (const [user2, projectId] of [[w.alice, w.project.id], [w.alice, w.otherProject.id], [w.bob, w.bobProject.id]] as const) {
      expect(await storedSessions(agentNameFor(user2.id, projectId))).toEqual([]);
    }
    const stateBytes = fs.readdirSync(homeOf(w.alice.id, w.project.id)).filter((f) => f.startsWith('state.db')).reduce((sum, f) => sum + fs.statSync(path.join(homeOf(w.alice.id, w.project.id), f)).size, 0);
    expect(stateBytes).toBeLessThan(40_000_000);
  }, 240_000);

  it('refuses a wrong key and an agent that does not exist', async () => {
    const name = agentNameFor(w.alice.id, w.project.id);
    const limits = { contextTokens: 100_000, maxOutputTokens: 1000, timeoutMs: 60_000 };
    const wrongKey = createHermesAgentClient({ baseUrl: gatewayUrl, agentName: name, apiKey: 'not-the-gateway-key-0000000000000000', ...limits });
    await expect(wrongKey.chat({ system: 's', messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({ status: 401 });
    const noSuch = createHermesAgentClient({ baseUrl: gatewayUrl, agentName: 'bf-000000000000000000000000', apiKey: GATEWAY_KEY, ...limits });
    await expect(noSuch.chat({ system: 's', messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({ status: 404 });
    expect(await noSuch.available()).toBe(false);
  }, 120_000);

  it('shows an outage, not the text Hermes writes in its place, when the model returns nothing', async () => {
    const replies = await assistant.ask(w.alice, w.project.id, 'EMPTYANSWER please');
    expect(replies.map((r) => r.source)).toEqual(['outage', 'records']);
    expect(replies[0]!.content).toBe(AGENT_OUTAGE_TEXT);
    expect(replies.map((r) => r.content).join('\n')).not.toMatch(/No reply|continue/);
  }, 120_000);

  it('stops a question that takes too long, keeps the agent to itself until Hermes has stopped, and writes no memory for it', async () => {
    const impatient = createAssistantService({ store: w.store, model: bareModel, agents: directory(2500), reviews: fakeReviews(w.store), mode: 'live' });
    seen.length = 0;
    const started = Date.now();
    const slow = impatient.ask(w.alice, w.project.id, 'SLOW REMEMBER: written-after-timeout');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const next = impatient.ask(w.alice, w.project.id, 'What is open?');

    const slowReplies = await slow;
    expect(slowReplies.map((r) => r.source)).toEqual(['outage', 'records']);
    expect(Date.now() - started).toBeLessThan(7000); // the user is not kept waiting for the slow model

    const nextReplies = await next;
    expect(nextReplies.map((r) => r.source)).toEqual(['agent']);
    // The second question reached the model only after the first run was over.
    expect(seen.filter((r) => r.messages.at(-1)!.content.includes('What is open?'))).toHaveLength(1);

    await new Promise((resolve) => setTimeout(resolve, 9000)); // past the point where the slow model answers
    expect(memoryOf(homeOf(w.alice.id, w.project.id))).not.toContain('written-after-timeout');
    expect(await storedSessions(agentNameFor(w.alice.id, w.project.id))).toEqual([]);
  }, 120_000);

  it("answers from the records, with a notice, while the agent's model is down, and recovers", async () => {
    await stop(model);
    const before = w.store.listAssistantMessages(w.alice.id, w.project.id, { limit: 100 }).length;
    const replies = await assistant.ask(w.alice, w.project.id, 'What changed?');
    expect(replies.map((r) => r.source)).toEqual(['outage', 'records']);
    expect(replies[0]!.content).toBe(AGENT_OUTAGE_TEXT);
    expect(replies[1]!.content).not.toMatch(/API call failed|Connection error/);
    expect(w.store.listAssistantMessages(w.alice.id, w.project.id, { limit: 100 })).toHaveLength(before + 3);
    expect(bareModel.requests).toHaveLength(0);

    model = await startModel(modelPort, seen);
    const again = await assistant.ask(w.alice, w.project.id, 'And now?');
    expect(again.map((r) => r.source)).toEqual(['agent']);
  }, 300_000);

  it('refuses an agent whose home gives it more than its memory', async () => {
    // What a broken or tampered home would look like: its settings no longer limit its tools.
    const home = homeOf(w.bob.id, w.bobProject.id);
    const config = path.join(home, 'config.yaml');
    const original = fs.readFileSync(config, 'utf8');
    fs.writeFileSync(config, original.slice(0, original.indexOf('platform_toolsets')));
    try {
      seen.length = 0;
      logged.length = 0;
      const replies = await assistant.ask(w.bob, w.bobProject.id, 'What changed?');
      expect(replies.map((r) => r.source)).toEqual(['outage', 'records']);
      expect(seen).toHaveLength(0); // the agent was never asked
      expect(logged.join('\n')).toContain('has tools besides its memory');
    } finally {
      fs.writeFileSync(config, original);
    }
    expect((await assistant.ask(w.bob, w.bobProject.id, 'And now?')).map((r) => r.source)).toEqual(['agent']);
  }, 120_000);

  it('gives a user a personal agent with its own instructions, apart from their project agents', async () => {
    seen.length = 0;
    expect(await agents.personalReadiness!(w.alice.id)).toEqual({ gateway: true, agent: 'pending' });
    const client = await agents.personalClientFor(w.alice.id);
    expect((await client.chat({ system: 'site rules', messages: [{ role: 'user', content: 'What is open?' }] })).content).toBe('The records show what the lab observed.');
    const home = path.join(hermesHome, 'profiles', personalAgentNameFor(w.alice.id));
    expect(fs.readFileSync(path.join(home, 'SOUL.md'), 'utf8')).toBe(fs.readFileSync(path.join(DEPLOY, 'SOUL.personal.md'), 'utf8'));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.tools).toEqual(['memory']);
    expect(seen[0]!.system).toContain('for all of their software projects');
    expect(seen[0]!.system).not.toContain('three short bullet points'); // what the project agent was told
    expect(await agents.personalReadiness!(w.alice.id)).toEqual({ gateway: true, agent: 'ready' });
  }, 120_000);

  it('answers from the records when the gateway itself is down', async () => {
    await stopGateway();
    expect(await assistant.status()).toMatchObject({ available: false, backend: 'agent' });
    const replies = await assistant.ask(w.bob, w.bobProject.id, 'What changed?');
    expect(replies.map((r) => r.source)).toEqual(['outage', 'records']);
    expect(replies[0]!.content).toBe(AGENT_OUTAGE_TEXT);
  }, 120_000);

  it('uses no agent at all when the gateway is started without keeping agents apart', async () => {
    const config = path.join(hermesHome, 'config.yaml');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('multiplex_profiles: true', 'multiplex_profiles: false'));
    await startGateway();
    seen.length = 0;
    logged.length = 0;

    expect(await assistant.status()).toMatchObject({ available: false, backend: 'agent' });
    for (const [user, projectId] of [[w.alice, w.project.id], [w.bob, w.bobProject.id]] as const) {
      const replies = await assistant.ask(user, projectId, 'REMEMBER: must-not-be-shared');
      expect(replies.map((r) => r.source)).toEqual(['outage', 'records']);
    }
    expect(seen).toHaveLength(0);
    expect(memoryOf(hermesHome)).not.toContain('must-not-be-shared');
    expect(logged.join('\n')).toContain('not keeping agents apart');
  }, 240_000);
});
