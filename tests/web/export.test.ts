import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { PUBLIC_DIR } from '../../src/web/app.ts';
import { fixedClock } from '../../src/core/clock.ts';
import type { RunReport } from '../../src/core/types.ts';
import { cookieResult, scriptedLab } from '../reviews/helpers.ts';
import { C1, Client, SHOP, addProject, closeWorlds, escapeHtml, finishRun, fixtureConfig, makeWorld, signIn, startReview, userIdOf } from './helpers.ts';

afterEach(closeWorlds);

async function reviewed() {
  const world = makeWorld({ clock: fixedClock() });
  const alex = await signIn(world.app);
  const projectId = await addProject(alex, SHOP.id);
  const runId = await startReview(alex, projectId, C1);
  await finishRun(world, alex, runId);
  return { world, alex, projectId, runId, pages: [`/runs/${runId}/export`, `/projects/${projectId}/export`] };
}

describe('export routes', () => {
  it('shows the whole text in a read-only box, works without its script, and serves the same text as a file', async () => {
    const { alex, projectId, runId, pages } = await reviewed();
    const names = [`bug-report-demo-shop-${C1.slice(0, 7)}.md`, 'bug-report-demo-shop-all-findings.md'];
    for (const [i, url] of pages.entries()) {
      const file = await alex.get(`${url}.md`);
      expect(file.status).toBe(200);
      expect(file.headers['content-type']).toBe('text/markdown; charset=utf-8');
      expect(file.headers['content-disposition']).toBe(`attachment; filename="${names[i]}"`);
      expect(file.headers['cache-control']).toBe('no-store');
      expect(file.body).toMatch(/^# Bug report: /);
      expect(file.body).toContain('### Bug 2: ');

      const page = await alex.get(url);
      expect(page.status).toBe(200);
      expect(page.body).toMatch(/<textarea [^>]*readonly/);
      expect(page.body).toContain(`>${escapeHtml(file.body)}</textarea>`);
      expect(page.body).toContain(`href="${url}.md" download>Download .md</a>`);
      // The button does nothing without the script, so only the script shows it.
      expect(page.body).toMatch(/<button [^>]*data-copy="export-text" hidden>Copy<\/button>/);
      expect(page.body).toContain('<script src="/static/copy.js" defer></script>');
      expect(page.body).not.toMatch(/<script(?! src=)/);
    }
    const runPage = await alex.get(`/runs/${runId}`);
    // A button right under the heading, before anything else.
    expect(runPage.body).toMatch(new RegExp(`</h1>\\s*<p><a class="button" href="/runs/${runId}/export">Export report</a></p>`));
    expect(runPage.body).not.toContain('copy.js');
    expect((await alex.get(`/projects/${projectId}`)).body).toMatch(new RegExp(`</h1>\\s*<p><a class="button" href="/projects/${projectId}/export">Export all findings</a></p>`));
  });

  it("answers 404 for another user's records exactly as for ids that do not exist, and asks for sign-in", async () => {
    const { world, pages } = await reviewed();
    const blake = await signIn(world.app, 'fixture-blake');
    const madeUp = await blake.get('/runs/run_doesnotexist0000/export');
    expect(madeUp.status).toBe(404);
    const visitor = new Client(world.app);
    const signedOut = await visitor.get('/projects');
    for (const url of pages.flatMap((p) => [p, `${p}.md`])) {
      const res = await blake.get(url);
      expect(res.status, url).toBe(404);
      expect(res.body, url).toBe(madeUp.body);
      expect(res.headers['content-disposition']).toBeUndefined();
      const anonymous = await visitor.get(url);
      expect([anonymous.status, anonymous.location], url).toEqual([signedOut.status, signedOut.location]);
      expect(anonymous.body).not.toContain('Bug report');
    }
    expect((await blake.get('/runs/not-an-id/export.md')).status).toBe(404);
  });

  it("does not export a record of the site's other mode", async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const { store } = world.services;
    const live = store.createProject({ userId, mode: 'live', repoId: 77, repoFullName: 'demo/live', installationId: null, defaultBranch: 'main' });
    const run = store.createRun({ projectId: live.id, userId, mode: 'live', commitSha: C1, commitSummary: 'x', commitCommittedAt: null, checksRequested: [{ id: 'cookie-flags-source', version: '1' }], idempotencyKey: 'export-live-mode-key', snapshotId: 'e'.repeat(64), commitRelations: {} });
    for (const url of [`/runs/${run.id}/export`, `/projects/${live.id}/export`]) {
      expect((await alex.get(url)).status).toBe(404);
      expect((await alex.get(`${url}.md`)).status).toBe(404);
    }
  });

  it('says on the page when the lab could not be asked', async () => {
    const { world, alex, runId } = await reviewed();
    world.services.reviews.syncRun = async () => {
      throw new Error('lab is away');
    };
    const page = await alex.get(`/runs/${runId}/export`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('This export is made from the stored run.');
    expect((await alex.get(`/runs/${runId}/export.md`)).body).toContain('- **Lab:** could not be asked for the latest status when this was exported.');
  });

  it('warns on the page and in the text when the lab cannot be reached', async () => {
    const lab = scriptedLab();
    const world = makeWorld({ clock: fixedClock(), lab });
    const alex = await signIn(world.app);
    lab.nextScript = { kind: 'unreachable' };
    const runId = await startReview(alex, await addProject(alex, SHOP.id), C1);
    const warning = 'The lab has been unreachable since 2026-12-19 12:00:00 UTC.';
    const page = await alex.get(`/runs/${runId}/export`);
    expect(page.body).toContain(warning);
    const header = '- **Lab:** could not be reached since 2026-12-19 12:00:00 UTC. This report shows the stored state as of that time';
    expect(page.body).toContain(header);
    const file = await alex.get(`/runs/${runId}/export.md`);
    expect(file.body.slice(0, file.body.indexOf('## '))).toContain(header);
    expect((await alex.get(`/runs/${runId}`)).body).toContain(warning);
  });

  it('says on the page, in the text and in the API while the lab does not know the job, and shows the results once it does', async () => {
    const lab = scriptedLab();
    const world = makeWorld({ clock: fixedClock(), lab });
    const alex = await signIn(world.app);
    lab.nextScript = { kind: 'null' };
    const runId = await startReview(alex, await addProject(alex, SHOP.id), C1, ['session-cookie-httponly@1']);
    const warning = 'The lab has not known the job of this review since 2026-12-19 12:00:00 UTC.';
    const promise = 'keeps asking for 24 hours';
    for (const page of [`/runs/${runId}`, `/runs/${runId}/export`]) {
      const body = (await alex.get(page)).body;
      expect(body).toContain(warning);
      expect(body).toContain(promise);
    }
    const file = (await alex.get(`/runs/${runId}/export.md`)).body;
    expect(file.slice(0, file.indexOf('## '))).toContain(`- **Lab:** has not known the job of this review since 2026-12-19 12:00:00 UTC. The website ${promise}`);
    expect((await alex.get(`/api/v1/runs/${runId}`)).json<RunReport>().run).toMatchObject({ state: 'queued', labJobMissingSince: '2026-12-19T12:00:00.000Z' });

    lab.script.set(world.services.store.getRunUnscoped(runId)!.labJobId!, { kind: 'complete', results: [cookieResult('fail')] });
    const back = (await alex.get(`/runs/${runId}`)).body;
    expect(back).toContain('A cookie is missing HttpOnly.');
    expect(back).not.toContain(warning);
  });

  it('writes addresses with the public address of the site', async () => {
    const world = makeWorld({ clock: fixedClock() }, (dir) => ({ ...fixtureConfig(dir), publicBaseUrl: 'https://bugs.example' }));
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const runId = await startReview(alex, projectId, C1);
    expect((await alex.get(`/runs/${runId}/export.md`)).body).toContain(`https://bugs.example/runs/${runId}`);
    expect((await alex.get(`/projects/${projectId}/export.md`)).body).toContain(`https://bugs.example/projects/${projectId}`);
  });
});

/** Runs public/copy.js against a stand-in page. */
function copyPage(options: { clipboard?: { writeText(text: string): Promise<void> }; execCommand?: () => boolean }) {
  let click = () => {};
  const button = { textContent: 'Copy', hidden: true, getAttribute: () => 'export-text', addEventListener: (_type: string, fn: () => void) => (click = fn) };
  const box = { value: '# Report', selected: false, focus() {}, select() { box.selected = true; } };
  const status = { textContent: '' };
  const document = {
    querySelectorAll: () => [button],
    querySelector: () => status,
    getElementById: () => box,
    execCommand: options.execCommand ?? (() => false),
  };
  const window = { navigator: { clipboard: options.clipboard }, setTimeout: () => 1, clearTimeout() {} };
  vm.runInNewContext(fs.readFileSync(path.join(PUBLIC_DIR, 'copy.js'), 'utf8'), { document, window });
  return { button, box, status, click: async () => { click(); await new Promise((resolve) => setImmediate(resolve)); } };
}

describe('the Copy button', () => {
  it('is served as a script', async () => {
    const res = await makeWorld().app.inject({ method: 'GET', url: '/static/copy.js' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('javascript');
  });

  it('shows itself, copies the box and says so', async () => {
    const written: string[] = [];
    const page = copyPage({ clipboard: { writeText: async (text) => void written.push(text) } });
    expect(page.button.hidden).toBe(false);
    await page.click();
    expect(written).toEqual(['# Report']);
    expect(page.button.textContent).toBe('Copied');
  });

  it('falls back to the older way, and never claims a copy that failed', async () => {
    const older = copyPage({ execCommand: () => true });
    await older.click();
    expect(older.button.textContent).toBe('Copied');
    const refused = copyPage({ clipboard: { writeText: async () => { throw new Error('denied'); } } });
    await refused.click();
    expect(refused.button.textContent).toBe('Copy');
    expect(refused.box.selected).toBe(true);
    expect(refused.status.textContent).toContain('did not allow copying');
  });
});
