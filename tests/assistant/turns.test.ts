import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { completePairs, createAssistantService } from '../../src/assistant/index.ts';
import { exchangesOf } from '../../src/chats/exchanges.ts';
import { openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { chatIn, fakeModel, fakeReviews, world } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A model whose answers are released by the test, one question at a time. */
function heldModel() {
  const waiting = new Map<string, (answer: string) => void>();
  const model = fakeModel({
    reply: (request) => {
      const last = request.messages.at(-1)!.content;
      const question = /Question: (.*)$/.exec(last)![1]!;
      return new Promise<string>((resolve) => waiting.set(question, resolve));
    },
  });
  return { model, release: (question: string, answer: string) => waiting.get(question)!(answer) };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

describe('overlapping questions', () => {
  it('pairs each question with its own answer, in the transcript and in the history sent to the model', async () => {
    const w = world();
    const { model, release } = heldModel();
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });

    // Two tabs: both questions are stored before either answer.
    const first = assistant.ask(w.alice, w.project.id, 'question-one');
    const second = assistant.ask(w.alice, w.project.id, 'question-two');
    await tick();
    release('question-one', 'answer-one');
    await first;
    release('question-two', 'answer-two');
    await second;

    const stored = w.store.listAssistantMessages(w.alice.id, w.project.id).map((m) => m.content);
    expect(stored).toEqual(['question-one', 'question-two', 'answer-one', 'answer-two']);
    expect(assistant.history(w.alice.id, w.project.id).map((m) => m.content)).toEqual(['question-one', 'answer-one', 'question-two', 'answer-two']);

    const third = assistant.ask(w.alice, w.project.id, 'question-three');
    await tick();
    release('question-three', 'answer-three');
    await third;
    const sent = model.requests.at(-1)!.messages;
    expect(sent.slice(0, -1).map((m) => m.content)).toEqual(['question-one', 'answer-one', 'question-two', 'answer-two']);
  });

  it('pairs by turn even when the answers arrive in the other order', () => {
    const base = { userId: 'u', projectId: 'p', citations: [], createdAt: '2026-01-01T00:00:00.000Z' };
    const m = (id: string, role: 'user' | 'assistant', source: 'user' | 'model' | 'outage' | 'records', turnId: string | null) => ({ ...base, id, role, source, content: id, turnId });
    const rows = [m('q1', 'user', 'user', 't1'), m('q2', 'user', 'user', 't2'), m('a2', 'assistant', 'model', 't2'), m('o1', 'assistant', 'outage', 't1'), m('r1', 'assistant', 'records', 't1')];
    expect(completePairs(exchangesOf(rows).reverse()).map((r) => r.id)).toEqual(['q2', 'a2']);
    expect(exchangesOf(rows).flat().map((r) => r.id)).toEqual(['q1', 'o1', 'r1', 'q2', 'a2']);
  });
});

describe('turns that are not complete', () => {
  const row = (id: string, turnId: string | null, source?: 'model' | 'outage' | 'records') => ({ id, role: id.startsWith('q') ? ('user' as const) : ('assistant' as const), source: source ?? (id.startsWith('q') ? ('user' as const) : ('model' as const)), turnId });
  const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

  it('shows a question whose answer never arrived on its own, and keeps it out of the history', () => {
    const rows = [row('q1', 't1'), row('q2', 't2'), row('a2', 't2'), row('q3', 't3')];
    expect(ids(exchangesOf(rows).flat())).toEqual(['q1', 'q2', 'a2', 'q3']);
    expect(ids(completePairs(exchangesOf(rows).reverse()))).toEqual(['q2', 'a2']);
  });

  it('keeps a failed turn from taking the answer of an overlapping one', async () => {
    const w = world();
    let fail: (error: Error) => void = () => undefined;
    let answer: (text: string) => void = () => undefined;
    const model = fakeModel({
      reply: (request) =>
        new Promise<string>((resolve, reject) => {
          if (request.messages.at(-1)!.content.endsWith('question-one')) fail = reject;
          else answer = resolve;
        }),
    });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const first = assistant.ask(w.alice, w.project.id, 'question-one');
    const second = assistant.ask(w.alice, w.project.id, 'question-two');
    await tick();
    fail(new Error('unexpected'));
    await expect(first).rejects.toThrow('unexpected');
    answer('answer-two');
    await second;
    expect(assistant.history(w.alice.id, w.project.id).map((m) => m.content)).toEqual(['question-one', 'question-two', 'answer-two']);
    const third = assistant.ask(w.alice, w.project.id, 'question-three');
    await tick();
    answer('answer-three');
    await third;
    expect(model.requests.at(-1)!.messages.slice(0, -1).map((m) => m.content)).toEqual(['question-two', 'answer-two']);
  });

  it('never puts an answer under another question when its own is not stored, and keeps it out of the history', () => {
    const rows = [row('q2', 't2'), row('a1', 't1'), row('a2', 't2')];
    expect(exchangesOf(rows).map(ids)).toEqual([['q2', 'a2'], ['a1']]);
    expect(ids(completePairs(exchangesOf(rows).reverse()))).toEqual(['q2', 'a2']);
  });
});

