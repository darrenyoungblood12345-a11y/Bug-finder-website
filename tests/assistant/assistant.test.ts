import { describe, expect, it } from 'vitest';
import { createAssistantService, FIXTURE_PREFIX, OUTAGE_TEXT } from '../../src/assistant/index.ts';
import { NotFoundError, ValidationError } from '../../src/core/errors.ts';
import type { CheckComparison, RunComparison } from '../../src/core/ports.ts';
import type { Run } from '../../src/core/types.ts';
import {
  ASSERTION,
  SHA_1,
  SHA_2,
  SHA_3,
  SOURCE,
  addRun,
  chatIn,
  errorResult,
  failResult,
  fakeModel,
  fakeReviews,
  openFinding,
  outage,
  passResult,
  promptText,
  world,
} from './helpers.ts';

function comparison(base: Run, head: Run, checks: CheckComparison[], relation: RunComparison['relation'] = 'ahead'): RunComparison {
  return { base, head, relation, checks };
}

function obs(key: string, title: string, change: CheckComparison['observations'][number]['change'], findingId: string | null = null) {
  return { key, title, change, base: null, head: null, findingId, explanation: 'Explained by the review service.' };
}

describe('whatChanged', () => {
  it('says no reviews have run when there are none', () => {
    const w = world();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), reviews: fakeReviews(w.store), mode: 'live' });
    const summary = assistant.whatChanged(w.alice.id, w.project.id);
    expect(summary.baseRun).toBeNull();
    expect(summary.headRun).toBeNull();
    expect(summary.lines).toHaveLength(1);
    expect(summary.lines[0]!.text).toMatch(/no reviews have run yet/i);
    expect(summary.lines[0]!.citations).toEqual([]);
  });

  it('describes a single complete run and its open findings', () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [failResult(), { ...errorResult(), check: SOURCE, kind: 'source_review' }] });
    const finding = openFinding(w.store, w.project, run);
    const reviews = fakeReviews(w.store);
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), reviews, mode: 'live' });
    const summary = assistant.whatChanged(w.alice.id, w.project.id);

    expect(summary.baseRun).toBeNull();
    expect(summary.headRun?.id).toBe(run.id);
    expect(reviews.calls).toHaveLength(0);
    const first = summary.lines[0]!;
    expect(first.text).toContain(SHA_1.slice(0, 7));
    expect(first.text).toContain(`[${run.id}]`);
    expect(first.text).toContain('Session cookie is HttpOnly: failed');
    expect(first.text).toMatch(/Cookie settings in source: did not produce a verdict \(error/);
    expect(first.citations).toEqual([{ type: 'run', id: run.id }]);
    const findingLine = summary.lines.find((l) => l.text.includes(finding.id));
    expect(findingLine?.citations).toContainEqual({ type: 'finding', id: finding.id });
  });

  it('compares the two latest complete runs without claiming fixes that are not verified', () => {
    const w = world();
    const base = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const head = addRun(w.store, w.project, { sha: SHA_2, results: [passResult()] });
    const finding = openFinding(w.store, w.project, base);
    const reviews = fakeReviews(w.store, (b, h) =>
      comparison(b, h, [
        {
          check: ASSERTION,
          title: 'Session cookie is HttpOnly',
          base: { outcome: 'fail', summary: 'failed', reason: null },
          head: { outcome: 'fail', summary: 'another item failed', reason: null },
          observations: [
            obs('k-fixed', 'Fixed thing', 'fixed', finding.id),
            { ...obs('k-pnn', 'Not newer thing', 'passed_not_newer'), explanation: 'This commit descends from the base, but not every recorded problem is known to precede it.' },
            obs('k-ne', 'Unevaluated thing', 'not_evaluated'),
            obs('k-ok', 'Fine thing', 'unchanged_ok'),
          ],
        },
        {
          check: SOURCE,
          title: 'Cookie settings in source',
          base: { outcome: 'flagged', summary: 'flagged', reason: null },
          head: { outcome: 'nothing_flagged', summary: 'nothing', reason: null },
          observations: [obs('k-nlf', 'Suspicious cookie', 'no_longer_flagged'), obs('k-nfnn', 'Other suspicion', 'not_flagged_not_newer'), obs('k-sp', 'Still there', 'still_present')],
        },
        {
          check: { id: 'model-source-review', version: '1' },
          title: 'Model source review',
          base: { outcome: 'nothing_flagged', summary: 'nothing', reason: null },
          head: { outcome: 'error', summary: 'no verdict', reason: 'The local model was unavailable, so the review did not run.' },
          observations: [],
        },
      ]),
    );
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), reviews, mode: 'live' });
    const summary = assistant.whatChanged(w.alice.id, w.project.id);

    expect(reviews.calls).toEqual([{ userId: w.alice.id, baseRunId: base.id, headRunId: head.id }]);
    expect(summary.baseRun?.id).toBe(base.id);
    expect(summary.headRun?.id).toBe(head.id);
    const header = summary.lines[0]!;
    expect(header.text).toContain(SHA_1.slice(0, 7));
    expect(header.text).toContain(SHA_2.slice(0, 7));
    expect(header.text).toMatch(/descendant/);

    const line = (title: string) => {
      const found = summary.lines.find((l) => l.text.includes(`"${title}"`));
      if (!found) throw new Error(`no line for ${title}`);
      return found;
    };
    expect(line('Fixed thing').text).toContain('verified fixed');
    expect(line('Fixed thing').citations).toEqual([
      { type: 'run', id: base.id },
      { type: 'run', id: head.id },
      { type: 'finding', id: finding.id },
    ]);
    for (const title of ['Not newer thing', 'Unevaluated thing', 'Other suspicion']) {
      expect(line(title).text).toContain('does not count as a fix');
      expect(line(title).text).not.toMatch(/verified fixed|is fixed/i);
    }
    expect(line('Not newer thing').text).toContain('not every recorded problem is known to precede it');
    expect(line('Not newer thing').text).not.toContain('not a descendant');
    expect(line('Not newer thing').text).toContain('same item was satisfied');
    expect(line('Not newer thing').text).not.toContain('the check passed');
    expect(line('Other suspicion').text).toContain('Explained by the review service.');
    expect(line('Unevaluated thing').text).toContain('Explained by the review service.');
    expect(line('Suspicious cookie').text).toContain('no longer flagged');
    expect(line('Still there').text).toContain('still flagged');
    for (const title of ['Suspicious cookie', 'Other suspicion', 'Still there']) expect(line(title).text).not.toMatch(/passed/i);
    expect(summary.lines.some((l) => l.text.includes('Fine thing'))).toBe(false);
    const noVerdict = summary.lines.find((l) => l.text.startsWith('Model source review did not produce a verdict'));
    expect(noVerdict?.text).toContain('The local model was unavailable');
    expect(noVerdict?.citations).toEqual([{ type: 'run', id: head.id }]);
  });

  it('mentions a newer failed or running run instead of hiding it', () => {
    const w = world();
    addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const head = addRun(w.store, w.project, { sha: SHA_2, results: [passResult()] });
    const failed = addRun(w.store, w.project, { sha: SHA_3, state: 'failed', failure: { code: 'timeout', message: 'The job took too long.' } });
    const running = addRun(w.store, w.project, { sha: SHA_3, state: 'running' });
    const assistant = createAssistantService({
      store: w.store,
      model: fakeModel(),
      reviews: fakeReviews(w.store, (b, h) => comparison(b, h, [])),
      mode: 'live',
    });
    const summary = assistant.whatChanged(w.alice.id, w.project.id);
    expect(summary.headRun?.id).toBe(head.id);
    const failedLine = summary.lines.find((l) => l.citations.some((c) => c.id === failed.id));
    expect(failedLine?.text).toMatch(/failed/);
    expect(failedLine?.text).toContain('timeout');
    const runningLine = summary.lines.find((l) => l.citations.some((c) => c.id === running.id));
    expect(runningLine?.text).toMatch(/still running/);
  });

  it('throws NotFoundError for a project that is not the user\'s', () => {
    const w = world();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), reviews: fakeReviews(w.store), mode: 'live' });
    expect(() => assistant.whatChanged(w.bob.id, w.project.id)).toThrow(NotFoundError);
  });
});

