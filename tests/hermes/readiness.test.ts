import { describe, expect, it } from 'vitest';
import { createAssistantService } from '../../src/assistant/index.ts';
import { createHermesAgents } from '../../src/hermes/agents.ts';
import { agentNameFor } from '../../src/hermes/names.ts';
import type { Project } from '../../src/core/types.ts';
import { renderAssistant } from '../../src/web/views/assistant.ts';
import type { ChatListView } from '../../src/web/views/chats.ts';
import { fakeModel, fakeReviews, world } from '../assistant/helpers.ts';
import { CHAT, MODEL_LIMITS, fakeHost, fakeTime, hermesConfig } from './helpers.ts';
import type { FakeHost } from './helpers.ts';

function directory(host: FakeHost) {
  const time = fakeTime();
  return createHermesAgents({
    hermes: hermesConfig(),
    model: MODEL_LIMITS,
    fetch: host.fetch,
    sleep: async () => undefined,
    client: { sleep: time.sleep, now: time.now, settleMs: 1000 },
  });
}

const creations = (host: FakeHost) => host.managerCalls().filter((c) => c.method !== 'GET');

/** The assistant page of a project before any chat: the page of a new chat. */
const noChats = (project: Project): ChatListView => ({ base: `/projects/${project.id}/assistant`, chats: [], current: null, search: '', more: false, all: false, answering: new Set() });

describe('agent readiness for one project', () => {
  it('does not call a reachable gateway a ready agent when the manager is down and the agent does not exist', async () => {
    const host = fakeHost();
    host.managerUp = false;
    const agents = directory(host);
    expect(await agents.available()).toBe(true); // the gateway itself is fine
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'unavailable' });
    expect(creations(host)).toEqual([]);
  });

  it('says a new agent will be set up when the manager is reachable, without creating it', async () => {
    const host = fakeHost();
    const agents = directory(host);
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'pending' });
    expect(creations(host)).toEqual([]);
    expect(host.homes.size).toBe(0);
  });

  it('reports an agent that is served and has only its memory as ready', async () => {
    const host = fakeHost();
    const agents = directory(host);
    await (await agents.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'ready' });

    host.toolsets = () => ['memory', 'terminal'];
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'unavailable' });
  });

  it('regression: calls an agent ready only when it could be prepared for its last question', async () => {
    const host = fakeHost();
    host.homes.add(agentNameFor('usr_alice', 'prj_shop'));
    host.served.add(agentNameFor('usr_alice', 'prj_shop'));
    const agents = directory(host); // a fresh process: the host serves the agent, and the manager's own health is fine
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'unchecked' });
    expect(creations(host)).toEqual([]);

    // This one home cannot be prepared (its settings cannot be read, say), which only the attempt shows.
    const client = await agents.clientFor('usr_alice', 'prj_shop');
    const real = host.fetch;
    let broken = true;
    const answers = (async (input: string | URL | Request, init?: RequestInit) => (broken && init?.method === 'PUT' ? new Response('{}', { status: 500 }) : real(input, init))) as typeof fetch;
    const failing = createHermesAgents({ hermes: hermesConfig(), model: MODEL_LIMITS, fetch: answers });
    await expect((await failing.clientFor('usr_alice', 'prj_shop')).chat(CHAT)).rejects.toThrow('status 500');
    expect(await failing.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'unavailable' });
    expect((await failing.readiness!('usr_bob', 'prj_shop')).agent).toBe('pending'); // it says nothing of another agent
    broken = false;
    await (await failing.clientFor('usr_alice', 'prj_shop')).chat(CHAT);
    expect(await failing.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'ready' });

    // An answer that fails later is the model's affair and not the agent's.
    host.answer = () => ({ failed: 'model down' });
    await client.chat(CHAT).catch(() => undefined);
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'ready' });
  });

  it('says on the page of an agent that was not asked anything yet that a question will show it', async () => {
    const w = world();
    const host = fakeHost();
    host.homes.add(agentNameFor(w.alice.id, w.project.id));
    host.served.add(agentNameFor(w.alice.id, w.project.id));
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents: directory(host), reviews: fakeReviews(w.store), mode: 'live' });
    const status = await assistant.status(w.alice.id, w.project.id);
    expect(status).toMatchObject({ available: true, agent: 'unchecked' });
    const page = renderAssistant({ mode: 'live', user: null, csrfToken: 'token' }, { project: w.project, status, changes: { baseRun: null, headRun: null, lines: [] }, chats: noChats(w.project), messages: [], notes: [] });
    expect(page).toContain('Whether it can answer is checked when you ask');
    expect(page).not.toContain('is available');
  });

  it('does not report an existing agent as ready when a question would still need the stopped manager', async () => {
    const host = fakeHost();
    host.homes.add(agentNameFor('usr_alice', 'prj_shop'));
    host.served.add(agentNameFor('usr_alice', 'prj_shop'));
    host.managerUp = false;
    const agents = directory(host); // a fresh process has not confirmed the agent yet
    expect(await agents.readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: true, agent: 'unavailable' });
  });

  it('reports an unreachable gateway apart from the agent', async () => {
    const host = fakeHost();
    host.gatewayUp = false;
    expect(await directory(host).readiness!('usr_alice', 'prj_shop')).toEqual({ gateway: false, agent: 'unavailable' });
  });

  it('shows the project status on the assistant page', async () => {
    const w = world();
    const host = fakeHost();
    host.managerUp = false;
    const assistant = createAssistantService({ store: w.store, model: fakeModel(), agents: directory(host), reviews: fakeReviews(w.store), mode: 'live' });
    const status = await assistant.status(w.alice.id, w.project.id);
    expect(status).toMatchObject({ available: false, backend: 'agent', gateway: true, agent: 'unavailable' });
    const page = renderAssistant({ mode: 'live', user: null, csrfToken: 'token' }, { project: w.project, status, changes: { baseRun: null, headRun: null, lines: [] }, chats: noChats(w.project), messages: [], notes: [] });
    expect(page).not.toContain('Your own agent for this project is available');
    expect(page).toContain('your agent for this project is not ready');

    host.managerUp = true;
    const pending = await assistant.status(w.alice.id, w.project.id);
    expect(pending).toMatchObject({ available: true, agent: 'pending' });
    const pendingPage = renderAssistant({ mode: 'live', user: null, csrfToken: 'token' }, { project: w.project, status: pending, changes: { baseRun: null, headRun: null, lines: [] }, chats: noChats(w.project), messages: [], notes: [] });
    expect(pendingPage).toContain('will be set up when you ask your first question');
    expect(host.homes.size).toBe(0);
  });
});
