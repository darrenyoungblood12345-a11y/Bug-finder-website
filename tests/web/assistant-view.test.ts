import { describe, expect, it } from 'vitest';
import type { AssistantMessage, Chat, Project } from '../../src/core/types.ts';
import { renderAssistant } from '../../src/web/views/assistant.ts';
import type { AssistantView } from '../../src/web/views/assistant.ts';
import type { ChatListView } from '../../src/web/views/chats.ts';

const project: Project = {
  id: 'prj_view0000',
  userId: 'usr_view0000',
  mode: 'live',
  repoId: 1,
  repoFullName: 'example-org/example-repo',
  installationId: 1,
  defaultBranch: 'main',
  accessState: 'ok' as Project['accessState'],
  accessCheckedAt: null,
  createdAt: '2026-12-19T12:00:00.000Z',
};

function message(source: AssistantMessage['source'], content: string): AssistantMessage {
  return { id: `msg_${source}`, userId: project.userId, projectId: project.id, role: source === 'user' ? 'user' : 'assistant', content, citations: [], source, createdAt: '2026-12-19T12:00:00.000Z', chatId: chat.id };
}

const chat: Chat = { id: 'chat_view0000', userId: project.userId, projectId: project.id, title: 'A chat', createdAt: '2026-12-19T12:00:00.000Z', lastMessageAt: '2026-12-19T12:00:00.000Z' };
/** The page with this one chat open. */
const chats: ChatListView = { base: `/projects/${project.id}/assistant`, chats: [{ ...chat, messageCount: 2 }], current: chat, search: '', more: false, all: false, answering: new Set() };

function page(status: AssistantView['status']): string {
  return renderAssistant(
    { mode: 'live', user: null, csrfToken: 'token' },
    { project, status, changes: { baseRun: null, headRun: null, lines: [] }, chats, messages: [message('user', 'Hello?'), message(status.backend === 'agent' ? 'agent' : 'model', 'An answer.')], notes: [] },
  );
}

describe('assistant page: who is answering', () => {
  it('says the user has an agent of their own for this project, and labels its answers', () => {
    const body = page({ available: true, configured: true, model: null, mode: 'live', backend: 'agent' });
    expect(body).toContain('Your own agent for this project is available.');
    expect(body).toContain('It keeps its memory for this project only');
    expect(body).toContain('<strong>Your agent</strong>');
    expect(body).not.toContain('Local model');
  });

  it('labels each answer by who gave it, also after the backend changed', () => {
    const body = renderAssistant(
      { mode: 'live', user: null, csrfToken: 'token' },
      { project, status: { available: true, configured: true, model: null, mode: 'live', backend: 'agent' }, changes: { baseRun: null, headRun: null, lines: [] }, chats, messages: [message('model', 'From before agents.'), message('agent', 'From the agent.')], notes: [] },
    );
    expect(body).toContain('<strong>Local model</strong>');
    expect(body).toContain('<strong>Your agent</strong>');
  });

  it('says so when the agent is unavailable', () => {
    const body = page({ available: false, configured: true, model: null, mode: 'live', backend: 'agent' });
    expect(body).toContain('Your agent for this project is unavailable. Reports are unaffected.');
  });

  it('treats an outage notice without the records response as no recorded answer', () => {
    const question = { ...message('user', 'Question'), turnId: 'turn-one' };
    const outage = { ...message('outage', 'Unavailable'), turnId: 'turn-one' };
    const records = { ...message('records', 'Records answer'), turnId: 'turn-one' };
    const render = (messages: AssistantMessage[]) => renderAssistant(
      { mode: 'live', user: null, csrfToken: 'token' },
      { project, status: { available: false, configured: true, model: null, mode: 'live' }, changes: { baseRun: null, headRun: null, lines: [] }, chats, messages, notes: [] },
    );
    expect(render([question, outage])).toContain('No answer is recorded for this question on this page. It may still be processing.');
    expect(render([question, outage, records])).not.toContain('No answer is recorded for this question');
  });

  it('keeps the wording for the bare local model', () => {
    const body = page({ available: true, configured: true, model: 'local-model-name', mode: 'live', backend: 'model' });
    expect(body).toContain('The local model (local-model-name) is available.');
    expect(body).toContain('<strong>Local model</strong>');
    expect(body).not.toContain('Your agent');
  });
});