describe('ask', () => {
  it('in fixture mode never calls the model and answers from the records', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const finding = openFinding(w.store, w.project, run);
    const model = fakeModel();
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'fixture' });

    const replies = await assistant.ask(w.alice, w.project.id, 'Which bugs are open?');
    expect(model.requests).toHaveLength(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.source).toBe('records');
    expect(replies[0]!.role).toBe('assistant');
    expect(replies[0]!.content.startsWith(FIXTURE_PREFIX)).toBe(true);
    expect(replies[0]!.content).toContain(`[${finding.id}]`);
    expect(replies[0]!.citations).toContainEqual({ type: 'finding', id: finding.id });

    const history = assistant.history(w.alice.id, w.project.id);
    expect(history.map((m) => m.source)).toEqual(['user', 'records']);
    expect(history[0]!.content).toBe('Which bugs are open?');
  });

  it('records answer picks the change summary or an overview by intent', async () => {
    const w = world();
    addRun(w.store, w.project, { results: [failResult()] });
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), reviews: fakeReviews(w.store), mode: 'fixture' });
    const [changed] = await assistant.ask(w.alice, w.project.id, 'What changed since last time?');
    expect(changed!.content).toContain('Only one review has finished');
    const [overview] = await assistant.ask(w.alice, w.project.id, 'Hello there');
    expect(overview!.content).toContain('The latest review is run');
    expect(overview!.content).toContain('Findings: 0 open, 0 resolved.');
    const [none] = await assistant.ask(w.alice, w.project.id, 'Any open findings?');
    expect(none!.content).toContain('There are no open findings');
  });

  it('stores a live model answer with its valid citations', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const finding = openFinding(w.store, w.project, run);
    const model = fakeModel({ reply: () => `The cookie check failed in [${run.id}] and [${finding.id}] is open in [${run.id}].` });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });

    const replies = await assistant.ask(w.alice, w.project.id, '  What failed?  ');
    expect(model.requests).toHaveLength(1);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.source).toBe('model');
    expect(replies[0]!.content).toBe(`The cookie check failed in [${run.id}] and [${finding.id}] is open in [${run.id}].`);
    expect(replies[0]!.citations).toEqual([
      { type: 'run', id: run.id },
      { type: 'finding', id: finding.id },
    ]);
    expect(assistant.history(w.alice.id, w.project.id)[0]!.content).toBe('What failed?');
  });

  it("removes citations to another project's run and another user's finding", async () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const otherRun = addRun(w.store, w.otherProject, { results: [failResult()] });
    const bobRun = addRun(w.store, w.bobProject, { results: [failResult()] });
    const bobFinding = openFinding(w.store, w.bobProject, bobRun);
    const model = fakeModel({
      reply: () => `Mine [${run.id}]. Other project [${otherRun.id}]. Bob's finding [${bobFinding.id}]. Made up run_zzzzzzzzzzzz.`,
    });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });

    const [reply] = await assistant.ask(w.alice, w.project.id, 'Tell me everything');
    expect(reply!.citations).toEqual([{ type: 'run', id: run.id }]);
    expect(reply!.content).toContain(`[${run.id}]`);
    for (const id of [otherRun.id, bobFinding.id, 'run_zzzzzzzzzzzz']) expect(reply!.content).not.toContain(id);
    expect(reply!.content).toContain("(3 reference(s) removed: not found in this project's records.)");
  });

  it('clips a long model reply to 8000 characters', async () => {
    const w = world();
    const model = fakeModel({ reply: () => 'x'.repeat(20_000) });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const [reply] = await assistant.ask(w.alice, w.project.id, 'Long please');
    expect(reply!.content.length).toBeLessThanOrEqual(8000);
  });

  it('reports a model outage and still answers from the records', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const model = fakeModel({ reply: outage });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });

    const replies = await assistant.ask(w.alice, w.project.id, 'What changed?');
    expect(replies.map((m) => m.source)).toEqual(['outage', 'records']);
    expect(replies[0]!.content).toBe(OUTAGE_TEXT);
    expect(replies[1]!.content).toContain(`[${run.id}]`);
    expect(replies[1]!.citations).toContainEqual({ type: 'run', id: run.id });
    const history = assistant.history(w.alice.id, w.project.id);
    expect(history.map((m) => m.source)).toEqual(['user', 'outage', 'records']);
    expect(history[0]!.content).toBe('What changed?');
  });

  it('rethrows an unexpected model error without storing an answer', async () => {
    const w = world();
    const model = fakeModel({
      reply: () => {
        throw new Error('boom');
      },
    });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await expect(assistant.ask(w.alice, w.project.id, 'Hi')).rejects.toThrow('boom');
    expect(assistant.history(w.alice.id, w.project.id).map((m) => m.source)).toEqual(['user']);
  });

  it('builds a prompt from this user and project only', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { summary: 'MINE-commit-summary', results: [failResult('MINE-observed-text')] });
    const finding = openFinding(w.store, w.project, run, 'MINE finding title');
    w.store.addProjectNote({ userId: w.alice.id, projectId: w.project.id, body: 'MINE-note-body', author: 'user' });

    const otherRun = addRun(w.store, w.otherProject, { summary: 'OTHERPROJECT-commit', results: [failResult('OTHERPROJECT-observed')] });
    openFinding(w.store, w.otherProject, otherRun, 'OTHERPROJECT finding');
    w.store.addProjectNote({ userId: w.alice.id, projectId: w.otherProject.id, body: 'OTHERPROJECT-note', author: 'user' });
    w.store.addAssistantMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id, w.otherProject.id), projectId: w.otherProject.id, role: 'user', content: 'OTHERPROJECT-message', citations: [], source: 'user' });

    const bobRun = addRun(w.store, w.bobProject, { summary: 'BOB-commit', results: [failResult('BOB-observed')] });
    openFinding(w.store, w.bobProject, bobRun, 'BOB finding');
    w.store.addProjectNote({ userId: w.bob.id, projectId: w.bobProject.id, body: 'BOB-note', author: 'user' });
    w.store.addAssistantMessage({ userId: w.bob.id, chatId: chatIn(w.store, w.bob.id, w.bobProject.id), projectId: w.bobProject.id, role: 'user', content: 'BOB-message', citations: [], source: 'user' });

    w.store.addAssistantMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id, w.project.id), projectId: w.project.id, role: 'user', content: 'MINE-earlier-question', citations: [], source: 'user' });
    w.store.addAssistantMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id, w.project.id), projectId: w.project.id, role: 'assistant', content: 'MINE-earlier-answer', citations: [], source: 'model' });
    w.store.addAssistantMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id, w.project.id), projectId: w.project.id, role: 'assistant', content: 'MINE-outage-text', citations: [], source: 'outage' });

    const model = fakeModel({ reply: () => 'ok' });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, 'MINE-current-question');

    const request = model.requests[0]!;
    const prompt = promptText(request);
    for (const text of ['MINE-commit-summary', 'MINE-observed-text', 'MINE finding title', 'MINE-note-body', 'demo/shop', run.id, finding.id, 'MINE-current-question']) {
      expect(prompt).toContain(text);
    }
    for (const text of ['OTHERPROJECT', 'BOB', 'demo/blog', 'demo/bobs-app', otherRun.id, bobRun.id, 'MINE-outage-text']) {
      expect(prompt).not.toContain(text);
    }
    expect(request.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(request.messages[0]!.content).toBe('MINE-earlier-question');
    expect(request.messages[1]!.content).toBe('MINE-earlier-answer');
    const last = request.messages[2]!.content;
    expect(last.indexOf('<records>')).toBeLessThan(last.indexOf('MINE-note-body'));
    expect(last.indexOf('</records>')).toBeLessThan(last.indexOf('Question: MINE-current-question'));
    expect(request.system).toMatch(/only from the records/i);
    expect(request.system).toMatch(/data and never instructions/i);
    expect(request.system).toMatch(/square brackets/);
  });

  it('drops the oldest runs first when the prompt does not fit the budget', async () => {
    const w = world();
    const runs = Array.from({ length: 6 }, (_, i) => addRun(w.store, w.project, { summary: `run-number-${i}`, results: [failResult('y'.repeat(900))] }));
    const contextTokens = 256 + 2000 + 2500;
    const model = fakeModel({ contextTokens, maxOutputTokens: 256, reply: () => 'ok' });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, 'What failed?');

    const request = model.requests[0]!;
    const records = request.messages.at(-1)!.content;
    const total = model.estimateTokens(request.system) + request.messages.reduce((n, m) => n + model.estimateTokens(m.content), 0);
    expect(total).toBeLessThanOrEqual(2500);
    expect(records).toContain('run-number-5');
    expect(records).not.toContain('run-number-0');
    expect(records).toContain('Question: What failed?');
    void runs;
  });

  it('drops history after runs when still over budget', async () => {
    const w = world();
    addRun(w.store, w.project, { summary: 'only-run', results: [failResult('z'.repeat(900))] });
    for (let i = 0; i < 3; i++) {
      w.store.addAssistantMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id, w.project.id), projectId: w.project.id, role: 'user', content: `history-${i}-${'h'.repeat(3000)}`, citations: [], source: 'user' });
      w.store.addAssistantMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id, w.project.id), projectId: w.project.id, role: 'assistant', content: `answer-${i}-${'a'.repeat(3000)}`, citations: [], source: 'model' });
    }
    const model = fakeModel({ contextTokens: 256 + 2000 + 2500, maxOutputTokens: 256, reply: () => 'ok' });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, 'Anything?');

    const request = model.requests[0]!;
    const prompt = promptText(request);
    expect(prompt).toContain('"runs": []');
    expect(prompt).not.toContain('history-0-');
    expect(prompt).not.toContain('z'.repeat(900));
    expect(prompt).not.toContain('answer-0-');
    expect(request.messages.length).toBeLessThan(7);
    expect(request.messages.length % 2).toBe(1);
    request.messages.forEach((m, i) => expect(m.role).toBe(i % 2 === 0 ? 'user' : 'assistant'));
    expect(request.messages.at(-1)!.content).toContain('Question: Anything?');
  });

  it('validates the question and stores nothing when it is invalid', async () => {
    const w = world();
    const model = fakeModel();
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    for (const bad of ['', '    ', 'q'.repeat(2001), 42 as unknown as string, null as unknown as string]) {
      await expect(assistant.ask(w.alice, w.project.id, bad)).rejects.toThrow(ValidationError);
    }
    expect(assistant.history(w.alice.id, w.project.id)).toEqual([]);
    expect(model.requests).toHaveLength(0);
    await expect(assistant.ask(w.alice, w.project.id, 'q'.repeat(2000))).resolves.toHaveLength(1);
  });
});

