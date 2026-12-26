import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunPatch } from '../../src/core/ports.ts';
import type { ModelUsage } from '../../src/core/types.ts';
import { SCHEMA_VERSION, openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { tokenUse } from '../../src/stats/tokens.ts';
import { newRunInput, world } from './helpers.ts';
import type { World } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const counts = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
const personal = (w: World, userId: string, c: ReturnType<typeof counts> | null) =>
  w.store.addTokenUse({ userId, mode: 'fixture', source: 'personal_agent', projectId: null, model: 'Hermes agent', counts: c });

function usage(overrides: Partial<ModelUsage> = {}): ModelUsage {
  return { model: 'local-model', contextTokens: 1000, calls: 2, callsWithoutUsage: 0, inputTokens: 300, outputTokens: 50, totalTokens: 350, cachedInputTokens: null, reasoningTokens: null, largestPromptTokens: 200, inFlight: null, ...overrides };
}

describe('token use of answers', () => {
  it('adds up what was recorded, per source, for its user only', () => {
    const w = world();
    personal(w, w.alice.id, counts(100, 20));
    personal(w, w.alice.id, counts(50, 5));
    w.store.addTokenUse({ userId: w.alice.id, mode: 'fixture', source: 'assistant', projectId: w.aliceProject.id, model: 'local-model', counts: counts(7, 3) });
    personal(w, w.bob.id, counts(9000, 1000));

    expect(w.store.sumTokenUse(w.alice.id, 'fixture')).toEqual([
      { source: 'assistant', calls: 1, callsWithoutCounts: 0, inputTokens: 7, outputTokens: 3, totalTokens: 10 },
      { source: 'personal_agent', calls: 2, callsWithoutCounts: 0, inputTokens: 150, outputTokens: 25, totalTokens: 175 },
    ]);
    expect(w.store.sumTokenUse(w.bob.id, 'fixture')).toEqual([{ source: 'personal_agent', calls: 1, callsWithoutCounts: 0, inputTokens: 9000, outputTokens: 1000, totalTokens: 10000 }]);
    expect(w.store.sumTokenUse('usr_missing000000', 'fixture')).toEqual([]);
  });

  it('counts an answer that came without counts as a call, and adds nothing for it', () => {
    const w = world();
    personal(w, w.alice.id, null);
    expect(w.store.sumTokenUse(w.alice.id, 'fixture')).toEqual([{ source: 'personal_agent', calls: 1, callsWithoutCounts: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 }]);
    personal(w, w.alice.id, counts(10, 1));
    expect(w.store.sumTokenUse(w.alice.id, 'fixture')).toEqual([{ source: 'personal_agent', calls: 2, callsWithoutCounts: 1, inputTokens: 10, outputTokens: 1, totalTokens: 11 }]);
  });

  it('keeps the modes apart and leaves out what was recorded before the given time', () => {
    const w = world();
    personal(w, w.alice.id, counts(1, 1));
    w.clock.advance(60_000);
    const later = w.clock.now().toISOString();
    personal(w, w.alice.id, counts(10, 10));
    w.store.addTokenUse({ userId: w.alice.id, mode: 'live', source: 'personal_agent', projectId: null, model: 'Hermes agent', counts: counts(500, 500) });

    expect(w.store.sumTokenUse(w.alice.id, 'fixture')[0]).toMatchObject({ calls: 2, totalTokens: 22 });
    expect(w.store.sumTokenUse(w.alice.id, 'fixture', later)[0]).toMatchObject({ calls: 1, totalTokens: 20 });
    expect(w.store.sumTokenUse(w.alice.id, 'live')[0]).toMatchObject({ calls: 1, totalTokens: 1000 });
  });

  it('says when the first answer was recorded', () => {
    const w = world();
    expect(w.store.firstTokenUseAt(w.alice.id, 'fixture')).toBeNull();
    const first = w.clock.now().toISOString();
    personal(w, w.alice.id, null);
    w.clock.advance(1000);
    personal(w, w.alice.id, counts(1, 1));
    expect(w.store.firstTokenUseAt(w.alice.id, 'fixture')).toBe(first);
    expect(w.store.firstTokenUseAt(w.alice.id, 'live')).toBeNull();
    expect(w.store.firstTokenUseAt(w.bob.id, 'fixture')).toBeNull();
  });

  it('keeps the sums when the chat of an answer is deleted, and stores no text', () => {
    const w = world();
    const chat = w.store.createChat({ userId: w.alice.id, projectId: null, title: 'About everything' });
    w.store.addPersonalAgentMessage({ userId: w.alice.id, chatId: chat.id, role: 'user', content: 'a private question', citations: [], source: 'user' });
    personal(w, w.alice.id, counts(40, 2));
    expect(w.store.deleteChat(w.alice.id, chat.id)).toBe(true);
    expect(w.store.sumTokenUse(w.alice.id, 'fixture')[0]).toMatchObject({ calls: 1, totalTokens: 42 });
  });

  it('refuses a row for a user that does not exist', () => {
    const w = world();
    expect(() => personal(w, 'usr_missing000000', counts(1, 1))).toThrow();
  });
});

describe("model use of a user's reviews", () => {
  it("lists the user's reviews of this mode under the time they finished, with what the lab reported of each", () => {
    const w = world();
    const checksRequested = [{ id: 'model-source-review', version: '1' }];
    const add = (patch: RunPatch, project = w.aliceProject) => w.store.updateRun(w.store.createRun(newRunInput(project, { checksRequested })).id, patch);
    add({ state: 'complete', startedAt: '2026-12-19T12:01:00.000Z', finishedAt: '2026-12-19T12:05:00.000Z', modelUsage: [usage()] });
    add({ state: 'running', attempt: 2, startedAt: '2026-12-19T12:07:00.000Z', modelUsage: [usage({ calls: 1, inputTokens: 5, outputTokens: 5, totalTokens: 10 })] }, w.aliceOtherProject);
    // No model was asked, and nothing was reported: two different things.
    add({ state: 'complete', finishedAt: '2026-12-19T12:08:00.000Z', modelUsage: [] });
    add({ state: 'failed', failure: { code: 'timeout', message: 'Too slow.' }, finishedAt: '2026-12-19T12:09:00.000Z', modelUsage: null });
    add({ state: 'complete', modelUsage: [usage({ totalTokens: 999_999 })] }, w.bobProject);

    const common = { state: 'complete', attempt: 1, failureCode: null, started: false, checksRequested };
    expect(w.store.listReviewModelUse(w.alice.id, 'fixture')).toEqual([
      { ...common, at: '2026-12-19T12:05:00.000Z', started: true, usage: [usage()] },
      { ...common, at: '2026-12-19T12:07:00.000Z', started: true, state: 'running', attempt: 2, usage: [usage({ calls: 1, inputTokens: 5, outputTokens: 5, totalTokens: 10 })] },
      { ...common, at: '2026-12-19T12:08:00.000Z', usage: [] },
      { ...common, at: '2026-12-19T12:09:00.000Z', state: 'failed', failureCode: 'timeout', usage: null },
    ]);
    expect(w.store.listReviewModelUse(w.alice.id, 'live')).toEqual([]);
    expect(w.store.listReviewModelUse(w.bob.id, 'fixture')).toHaveLength(1);
  });

  it('tells stored numbers that cannot be read from none, and from a review of before they were kept', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bf-token-use-'));
    dirs.push(dir);
    const file = join(dir, 'app.db');
    const before = MIGRATIONS.findIndex((sql) => sql.includes('ADD COLUMN model_usage'));
    expect(before).toBeGreaterThan(0);
    const old = new Database(file);
    for (const sql of MIGRATIONS.slice(0, before)) old.exec(sql);
    old.pragma(`user_version = ${before}`);
    old.prepare("INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at) VALUES ('usr_old000000', NULL, 'old', 'Old', 1, '2026-12-01T00:00:00.000Z')").run();
    old
      .prepare(
        `INSERT INTO projects (id, user_id, mode, repo_id, repo_full_name, installation_id, default_branch, access_state, access_checked_at, created_at)
         VALUES ('prj_old000000', 'usr_old000000', 'live', 1, 'demo/shop', NULL, 'main', 'ok', NULL, '2026-12-01T00:00:00.000Z')`,
      )
      .run();
    const review = old.prepare(
      `INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, checks_requested, idempotency_key, snapshot_id, state, attempt, commit_relations, reconciled, created_at, finished_at)
       VALUES (@id, 'prj_old000000', 'usr_old000000', 'live', 'abc', 'A commit', '[{"id":"model-source-review","version":"1"}]', @id, 'snapshot', 'complete', 1, '{}', 1, @at, @at)`,
    );
    for (const [id, at] of [['run_old1', '2026-12-02T00:00:00.000Z'], ['run_old2', '2026-12-03T00:00:00.000Z'], ['run_old3', '2026-12-04T00:00:00.000Z']]) review.run({ id, at });
    old.close();

    openStore({ path: file }).close();
    const damaged = new Database(file);
    damaged.prepare("UPDATE runs SET model_usage = 'not json' WHERE id = 'run_old2'").run();
    damaged.prepare("UPDATE runs SET model_usage = '[{\"model\":\"m\",\"calls\":-1}]' WHERE id = 'run_old3'").run();
    damaged.close();
    const store = openStore({ path: file });
    expect(store.listReviewModelUse('usr_old000000', 'live').map((r) => [r.at, r.usage])).toEqual([
      ['2026-12-02T00:00:00.000Z', null],
      ['2026-12-03T00:00:00.000Z', 'unreadable'],
      ['2026-12-04T00:00:00.000Z', 'unreadable'],
    ]);
    expect(tokenUse({ store, mode: 'live' }, 'usr_old000000').periods.at(-1)?.reviewGaps).toEqual({ notReported: 1, unreadable: 2, earlierAttemptsLost: 0 });
    store.close();
  });
});

describe('the token use migration', () => {
  it('adds the table to a database of the version before, and keeps what is in it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bf-token-use-'));
    dirs.push(dir);
    const file = join(dir, 'app.db');
    const before = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE token_use'));
    expect(before).toBeGreaterThan(0);
    const old = new Database(file);
    old.pragma('foreign_keys = ON');
    for (const sql of MIGRATIONS.slice(0, before)) old.exec(sql);
    old.pragma(`user_version = ${before}`);
    old.prepare("INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at) VALUES ('usr_old000000', NULL, 'old', 'Old', 1, '2026-12-01T00:00:00.000Z')").run();
    old.close();

    const store = openStore({ path: file });
    expect(store.getUser('usr_old000000')?.login).toBe('old');
    store.addTokenUse({ userId: 'usr_old000000', mode: 'live', source: 'assistant', projectId: null, model: 'm', counts: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
    expect(store.sumTokenUse('usr_old000000', 'live')[0]).toMatchObject({ source: 'assistant', totalTokens: 3 });
    store.close();
    const check = new Database(file);
    expect(check.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    check.close();
  });
});
