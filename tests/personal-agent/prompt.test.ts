import { describe, expect, it } from 'vitest';
import { RECORD_RULES } from '../../src/assistant/prompt.ts';
import type { Project } from '../../src/core/types.ts';
import { PERSONAL_TOO_LARGE_TEXT } from '../../src/personal-agent/index.ts';
import { PERSONAL_MEMORY_RULES } from '../../src/personal-agent/prompt.ts';
import { addRun, chatIn, failResult, openFinding } from '../assistant/helpers.ts';
import type { World } from '../assistant/helpers.ts';
import { answering, budgetOf, liveWorld, sentRecords, sizeOf } from './helpers.ts';

const resolve = (w: World, project: Project, title: string) => {
  const run = w.store.listRuns(w.alice.id, project.id, { limit: 1 })[0]!;
  return w.store.updateFinding(openFinding(w.store, project, run, title).id, { status: 'verified_fixed', resolvedRunId: run.id });
};

/** demo/shop is large in every way; demo/blog is small. */
function unevenWorld() {
  const w = liveWorld();
  const shopRuns = Array.from({ length: 12 }, () => addRun(w.store, w.project, { results: [failResult('s'.repeat(1500))] }));
  const shopFindings = Array.from({ length: 40 }, (_, i) => openFinding(w.store, w.project, shopRuns[0]!, `shop-${i}-${'x'.repeat(400 + i)}`));
  const blogRuns = Array.from({ length: 3 }, () => addRun(w.store, w.otherProject, { results: [failResult('blog')] }));
  const blogFinding = openFinding(w.store, w.otherProject, blogRuns[0]!);
  const blogResolved = resolve(w, w.otherProject, 'A resolved one');
  w.store.addProjectNote({ userId: w.alice.id, projectId: w.otherProject.id, body: 'blog-note', author: 'user' });
  return { w, shopRuns, shopFindings, blogRuns, blogFinding, blogResolved };
}

const byRepo = (request: Parameters<typeof sentRecords>[0]) => {
  const sent = sentRecords(request);
  return { shop: sent.find((p) => p.repository === 'demo/shop')!, blog: sent.find((p) => p.repository === 'demo/blog')! };
};

