import { describe, expect, it } from 'vitest';
import { safeJson } from '../../src/assistant/prompt.ts';
import type { ModelChatRequest } from '../../src/core/ports.ts';
import type { Finding, Project } from '../../src/core/types.ts';
import { PERSONAL_TOO_LARGE_TEXT } from '../../src/personal-agent/index.ts';
import { addRun, chatIn, failResult, openFinding, passResult } from '../assistant/helpers.ts';
import type { World } from '../assistant/helpers.ts';
import { answering, budgetOf, liveWorld, sentRecords, sizeOf } from './helpers.ts';
import type { SentProject } from './helpers.ts';

const addRuns = (w: World, project: Project, count: number, size = 20) => Array.from({ length: count }, () => addRun(w.store, project, { results: [failResult('r'.repeat(size))] }));

/** An open finding with this many more events, so its record is as large as wanted. */
function findingWithEvents(w: World, project: Project, title: string, events: number): Finding {
  const run = w.store.listRuns(w.alice.id, project.id, { limit: 1 })[0]!;
  const finding = openFinding(w.store, project, run, title);
  for (let i = 0; i < events; i++) w.store.addFindingEvent({ findingId: finding.id, projectId: project.id, runId: run.id, observationId: null, type: 'opened', detail: `Seen again, time ${i}.` });
  return finding;
}

function addExchange(w: World, n: number, size = 10) {
  w.store.addPersonalAgentMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id), role: 'user', content: `q${n} ${'q'.repeat(size)}`, citations: [], source: 'user', turnId: `t${n}` });
  w.store.addPersonalAgentMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id), role: 'assistant', content: `a${n} ${'a'.repeat(size)}`, citations: [], source: 'agent', turnId: `t${n}` });
}

async function requestAt(w: World, budget: number, question = 'How is everything?'): Promise<ModelChatRequest | undefined> {
  const { agent, personal } = answering(w, () => 'ok', budgetOf(budget));
  await personal.ask(w.alice, question);
  if (agent.requests[0]) expect(sizeOf(agent, agent.requests[0])).toBeLessThanOrEqual(budget);
  return agent.requests[0];
}

const project = (request: ModelChatRequest | undefined, name: string): SentProject => sentRecords(request).find((p) => p.repository === name)!;

describe('a run the question names', () => {
  it.each([55, 60, 205])('is sent when it is the oldest of %i, and the runs left out are counted', async (count) => {
    const w = liveWorld();
    const oldest = addRun(w.store, w.project, { results: [passResult()] });
    addRuns(w, w.project, count - 1);
    const { agent, personal } = answering(w, () => `In demo/shop, every check passed in [${oldest.id}].`);
    const [reply] = await personal.ask(w.alice, `What happened in ${oldest.id}?`);
    const shop = project(agent.requests[0], 'demo/shop');
    expect(shop.runs).toHaveLength(11);
    expect(shop.runs.at(-1)!.id).toBe(oldest.id);
    expect(shop.notListed).toEqual({ olderRuns: count - 11 });
    expect(reply).toMatchObject({ source: 'agent', content: `In demo/shop, every check passed in [${oldest.id}].` });
  });

  it('is sent with others, of several projects, and must fit', async () => {
    const w = liveWorld();
    const shop = addRuns(w, w.project, 60);
    const blog = addRuns(w, w.otherProject, 60);
    const named = [shop[0]!, shop[3]!, blog[1]!];
    const question = `Compare ${named.map((r) => r.id).join(', ')}`;
    const request = await requestAt(w, 4000, question);
    const sent = sentRecords(request).flatMap((p) => p.runs.map((r) => r.id));
    for (const run of named) expect(sent).toContain(run.id);

    const { personal } = answering(w, () => 'ok', budgetOf(1500));
    const [reply] = await personal.ask(w.alice, question);
    expect(reply!.content.startsWith(PERSONAL_TOO_LARGE_TEXT)).toBe(true);
  });

  it("is not sent when it is another user's or of the other mode", async () => {
    const w = liveWorld();
    addRuns(w, w.project, 2);
    const bobs = addRun(w.store, w.bobProject, { results: [failResult('bob-detail')] });
    const fixture = addRun(w.store, w.store.listProjects(w.alice.id, 'fixture')[0]!, { results: [failResult('fixture-detail')] });
    const request = await requestAt(w, 100_000, `What about ${bobs.id} and ${fixture.id}?`);
    expect(sentRecords(request).flatMap((p) => p.runs)).toHaveLength(2);
    expect(request!.messages.at(-1)!.content).not.toMatch(/bob-detail|fixture-detail/);
  });

  it('tells the same number of older runs in the line after the records as beside them', async () => {
    const w = liveWorld();
    addRuns(w, w.project, 230, 800);
    addRuns(w, w.otherProject, 70, 800);
    const request = await requestAt(w, 4000);
    const total = sentRecords(request).reduce((n, p) => n + (p.notListed?.olderRuns ?? 0), 0);
    expect(total).toBe(300 - sentRecords(request).reduce((n, p) => n + p.runs.length, 0));
    expect(request!.messages.at(-1)!.content).toContain(`${total} older runs`);
  });

  it('counts the exchanges left out only among the latest ones', async () => {
    const w = liveWorld();
    addRuns(w, w.project, 1);
    for (let i = 0; i < 8; i++) addExchange(w, i, 6000);
    expect((await requestAt(w, 5500))!.messages.at(-1)!.content).toMatch(/: 2 of the latest 3 earlier exchanges\./);
  });
});