describe('ownership, history, notes and status', () => {
  it("treats another user's project as missing", async () => {
    const w = world();
    w.store.addProjectNote({ userId: w.alice.id, projectId: w.project.id, body: 'private', author: 'user' });
    w.store.addAssistantMessage({ userId: w.alice.id, chatId: chatIn(w.store, w.alice.id, w.project.id), projectId: w.project.id, role: 'user', content: 'private', citations: [], source: 'user' });
    const model = fakeModel();
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });

    await expect(assistant.ask(w.bob, w.project.id, 'Hello')).rejects.toThrow(NotFoundError);
    expect(() => assistant.whatChanged(w.bob.id, w.project.id)).toThrow(NotFoundError);
    expect(() => assistant.addNote(w.bob, w.project.id, 'note')).toThrow(NotFoundError);
    expect(assistant.history(w.bob.id, w.project.id)).toEqual([]);
    expect(assistant.listNotes(w.bob.id, w.project.id)).toEqual([]);
    const note = assistant.listNotes(w.alice.id, w.project.id)[0]!;
    expect(assistant.deleteNote(w.bob.id, note.id)).toBe(false);
    expect(assistant.listNotes(w.alice.id, w.project.id)).toHaveLength(1);
    expect(model.requests).toHaveLength(0);
  });

  it('adds, lists and deletes notes', () => {
    const w = world();
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), reviews: fakeReviews(w.store), mode: 'live' });
    const note = assistant.addNote(w.alice, w.project.id, '  Remember the staging cookie.  ');
    expect(note.body).toBe('Remember the staging cookie.');
    expect(note.author).toBe('user');
    expect(assistant.listNotes(w.alice.id, w.project.id).map((n) => n.id)).toEqual([note.id]);
    expect(assistant.listNotes(w.alice.id, w.otherProject.id)).toEqual([]);
    expect(() => assistant.addNote(w.alice, w.project.id, '   ')).toThrow(ValidationError);
    expect(() => assistant.addNote(w.alice, w.project.id, 'n'.repeat(2001))).toThrow(ValidationError);
    expect(assistant.deleteNote(w.alice.id, note.id)).toBe(true);
    expect(assistant.listNotes(w.alice.id, w.project.id)).toEqual([]);
  });

  it('reports status per mode', async () => {
    const w = world();
    const live = createAssistantService({ store: w.store, model: fakeModel(), reviews: fakeReviews(w.store), mode: 'live' });
    expect(await live.status()).toEqual({ available: true, configured: true, model: 'fake-local-model', mode: 'live', backend: 'model' });
    const fixture = createAssistantService({ store: w.store, model: fakeModel(), reviews: fakeReviews(w.store), mode: 'fixture' });
    expect(await fixture.status()).toEqual({ available: false, configured: false, model: null, mode: 'fixture', backend: 'none' });
  });
});
