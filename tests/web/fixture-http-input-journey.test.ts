import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FIXTURE_REPOS } from '../../fixtures/manifest.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import type { RunReport } from '../../src/core/types.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const entry = fileURLToPath(new URL('../../src/server.ts', import.meta.url));
const guard = fileURLToPath(new URL('./fixture-http-guard.cjs', import.meta.url));
const host = '127.0.0.1';
const repo = FIXTURE_REPOS.find((r) => r.fullName === 'fixture-lab/team-notes')!;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const check = CHECK_INPUT_NOT_LOGGED;

type ModelCall = { method?: string; url?: string; model: string; stream: boolean; messages: Array<{ role: string; content: string }> };

/** A loopback OpenAI-compatible test double, not inference. It never forwards requests. */
async function modelServer() {
  const calls: ModelCall[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Omit<ModelCall, 'method' | 'url'>;
        calls.push({ method: req.method, url: req.url, ...body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: `Simulated note ${calls.length}` }, finish_reason: 'stop' }] }));
      } catch {
        res.writeHead(400).end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
  return { server, calls, base: `http://${host}:${(server.address() as AddressInfo).port}/v1` };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  return port;
}

async function stop(child: ChildProcess, exit: Promise<void>) {
  if (child.exitCode !== null || child.signalCode !== null) return exit;
  child.kill('SIGTERM');
  const graceful = await Promise.race([exit.then(() => true), pause(5000).then(() => false)]);
  if (!graceful) {
    // The website owns fixture app children. If graceful cleanup hangs, kill the process group too.
    if (process.platform !== 'win32' && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    else child.kill('SIGKILL');
    await Promise.race([exit, pause(5000).then(() => { throw new Error('website did not exit'); })]);
    throw new Error('website did not shut down gracefully');
  }
}

class Cleanup {
  readonly errors: unknown[] = [];
  async attempt(action: () => void | Promise<void>) {
    try { await action(); } catch (error) { this.errors.push(error); }
  }
  finish(primaryError?: unknown, report = (errors: unknown[]) => console.error('Additional teardown failures:', new AggregateError(errors))) {
    if (primaryError !== undefined) {
      if (this.errors.length) report(this.errors);
      throw primaryError;
    }
    if (this.errors.length) throw new AggregateError(this.errors, 'Fixture teardown failed');
  }
}

class Browser {
  private jar = new Map<string, string>();
  readonly bodies: string[] = [];
  private base: string;
  constructor(base: string) { this.base = base; }
  async request(route: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const response = await fetch(this.base + route, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(5000) });
    this.bodies.push(await response.clone().text());
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0]!;
      const i = pair.indexOf('=');
      if (pair.slice(i + 1)) this.jar.set(pair.slice(0, i), pair.slice(i + 1));
      else this.jar.delete(pair.slice(0, i));
    }
    return response;
  }
  get(route: string) { return this.request(route); }
  post(route: string, values: Record<string, string>) { return this.request(route, { method: 'POST', body: new URLSearchParams(values) }); }
  async csrf() {
    const page = await this.get('/projects');
    expect(page.status).toBe(200);
    const csrf = (await page.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
    if (!csrf) throw new Error('missing session CSRF');
    return csrf;
  }
  async json<T>(route: string): Promise<T> {
    const response = await this.get(route);
    expect(response.status, route).toBe(200);
    return response.json() as Promise<T>;
  }
}