describe('messages stored before turn ids', () => {
  const old = (...ids: string[]) => ids.map((id) => ({ id, role: id.startsWith('q') ? ('user' as const) : ('assistant' as const), source: id.startsWith('q') ? ('user' as const) : id.startsWith('o') ? ('outage' as const) : id.startsWith('r') ? ('records' as const) : ('model' as const), turnId: null }));

  it.each([
    ['overlapping questions', ['q1', 'q2', 'a1', 'a2'], []],
    ['a question asked while an earlier one waits', ['q1', 'q2', 'a1', 'q3', 'a2', 'a3'], []],
    ['clean exchanges around an overlap', ['q1', 'a1', 'q2', 'q3', 'a2', 'a3', 'q4', 'a4'], ['q1', 'a1', 'q4', 'a4']],
    ['an outage between two exchanges', ['q1', 'a1', 'q2', 'o2', 'r2', 'q3', 'a3'], ['q1', 'a1', 'q3', 'a3']],
    ['a list that starts inside an overlap', ['q2', 'a1', 'a2', 'q3', 'a3'], ['q3', 'a3']],
  ])('pairs only what is certain: %s', (_name, stored, expected) => {
    expect(completePairs(exchangesOf(old(...stored)).reverse()).map((m) => m.id)).toEqual(expected);
  });

  it('sends no pair that only looks like one because older messages were not read', async () => {
    const w = world();
    const chatId = chatIn(w.store, w.alice.id, w.project.id);
    const add = (content: string, source: 'user' | 'model' | 'outage' | 'records', turnId: string | null) =>
      w.store.addAssistantMessage({ userId: w.alice.id, projectId: w.project.id, chatId, role: source === 'user' ? 'user' : 'assistant', content, citations: [], source, turnId });
    add('old-one', 'user', null);
    add('old-two', 'user', null);
    add('answer to old-one', 'model', null); // old-two never got one
    // Exactly as many messages as make the newest fifty, with the new question, begin at old-two.
    for (let i = 0; i < 16; i++) {
      add(`q${i}`, 'user', `t${i}`);
      if (i > 0) add('no model', 'outage', `t${i}`);
      add('records', 'records', `t${i}`);
    }
    const model = fakeModel({ reply: () => 'new-answer' });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    await assistant.ask(w.alice, w.project.id, 'new-question');
    expect(model.requests[0]!.messages.slice(0, -1)).toEqual([]);
  });

  it('migrates an existing database and still shows and pairs its old messages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bug-finder-turns-'));
    dirs.push(dir);
    const path = join(dir, 'store.sqlite');
    const mine = MIGRATIONS.findIndex((sql) => sql.includes('turn_id'));
    expect(mine).toBeGreaterThan(0);

    const raw = new Database(path);
    for (let version = 0; version < mine; version++) raw.exec(MIGRATIONS[version]!);
    raw.pragma(`user_version = ${mine}`);
    const at = '2026-01-01T00:00:00.000Z';
    raw.prepare(`INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at) VALUES ('usr_legacy0000', NULL, 'old', 'Old', 1, ?)`).run(at);
    raw
      .prepare(`INSERT INTO projects (id, user_id, mode, repo_id, repo_full_name, installation_id, default_branch, access_state, access_checked_at, created_at) VALUES ('prj_legacy0000', 'usr_legacy0000', 'live', 1, 'demo/old', NULL, 'main', 'ok', NULL, ?)`)
      .run(at);
    const insert = raw.prepare(`INSERT INTO assistant_messages (id, user_id, project_id, role, content, citations, source, created_at) VALUES (?, 'usr_legacy0000', 'prj_legacy0000', ?, ?, '[]', ?, ?)`);
    insert.run('msg_legacy0001', 'user', 'old-question', 'user', '2026-01-01T00:00:01.000Z');
    insert.run('msg_legacy0002', 'assistant', 'old-answer', 'model', '2026-01-01T00:00:02.000Z');
    raw.close();

    const store = openStore({ path });
    const user = store.getUser('usr_legacy0000')!;
    const model = fakeModel({ reply: () => 'new-answer' });
    const assistant = createAssistantService({ store, model, reviews: fakeReviews(store), mode: 'live' });
    expect(assistant.history(user.id, 'prj_legacy0000').map((m) => [m.content, m.turnId])).toEqual([
      ['old-question', null],
      ['old-answer', null],
    ]);

    await assistant.ask(user, 'prj_legacy0000', 'new-question');
    expect(model.requests[0]!.messages.slice(0, -1).map((m) => m.content)).toEqual(['old-question', 'old-answer']);
    const shown = assistant.history(user.id, 'prj_legacy0000');
    expect(shown.map((m) => m.content)).toEqual(['old-question', 'old-answer', 'new-question', 'new-answer']);
    expect(shown[2]!.turnId).toBeTruthy();
    expect(shown[3]!.turnId).toBe(shown[2]!.turnId);
    store.close();
  });
});