describe('current state before history', () => {
  it('keeps the small open findings beside one that is too large', async () => {
    for (const largeAt of [0, 1, 3]) {
      const w = liveWorld();
      addRuns(w, w.project, 1);
      addRuns(w, w.otherProject, 10);
      const findings = [0, 1, 2, 3].map((i) => findingWithEvents(w, w.project, `Problem ${i}${'!'.repeat(i)}`, i === largeAt ? 90 : 0));
      const shop = project(await requestAt(w, 4000), 'demo/shop');
      expect(shop.findings.map((f) => f.id).sort()).toEqual(findings.filter((_, i) => i !== largeAt).map((f) => f.id).sort());
      expect(shop.notListed).toEqual({ openFindings: 1 });
    }
  });

  it('keeps the small current state of a project whose latest run is too large', async () => {
    const w = liveWorld();
    addRuns(w, w.project, 1, 20_000);
    const finding = findingWithEvents(w, w.project, 'Small', 0);
    addRuns(w, w.otherProject, 10);
    for (let i = 0; i < 40; i++) findingWithEvents(w, w.otherProject, `Other ${'x'.repeat(i)}`, 0);
    const shop = project(await requestAt(w, 4000), 'demo/shop');
    expect(shop.runs).toEqual([]);
    expect(shop.findings.map((f) => f.id)).toEqual([finding.id]);
    expect(shop.notListed).toMatchObject({ latestRun: 1 });
  });

  it('never sends history or an exchange while a current record that would fit is missing', async () => {
    let seed = 11;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    let compared = 0;
    for (let round = 0; round < 12; round++) {
      const w = liveWorld();
      for (const p of [w.project, w.otherProject]) {
        addRuns(w, p, 1 + random(8), 10 + random(600));
        for (let i = random(9); i >= 0; i--) findingWithEvents(w, p, `Open ${'o'.repeat(i)}`, random(3) === 0 ? random(80) : random(3));
        const run = w.store.listRuns(w.alice.id, p.id)[0]!;
        for (let i = random(3); i > 0; i--) w.store.updateFinding(openFinding(w.store, p, run, `Resolved ${'r'.repeat(20 + i)}`).id, { status: 'verified_fixed', resolvedRunId: run.id });
      }
      addExchange(w, 1, random(300));
      const all = sentRecords(await requestAt(w, 1_000_000));
      // An empty reply is not stored as an exchange, so every question is asked with the same history.
      for (let budget = 1800; budget < 9000; budget += 397) {
        const { agent, personal } = answering(w, () => ' ', budgetOf(budget));
        await personal.ask(w.alice, 'How is everything?');
        const request = agent.requests[0];
        if (!request) continue;
        const sent = sentRecords(request);
        const current = sent.map((p) => ({
          ...p,
          runs: p.runs.filter((r) => r.id === all.find((a) => a.repository === p.repository)!.runs[0]!.id),
          findings: p.findings.filter((f) => f.status === 'open'),
          notes: [],
        }));
        const hasHistory = request.messages.length > 1 || JSON.stringify(current) !== JSON.stringify(sent);
        sent.forEach((p, i) => {
          const full = all.find((a) => a.repository === p.repository)!;
          const missing = full.findings.filter((f) => f.status === 'open' && !p.findings.some((k) => k.id === f.id));
          expect(p.notListed?.openFindings ?? 0).toBe(missing.length);
          if (!hasHistory) return;
          for (const finding of missing) {
            const swapped = current.map((c, j) => (j === i ? { ...c, findings: [...c.findings, finding] } : c));
            const content = request.messages.at(-1)!.content.replace(/<records>\n[\s\S]*\n<\/records>/, () => `<records>\n${safeJson({ projects: swapped })}\n</records>`);
            // The counts beside the records differ by a few words between the two prompts.
            expect(sizeOf(agent, { system: request.system, messages: [{ role: 'user', content }] })).toBeGreaterThan(budget - 40);
            compared += 1;
          }
        });
      }
    }
    expect(compared).toBeGreaterThan(50);
  });
});