describe('the personal prompt', () => {
  it('keeps the rules of the per-project prompt and adds those for several projects and for memory', async () => {
    const w = liveWorld();
    const { agent, personal } = answering(w, () => 'ok');
    await personal.ask(w.alice, 'Hello');
    const { system } = agent.requests[0]!;
    for (const rule of RECORD_RULES) expect(system).toContain(rule);
    expect(system).toContain('Say which project each statement is about');
    expect(system).toContain(PERSONAL_MEMORY_RULES);
    expect(system).not.toMatch(/this one project/);
  });

  it('sends everything when it fits, and tells of runs older than the newest ten', async () => {
    const { w, shopRuns, shopFindings } = unevenWorld();
    const { agent, personal } = answering(w, () => 'ok');
    await personal.ask(w.alice, 'Anything?');
    const { shop, blog } = byRepo(agent.requests[0]);
    expect(shop.runs).toHaveLength(10);
    expect(shop.findings).toHaveLength(shopFindings.length);
    expect(shop.notListed).toEqual({ olderRuns: 2 });
    expect(blog.notListed).toBeUndefined();
    expect(agent.requests[0]!.messages.at(-1)!.content).not.toContain('Left out');

    await personal.ask(w.alice, `What about ${shopRuns[0]!.id}?`);
    expect(byRepo(agent.requests[1]).shop.runs.map((r) => r.id)).toContain(shopRuns[0]!.id);
  });

  it("keeps a small project's current state when another project is too large to fit", async () => {
    const { w, blogRuns, blogFinding } = unevenWorld();
    const { agent, personal } = answering(w, () => 'ok', budgetOf(5000));
    const [reply] = await personal.ask(w.alice, 'What is open everywhere?');
    expect(reply!.source).toBe('agent');
    const request = agent.requests[0]!;
    expect(sizeOf(agent, request)).toBeLessThanOrEqual(5000);
    const { shop, blog } = byRepo(request);
    expect(blog.runs[0]!.id).toBe(blogRuns.at(-1)!.id);
    expect(blog.findings.map((f) => f.id)).toContain(blogFinding.id);
    expect(blog.whatChanged.length).toBeGreaterThan(0);
    expect(shop.runs).toHaveLength(1);
    expect(shop.findings.length).toBeGreaterThan(0);
    expect(shop.notListed!.openFindings).toBe(40 - shop.findings.length);
    expect(request.messages.at(-1)!.content).toMatch(/Left out of the records to fit the size limit: \d+ open findings/);
  });

  it("puts every project's current state before any project's older history", async () => {
    const w = liveWorld();
    const projects = [w.project, w.otherProject];
    for (const p of projects) for (let i = 0; i < 10; i++) addRun(w.store, p, { results: [failResult('r'.repeat(1000))] });
    for (const p of projects) for (let i = 0; i < 5; i++) openFinding(w.store, p, w.store.listRuns(w.alice.id, p.id)[0]!, `open-${i}-${'o'.repeat(i)}`);
    for (const p of projects) for (let i = 0; i < 5; i++) resolve(w, p, `resolved-${i}-${'r'.repeat(20 + i)}`);
    let sawHistory = false;
    for (let budget = 1500; budget <= 12_000; budget += 500) {
      const { agent, personal } = answering(w, () => 'ok', budgetOf(budget));
      await personal.ask(w.alice, 'How is everything?');
      if (agent.requests.length === 0) continue;
      expect(sizeOf(agent, agent.requests[0]!)).toBeLessThanOrEqual(budget);
      const sent = sentRecords(agent.requests[0]);
      const current = sent.every((p) => !p.notListed?.latestRun && !p.notListed?.openFindings && !p.notListed?.changeSummaryLines);
      const history = sent.some((p) => p.runs.length > 1 || p.findings.some((f) => f.status !== 'open'));
      if (history) expect(current).toBe(true);
      sawHistory ||= history;
    }
    expect(sawHistory).toBe(true);
  });

  it('puts what the question names first', async () => {
    const { w, shopRuns, shopFindings, blogFinding, blogResolved } = unevenWorld();
    const { agent, personal } = answering(w, () => 'ok', budgetOf(4000));
    await personal.ask(w.alice, `Tell me about ${shopRuns[0]!.id}, ${shopFindings[7]!.id} and ${blogResolved.id}`);
    const named = byRepo(agent.requests[0]);
    expect(named.shop.runs.map((r) => r.id)).toContain(shopRuns[0]!.id);
    expect(named.shop.findings.map((f) => f.id)).toContain(shopFindings[7]!.id);
    expect(named.blog.findings.map((f) => f.id)).toContain(blogResolved.id);

    await personal.ask(w.alice, 'How is demo/blog?');
    const { blog } = byRepo(agent.requests[1]);
    expect(blog.runs.length).toBeGreaterThan(0);
    expect(blog.findings.map((f) => f.id)).toContain(blogFinding.id);
  });

  it('does not ask the agent when the named records, a named project or the question do not fit', async () => {
    const { w, shopRuns } = unevenWorld();
    for (const [question, budget] of [
      [`What happened in ${shopRuns[0]!.id}?`, 1300],
      ['How is demo/shop?', 5000],
      ['Anything?', 100],
    ] as const) {
      const { agent, personal } = answering(w, () => 'ok', budgetOf(budget));
      const replies = await personal.ask(w.alice, question);
      expect(agent.requests).toHaveLength(0);
      expect(replies.map((r) => r.source)).toEqual(['records']);
      expect(replies[0]!.content.startsWith(PERSONAL_TOO_LARGE_TEXT)).toBe(true);
    }
  });

  it('keeps the newest exchanges before older runs', async () => {
    const { w } = unevenWorld();
    w.store.addPersonalAgentMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id), role: 'user', content: 'earlier-question', citations: [], source: 'user', turnId: 't1' });
    w.store.addPersonalAgentMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id), role: 'assistant', content: 'earlier-answer', citations: [], source: 'agent', turnId: 't1' });
    const { agent, personal } = answering(w, () => 'ok', budgetOf(13_100));
    await personal.ask(w.alice, 'And now?');
    const request = agent.requests[0]!;
    expect(request.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(byRepo(request).shop.notListed!.olderRuns).toBeGreaterThan(2);
  });
});