describe('fixture website real HTTP input-logging journey', () => {
  it('continues cleanup after shutdown failure and preserves the original failure', async () => {
    const cleanup = new Cleanup();
    const original = new Error('startup failed');
    const shutdown = new Error('shutdown failed');
    const completed: string[] = [];
    await cleanup.attempt(() => { throw shutdown; });
    await cleanup.attempt(async () => { completed.push('final kill and verification'); });
    await cleanup.attempt(() => { completed.push('secret checks'); });
    let reported: unknown[] = [];
    expect(() => cleanup.finish(original, (errors) => { reported = errors; })).toThrow(original);
    expect(reported).toEqual([shutdown]);
    expect(completed).toEqual(['final kill and verification', 'secret checks']);
    expect(() => cleanup.finish()).toThrow(AggregateError);
  });

  it('blocks a non-loopback TCP connection and unexpected subprocess', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'fixture-guard-test-'));
    try {
      const audit = path.join(dir, 'audit');
      const script = `
        const net = require('node:net');
        const cp = require('node:child_process');
        const dgram = require('node:dgram');
        const dns = require('node:dns');
        let blocked = 0;
        try { net.connect(80, '192.0.2.1'); } catch { blocked++; }
        try { cp.spawn(process.execPath, ['-e', '']); } catch { blocked++; }
        const socket = dgram.createSocket('udp4');
        try { socket.send(Buffer.from('x'), 53, '192.0.2.1'); } catch { blocked++; }
        socket.close();
        try { dns.resolve('example.invalid', () => {}); } catch { blocked++; }
        try { net.connect({ port: 80, host: 'localhost', lookup: (_host, _options, callback) => callback(null, '192.0.2.1', 4) }).on('error', () => {}); } catch { blocked++; }
        try { net.connect({ port: 80, host: 'localhost' }).on('error', () => {}); } catch { blocked++; }
        if (blocked !== 6) process.exitCode = 1;
      `;
      const probe = spawnSync(process.execPath, ['-e', script], {
        env: { NODE_OPTIONS: `--require=${guard}`, FIXTURE_AUDIT: audit, FIXTURE_SECRETS: path.join(dir, 'secrets') },
        timeout: 5000,
      });
      expect(probe.status, 'guard probe exit').toBe(0);
      const records = await readFile(audit, 'utf8');
      expect(records.includes('"type":"blocked"')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('opens three redacted leaks, keeps them open on a broken app, and verifies a descendant fix', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'fixture-http-journey-'));
    let model: Awaited<ReturnType<typeof modelServer>> | undefined;
    let child: ChildProcess | undefined;
    let exit: Promise<void> | undefined;
    let websiteOutput = '';
    let browser: Browser | undefined;
    let signInCsrf: string | undefined;
    let csrf: string | undefined;
    let primaryError: unknown;
    const teardown = new Cleanup();
    const cleanup = teardown.attempt.bind(teardown);
    const audit = path.join(dir, 'audit.jsonl');
    const secretsPath = path.join(dir, 'synthetic-secrets');
    const modelSecret = 'test-model-credential-not-real-72463';
    try {
      model = await modelServer();
      let base = '';
      // Port reservation must be released before spawning; retry only an actual bind collision.
      for (let attempt = 0; attempt < 5; attempt++) {
        const port = await freePort();
        base = `http://${host}:${port}`;
        child = spawn(process.execPath, [entry], { cwd: root, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env: {
          APP_MODE: 'fixture', HOST: host, PORT: String(port), DATA_DIR: dir, TMPDIR: dir, PUBLIC_BASE_URL: base,
          MODEL_BASE_URL: model.base, MODEL_API_KEY: modelSecret, TRAFFIC_MODELS: 'simulated-a,simulated-b', MODEL_TIMEOUT_MS: '5000', LAB_POLL_INTERVAL_MS: '50',
          NODE_OPTIONS: `--require=${guard}`, FIXTURE_AUDIT: audit, FIXTURE_SECRETS: secretsPath,
        } });
        let output = '';
        child.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString(); websiteOutput += chunk.toString(); });
        child.stderr!.on('data', (chunk: Buffer) => { output += chunk.toString(); websiteOutput += chunk.toString(); });
        const current = child;
        exit = new Promise<void>((resolve, reject) => { current.once('error', reject); current.once('close', () => resolve()); });
        const deadline = Date.now() + 10000;
        while (!output.includes('Bug Finder listening on ') && current.exitCode === null && current.signalCode === null && Date.now() < deadline) await pause(25);
        if (output.includes('Bug Finder listening on ')) break;
        if (!output.includes('EADDRINUSE') || attempt === 4) throw new Error('fixture website could not start');
        await exit;
        child = undefined;
        exit = undefined;
      }
      if (!child || !exit) throw new Error('fixture website not started');
      browser = new Browser(base);
      const session = browser;
      expect((await browser.get('/healthz')).status).toBe(200);
      expect((await browser.get('/api/v1/projects')).status).toBe(401);
      const landing = await browser.get('/');
      signInCsrf = (await landing.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
      if (!signInCsrf) throw new Error('missing sign-in CSRF');
      const signin = await browser.post('/auth/fixture', { login: 'fixture-alex', _csrf: signInCsrf });
      expect(signin.status).toBe(303);
      const sessionCsrf = await browser.csrf();
      csrf = sessionCsrf;
      const added = await browser.post('/projects', { _csrf: csrf, repoId: String(repo.id) });
      expect(added.status).toBe(303);
      const project = /^\/projects\/(prj_[0-9a-z]+)$/.exec(added.headers.get('location') ?? '')?.[1];
      if (!project) throw new Error('missing project redirect');
      async function review(sha: string, token: string): Promise<RunReport> {
        const response = await session.request(`/api/v1/projects/${project}/reviews`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': sessionCsrf }, body: JSON.stringify({ commitSha: sha, checks: [check], requestToken: token }) });
        expect(response.status).toBe(201);
        const id = ((await response.json()) as { run: { id: string } }).run.id;
        const deadline = Date.now() + 25000;
        do {
          const report = await session.json<RunReport>(`/api/v1/runs/${id}`);
          if (report.run.state === 'complete') return report;
          if (report.run.state === 'failed') throw new Error(`review ${id} failed`);
          await pause(100);
        } while (Date.now() < deadline);
        throw new Error(`review ${id} timed out`);
      }
      const result = (report: RunReport) => {
        const found = report.checks.find((item) => item.checkId === check.id);
        if (!found) throw new Error('missing input check');
        return found;
      };
      const first = await review(repo.commits[0]!.sha, 'http-journey-first-00000000000000');
      expect(result(first).outcome).toBe('fail');
      expect(result(first).observations.map((o) => [o.key, o.status]).sort()).toEqual([
        ['input:/notes:body', 'violated'], ['input:/notes:title', 'violated'], ['sign-in-password', 'violated'],
      ]);
      const serialized = JSON.stringify(first);
      expect(serialized.includes('[marker]')).toBe(true);
      expect(serialized.includes('[password]')).toBe(true);
      expect(/bfm-[0-9a-f]{8,}/i.test(serialized)).toBe(false);
      const runPage = await browser.get(`/runs/${first.run.id}`);
      expect(runPage.status).toBe(200);
      const runHtml = await runPage.text();
      expect(runHtml.includes('[marker]')).toBe(true);
      expect(runHtml.includes('[password]')).toBe(true);
      expect(/bfm-[0-9a-f]{8,}/i.test(runHtml)).toBe(false);
      const evidence = result(first).observations.flatMap((observation) => observation.evidence);
      expect(evidence.some((item) => item.redactions.length > 0)).toBe(true);
      for (const item of evidence) {
        const body = JSON.stringify(await browser.json(`/api/v1/evidence/${item.id}`));
        expect(/bfm-[0-9a-f]{8,}/i.test(body)).toBe(false);
      }
      const projectData = await browser.json<{ findings: Array<{ id: string; key: string; status: string; checkId: string }> }>(`/api/v1/projects/${project}`);
      const findings = projectData.findings.filter((f) => f.checkId === check.id);
      expect(findings.map((f) => [f.key, f.status]).sort()).toEqual([
        ['input:/notes:body', 'open'], ['input:/notes:title', 'open'], ['sign-in-password', 'open'],
      ]);
      const broken = await review(repo.commits[2]!.sha, 'http-journey-broken-0000000000000');
      expect(result(broken).outcome).toBe('error');
      for (const finding of findings) {
        const detail = await browser.json<{ finding: { status: string }; events: Array<{ type: string }> }>(`/api/v1/findings/${finding.id}`);
        expect(detail.finding.status).toBe('open');
        expect(detail.events.map((e) => e.type)).toEqual(['opened', 'not_evaluated']);
      }
      const fixed = await review(repo.commits[1]!.sha, 'http-journey-fixed-00000000000000');
      expect(result(fixed).outcome).toBe('pass');
      expect(result(fixed).observations.map((o) => [o.key, o.status]).sort()).toEqual([
        ['input:/notes:body', 'satisfied'], ['input:/notes:title', 'satisfied'], ['sign-in-password', 'satisfied'],
      ]);
      for (const finding of findings) {
        const detail = await browser.json<{ finding: { status: string; resolvedRunId: string }; events: Array<{ type: string }> }>(`/api/v1/findings/${finding.id}`);
        expect(detail.finding).toMatchObject({ status: 'verified_fixed', resolvedRunId: fixed.run.id });
        expect(detail.events.map((e) => e.type)).toEqual(['opened', 'not_evaluated', 'verified_fixed']);
        const page = await browser.get(`/findings/${finding.id}`);
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html.includes('Verified fixed')).toBe(true);
        expect(html.includes(`/runs/${first.run.id}`)).toBe(true);
        expect(html.includes(`/runs/${fixed.run.id}`)).toBe(true);
      }
      const comparisonUrl = `/projects/${project}/compare?base=${first.run.id}&head=${fixed.run.id}`;
      const comparison = await browser.json<{ relation: string; checks: Array<{ check: { id: string }; base: { outcome: string }; head: { outcome: string }; observations: Array<{ findingId: string; change: string }> }> }>(`/api/v1${comparisonUrl}`);
      expect(comparison.relation).toBe('ahead');
      const compared = comparison.checks.find((c) => c.check.id === check.id)!;
      expect(compared.base.outcome).toBe('fail');
      expect(compared.head.outcome).toBe('pass');
      for (const finding of findings) expect(compared.observations.find((o) => o.findingId === finding.id)?.change).toBe('fixed');
      const comparisonPage = await browser.get(comparisonUrl);
      expect(comparisonPage.status).toBe(200);
      expect((await comparisonPage.text()).includes('Verified fixed')).toBe(true);
      for (const route of [`/runs/${first.run.id}/export`, `/projects/${project}/export`]) {
        const exported = await browser.get(route);
        expect(exported.status).toBe(200);
        expect((await exported.text()).length).toBeGreaterThan(0);
      }
      expect(websiteOutput.includes(modelSecret)).toBe(false);
      expect(websiteOutput.includes(signInCsrf)).toBe(false);
      expect(websiteOutput.includes(csrf)).toBe(false);
      expect(/bfm-[0-9a-f]{8,}/i.test(websiteOutput)).toBe(false);
      expect(model.calls).toHaveLength(24);
      expect(new Set(model.calls.map((call) => call.model))).toEqual(new Set(['simulated-a', 'simulated-b']));
      for (const call of model.calls) {
        expect(call.method).toBe('POST');
        expect(call.url).toBe('/v1/chat/completions');
        expect(call.stream).toBe(false);
        expect(call.messages[1]?.content).toMatch(/Field: "(title|body)"/);
      }
    } catch (error) {
      primaryError = error;
    } finally {
      // Independently run all teardown checks, even when shutdown fails.
      if (child && exit) {
        await cleanup(() => stop(child!, exit!));
        await cleanup(async () => {
          if (process.platform !== 'win32' && child!.pid) {
            try { process.kill(-child!.pid, 'SIGKILL'); } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            }
          } else if (child!.exitCode === null && child!.signalCode === null) {
            child!.kill('SIGKILL');
          }
          await Promise.race([exit!, pause(5000).then(() => { throw new Error('website did not exit after final kill'); })]);
        });
      }
      let records: Array<{ type: string; pid: number }> = [];
      await cleanup(async () => { records = (await readFile(audit, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)); });
      await cleanup(() => expect(records.filter((r) => r.type === 'blocked').length, 'non-loopback connections blocked').toBe(0));
      await cleanup(() => expect(records.some((r) => r.type === 'loopback' && r.pid === child?.pid), 'website network instrumentation observed loopback connections').toBe(true));
      const pids = [...new Set(records.filter((r) => r.type === 'start').map((r) => r.pid))];
      const spawned = records.filter((r) => r.type === 'spawn').map((r) => r.pid);
      await cleanup(() => expect(pids.length, 'instrumented fixture processes').toBeGreaterThan(1));
      await cleanup(() => expect(spawned.length, 'recorded fixture children').toBeGreaterThanOrEqual(2));
      for (const pid of spawned) await cleanup(() => expect(pids.includes(pid), 'fixture child loaded instrumentation').toBe(true));
      const assertGone = async (pid: number, label: string) => {
        const deadline = Date.now() + 5000;
        while (true) {
          try { process.kill(pid, 0); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
            throw error;
          }
          if (Date.now() >= deadline) throw new Error(`${label} still exists after final kill`);
          await pause(25);
        }
      };
      for (const pid of new Set([...pids, ...spawned])) await cleanup(() => assertGone(pid, `fixture process ${pid}`));
      if (process.platform !== 'win32' && child?.pid) await cleanup(() => assertGone(-child!.pid!, 'website process group'));
      let secrets: string[] = [];
      await cleanup(async () => { secrets = (await readFile(secretsPath, 'utf8')).split('\n').filter(Boolean); });
      await cleanup(() => expect(secrets.length, 'captured actual synthetic passwords').toBeGreaterThanOrEqual(2));
      for (const secret of secrets) {
        await cleanup(() => expect(secret.length, 'synthetic password length').toBeGreaterThan(10));
        for (const body of browser?.bodies ?? []) await cleanup(() => expect(body.includes(secret), 'synthetic password in HTTP response').toBe(false));
        await cleanup(() => expect(websiteOutput.includes(secret), 'synthetic password in website output').toBe(false));
      }
      for (const secret of [modelSecret, signInCsrf, csrf]) {
        if (secret) await cleanup(() => expect(websiteOutput.includes(secret), 'credential or CSRF in website output').toBe(false));
      }
      for (const body of browser?.bodies ?? []) {
        await cleanup(() => expect(body.includes(modelSecret), 'model credential in HTTP response').toBe(false));
        await cleanup(() => expect(/bfm-[0-9a-f]{8,}/i.test(body), 'marker in HTTP response').toBe(false));
      }
      await cleanup(() => expect(/bfm-[0-9a-f]{8,}/i.test(websiteOutput), 'marker in website output').toBe(false));
      await cleanup(async () => { if (model) { model.server.closeAllConnections(); await new Promise<void>((resolve, reject) => model!.server.close((err) => err ? reject(err) : resolve())); } });
      await cleanup(() => rm(dir, { recursive: true, force: true }));
      teardown.finish(primaryError);
    }
  }, 100000);
});
