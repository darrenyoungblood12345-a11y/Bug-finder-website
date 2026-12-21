import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { NotFoundError } from '../../src/core/errors.ts';
import { SCHEMA_VERSION, openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import { world } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const databasePath = () => {
  const dir = mkdtempSync(join(tmpdir(), 'bug-finder-personal-'));
  dirs.push(dir);
  return join(dir, 'store.sqlite');
};
const question = (userId: string, content: string) => ({ userId, role: 'user' as const, content, citations: [], source: 'user' as const });

describe('personal agent messages', () => {
  it('round-trips messages, each user seeing only their own', () => {
    const w = world();
    const asked = w.store.addPersonalAgentMessage({ ...question(w.alice.id, 'hi'), turnId: 'turn-1' });
    const citations = [{ type: 'run' as const, id: 'run_00000000' }];
    const answered = w.store.addPersonalAgentMessage({ userId: w.alice.id, role: 'assistant', content: 'hello', citations, source: 'agent', turnId: 'turn-1' });
    const bobs = w.store.addPersonalAgentMessage(question(w.bob.id, 'mine'));
    expect(answered).toMatchObject({ userId: w.alice.id, role: 'assistant', content: 'hello', citations, source: 'agent', turnId: 'turn-1' });
    expect(answered.id).toMatch(/^msg_/);
    expect(bobs.turnId).toBeNull();
    expect(w.store.listPersonalAgentMessages(w.alice.id)).toEqual([asked, answered]);
    expect(w.store.listPersonalAgentMessages(w.bob.id)).toEqual([bobs]);
    expect(w.store.listPersonalAgentMessages('usr_missing000000')).toEqual([]);
    // They are not part of any project's conversation.
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id)).toEqual([]);
  });

  it('lists oldest first, also within one instant, and a limit keeps the newest', () => {
    const w = world();
    for (const content of ['a', 'b', 'c']) w.store.addPersonalAgentMessage(question(w.alice.id, content));
    w.clock.advance(1000);
    w.store.addPersonalAgentMessage(question(w.alice.id, 'd'));
    const list = (limit?: number) => w.store.listPersonalAgentMessages(w.alice.id, { limit }).map((m) => m.content);
    expect(list()).toEqual(['a', 'b', 'c', 'd']);
    expect(list(2)).toEqual(['c', 'd']);
    expect(list(0)).toEqual([]);
    expect(list(50)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('refuses a user who does not exist', () => {
    const w = world();
    expect(() => w.store.addPersonalAgentMessage(question('usr_missing000000', 'hi'))).toThrow(NotFoundError);
  });

  it('goes away with its user', () => {
    const path = databasePath();
    const store = openStore({ path });
    const alice = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
    const bob = store.ensureFixtureUser({ login: 'bob', displayName: 'Bob' });
    store.addPersonalAgentMessage(question(alice.id, 'hers'));
    store.addPersonalAgentMessage(question(bob.id, 'his'));
    store.close();
    const raw = new Database(path);
    raw.pragma('foreign_keys = ON');
    raw.prepare('DELETE FROM users WHERE id = ?').run(alice.id);
    expect(raw.prepare('SELECT content FROM personal_agent_messages').all()).toEqual([{ content: 'his' }]);
    raw.close();
  });

  it('is added to an older database, which keeps its rows', () => {
    const path = databasePath();
    const before = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE personal_agent_messages'));
    expect(before).toBeGreaterThan(0);
    const raw = new Database(path);
    for (const sql of MIGRATIONS.slice(0, before)) raw.exec(sql);
    raw.pragma(`user_version = ${before}`);
    raw.prepare(`INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at) VALUES ('usr_legacy0000', NULL, 'old', 'Old', 1, '2026-01-01T00:00:00.000Z')`).run();
    raw.close();

    const store = openStore({ path });
    expect(store.getUser('usr_legacy0000')!.login).toBe('old');
    expect(store.listPersonalAgentMessages('usr_legacy0000')).toEqual([]);
    const added = store.addPersonalAgentMessage(question('usr_legacy0000', 'hi'));
    expect(store.listPersonalAgentMessages('usr_legacy0000')).toEqual([added]);
    store.close();
    const upgraded = new Database(path, { readonly: true });
    expect(upgraded.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    upgraded.close();
  });
});
