import Database from 'better-sqlite3';
import { MIGRATIONS } from '../../src/db/schema.ts';

/** How many migrations a database had when chats did not exist yet, and when they had just been added. */
export const BEFORE_CHATS = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE chats'));
export const FIRST_WITH_CHATS = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE token_use')) + 1;

/** The same for the first version that gave every message a chat, also one stored without it. */
export const FIRST_WITH_LATE_MESSAGES = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TRIGGER personal_agent_messages_without_chat')) + 1;

/** Brings a database up to `version` only, as the site of that time left it. */
export function migrateTo(db: Database.Database, version: number): void {
  for (let at = db.pragma('user_version', { simple: true }) as number; at < version; at++) {
    db.exec(MIGRATIONS[at]!);
    db.pragma(`user_version = ${at + 1}`);
  }
}

/** Opens (or makes) a database of an earlier version. The caller closes it. */
export function oldDatabase(path: string, version: number): Database.Database {
  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  migrateTo(db, version);
  return db;
}

export interface OldMessage {
  id: string;
  userId: string;
  role: 'user' | 'assistant';
  content: string;
  source: string;
  createdAt: string;
  turnId: string | null;
}

/** The statements with which the site stored messages before chats existed, word for word. */
export function oldWriter(db: Database.Database) {
  const insertPersonal = db.prepare(
    `INSERT INTO personal_agent_messages (id, user_id, role, content, citations, source, created_at, turn_id)
       VALUES (@id, @userId, @role, @content, @citations, @source, @createdAt, @turnId)`,
  );
  const insertInProject = db.prepare(
    `INSERT INTO assistant_messages (id, user_id, project_id, role, content, citations, source, created_at, turn_id)
       VALUES (@id, @userId, @projectId, @role, @content, @citations, @source, @createdAt, @turnId)`,
  );
  return {
    personal: (message: OldMessage) => void insertPersonal.run({ ...message, citations: '[]' }),
    inProject: (projectId: string, message: OldMessage) => void insertInProject.run({ ...message, projectId, citations: '[]' }),
  };
}

export function addOldUser(db: Database.Database, id: string, login: string, at: string): void {
  db.prepare('INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at) VALUES (?, NULL, ?, ?, 1, ?)').run(id, login, login, at);
}

export function addOldProject(db: Database.Database, id: string, userId: string, repoId: number, repoFullName: string, at: string): void {
  db.prepare(
    `INSERT INTO projects (id, user_id, mode, repo_id, repo_full_name, installation_id, default_branch, access_state, access_checked_at, created_at)
     VALUES (?, ?, 'fixture', ?, ?, NULL, 'main', 'ok', NULL, ?)`,
  ).run(id, userId, repoId, repoFullName, at);
}

/** A chat as the site itself makes one: a 16 character id, and no messages yet. */
export function addOldChat(db: Database.Database, chat: { id: string; userId: string; projectId: string | null; title: string; at: string }): void {
  db.prepare('INSERT INTO chats (id, user_id, project_id, title, created_at, last_message_at) VALUES (@id, @userId, @projectId, @title, @at, @at)').run(chat);
}
