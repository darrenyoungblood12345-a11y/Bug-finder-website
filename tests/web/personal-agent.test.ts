import { afterEach, describe, expect, it } from 'vitest';
import { ValidationError } from '../../src/core/errors.ts';
import type { PersonalAgentProject, PersonalAgentService, PersonalAgentStatus, PersonalAgentWaiting } from '../../src/core/ports.ts';
import type { Chat, PersonalAgentMessage, Project, Run } from '../../src/core/types.ts';
import { linkCitations } from '../../src/web/views/assistant.ts';

import { CITATION_NOTE, NOT_ANSWERED_TEXT, personalStatusLine } from '../../src/web/views/personal-agent.ts';
import { C1, Client, NOTES, SHOP, addProject, closeWorlds, finishRun, formValue, makeWorld, signIn, startReview, userIdOf } from './helpers.ts';
import type { World } from './helpers.ts';

afterEach(closeWorlds);

const FIXTURE: PersonalAgentStatus = { mode: 'fixture', backend: 'none', configured: false, available: false };
const READY: PersonalAgentStatus = { mode: 'live', backend: 'agent', configured: true, available: true, agent: 'ready', gateway: true };
const RUN_ID = 'run_00000000aaaa';
const FINDING_ID = 'fnd_00000000bbbb';
const TIME = '2026-12-19T12:00:00.000Z';

function message(source: PersonalAgentMessage['source'], content: string, citations: PersonalAgentMessage['citations'] = []): PersonalAgentMessage {
  return { id: 'msg_00000000cccc', userId: 'usr_view0000', role: source === 'user' ? 'user' : 'assistant', content, citations, source, createdAt: TIME, turnId: null, chatId: null };
}

interface Fake extends PersonalAgentService {
  asked: Array<{ userId: string; question: unknown }>;
  conversations: Map<string, PersonalAgentMessage[]>;
  listed: Map<string, PersonalAgentProject[]>;
  queued: Map<string, PersonalAgentWaiting[]>;
  current: PersonalAgentStatus;
}

/** The stand-in gives each user one chat, which exists from their first message on. */
const chatIdOf = (userId: string) => `chat_${userId.slice(4)}`;
const chatOf = (userId: string): Chat => ({ id: chatIdOf(userId), userId, projectId: null, title: 'The one chat', createdAt: TIME, lastMessageAt: TIME });
const chatAddressOf = (world: World, client: Client) => `/agent/chats/${chatIdOf(userIdOf(world, client))}`;

/** Everything is keyed by user id, as in the real service. Installed after the routes are registered. */
function install(world: World): Fake {
  const fake: Fake = {
    asked: [],
    conversations: new Map(),
    listed: new Map(),
    queued: new Map(),
    current: FIXTURE,
    status: async () => fake.current,
    async ask(user, question) {
      if (typeof question !== 'string' || question.trim() === '' || question.length > 2000) throw new ValidationError('The question must be between 1 and 2000 characters');
      fake.asked.push({ userId: user.id, question });
      const answer = message('records', `Answer to ${question}`);
      fake.conversations.set(user.id, [...fake.history(user.id), message('user', question), answer]);
      return [answer];
    },
    // The stand-in answers at once, so nothing is ever left waiting unless a test says so.
    submit(user, question) {
      if (typeof question !== 'string' || question.trim() === '' || question.length > 2000) throw new ValidationError('The question must be between 1 and 2000 characters');
      fake.asked.push({ userId: user.id, question });
      const asked = { ...message('user', question), chatId: chatIdOf(user.id) };
      fake.conversations.set(user.id, [...fake.history(user.id), asked, message('records', `Answer to ${question}`)]);
      return asked;
    },
    waiting: (userId) => fake.queued.get(userId) ?? [],
    idle: async () => undefined,
    stop: async () => undefined,
    history: (userId, chatId) => (chatId === undefined || chatId === chatIdOf(userId) ? (fake.conversations.get(userId) ?? []) : []),
    page: (userId, chatId) => ({ messages: fake.history(userId, chatId), earlier: null, later: null, stored: fake.history(userId, chatId).length }),
    chats: (userId) => (fake.conversations.has(userId) ? [{ ...chatOf(userId), messageCount: fake.history(userId).length }] : []),
    chat: (userId, chatId) => (fake.conversations.has(userId) && chatId === chatIdOf(userId) ? chatOf(userId) : null),
    renameChat: (userId) => chatOf(userId),
    deleteChat: (userId) => void fake.conversations.delete(userId),
    projects: (userId) => fake.listed.get(userId) ?? [],
  };
  world.services.personalAgent = fake;
  return fake;
}

/** The one script a page carries: the site's own file, named in the page's head and nowhere else. */
const SITE_SCRIPT = '<script src="/static/waiting.js" defer></script>';
function withoutSiteScript(body: string): string {
  expect(body.split(SITE_SCRIPT)).toHaveLength(2);
  expect(body.indexOf(SITE_SCRIPT)).toBeLessThan(body.indexOf('</head>'));
  return body.replace(SITE_SCRIPT, '');
}

const NAV_CURRENT = /<a class="[^"]*site-nav__link--current" href="([^"]*)" aria-current="page">/g;
const currentLinks = (body: string) => [...body.matchAll(NAV_CURRENT)].map((m) => m[1]);

describe('personal agent: access', () => {
  it('sends a signed-out visitor to the start for the page and for a question', async () => {
    const world = makeWorld();
    const fake = install(world);
    const visitor = new Client(world.app);
    for (const res of [await visitor.get('/agent'), await visitor.post('/agent/ask', { question: 'What changed?' })]) {
      expect(res.status).toBe(303);
      expect(res.location).toBe('/');
      expect(res.body).not.toContain('Personal agent');
    }
    expect(fake.asked).toEqual([]);
  });

  it('needs the CSRF token, then asks for the signed-in user and returns to the newest message', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    expect((await alex.post('/agent/ask', { question: 'What changed?' })).status).toBe(403);
    expect(fake.asked).toEqual([]);

    const page = await alex.get('/agent');
    expect(page.body).toContain('class="chat__empty"');

    expect(page.body).toMatch(/<textarea name="question"[^>]*maxlength="2000"[^>]*required>/);
    const res = await alex.post('/agent/ask', { _csrf: formValue(page.body, '_csrf'), question: 'What changed?\r\nAnd why?' });
    expect(res.status).toBe(303);
    expect(res.location).toBe(`/agent/chats/${chatIdOf(userIdOf(world, alex))}#newest`);
    expect(fake.asked).toEqual([{ userId: userIdOf(world, alex), question: 'What changed?\nAnd why?' }]);

    const after = (await alex.get(chatAddressOf(world, alex))).body;
    expect(after.match(/id="newest"/g)).toHaveLength(1);
    expect(after.indexOf('id="newest"')).toBeGreaterThan(after.indexOf('<strong>You</strong>'));
    expect(after).toMatch(/id="newest">\s*<p[^>]*><strong>From the records<\/strong>/);
  });

  it("never shows one user another user's conversation or projects", async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app, 'fixture-alex');
    const blake = await signIn(world.app, 'fixture-blake');
    await alex.post('/agent/ask', { _csrf: await alex.csrf(), question: 'A question only Alex asked' });
    fake.listed.set(userIdOf(world, alex), [listed('example-org/alex-repo')]);
    expect((await alex.get(chatAddressOf(world, alex))).body).toContain('A question only Alex asked');
    const other = (await blake.get('/agent')).body;
    expect(other).not.toContain('only Alex asked');
    expect(other).not.toContain('alex-repo');
    expect(other).toContain('class="chat__empty"');
  });

  it('carries the same security headers as the other pages', async () => {
    const world = makeWorld();
    install(world);
    const alex = await signIn(world.app);
    const agent = await alex.get('/agent');
    const projects = await alex.get('/projects');
    expect(agent.status).toBe(200);
    for (const name of ['content-security-policy', 'x-content-type-options', 'referrer-policy', 'x-frame-options', 'cache-control']) {
      expect(agent.headers[name], name).toBeDefined();
      expect(agent.headers[name], name).toBe(projects.headers[name]);
    }
    expect(withoutSiteScript(agent.body)).not.toContain('<script');
    expect(agent.body).not.toContain('style="');
  });
});

describe('personal agent: a refused question', () => {
  it('is reported on the page with the reason, and what was typed is kept and escaped', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    const typed = `</textarea><script>alert(1)</script>${'x'.repeat(2000)}`;
    const res = await alex.post('/agent/ask', { _csrf: await alex.csrf(), question: typed });
    expect(res.status).toBe(400);
    expect(res.body).toContain('Your question was not sent. The question must be between 1 and 2000 characters.');
    expect(res.body).toContain('&lt;/textarea&gt;&lt;script&gt;alert(1)&lt;/script&gt;xxx');
    expect(res.body).not.toContain('<script>');

    const missing = await alex.post('/agent/ask', { _csrf: await alex.csrf() });
    expect(missing.status).toBe(400);
    expect(missing.body).toContain('Your question was not sent. The question is missing.');
    expect(fake.asked).toEqual([]);
  });

  it('is told apart from a failure of the site, which gives the usual error page and no internal text', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    fake.submit = () => {
      throw new Error('SQLITE_FULL: internal detail');
    };
    const res = await alex.post('/agent/ask', { _csrf: await alex.csrf(), question: 'What changed?' });
    expect(res.status).toBe(500);
    expect(res.body).toContain('Something went wrong on our side. Please try again later.');
    expect(res.body).not.toMatch(/SQLITE|internal detail|Your question was not sent/);
  });
});

describe('personal agent: the conversation', () => {
  it('escapes messages, says who wrote each one, and links only cited ids', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    fake.conversations.set(userIdOf(world, alex), [
      message('user', 'Why <img src=x onerror=1>?'),
      message('agent', `<script>alert(1)</script>\nSee [${RUN_ID}] and [${FINDING_ID}], not [run_00000000dddd].`, [
        { type: 'run', id: RUN_ID },
        { type: 'finding', id: FINDING_ID },
      ]),
      message('outage', 'The agent could not be reached.'),
      message('records', `From the records: [${RUN_ID}].`),
    ]);
    const { body } = await alex.get(chatAddressOf(world, alex));
    expect([...body.matchAll(/<p class="conversation__meta"><strong>([^<]*)<\/strong>/g)].map((m) => m[1])).toEqual(['You', 'Your agent', 'Outage notice', 'From the records']);
    expect(body).toContain('2026-12-19 12:00:00 UTC');
    expect(body).toContain('Why &lt;img src=x onerror=1&gt;?');
    expect(body).toContain('<div class="prewrap" id="msg_00000000cccc">&lt;script&gt;alert(1)&lt;/script&gt;\nSee ');
    expect(withoutSiteScript(body)).not.toContain('<script');
    expect(body).not.toContain('<img');
    expect(body).not.toContain('<img src=x onerror=1>');
    expect(body.split(`href="/runs/${RUN_ID}"`)).toHaveLength(2); // the second mention has no citation
    expect(body).toContain(`href="/findings/${FINDING_ID}"`);
    expect(body).toContain('not [run_00000000dddd].');
  });
});

describe('personal agent: questions that wait for their answer', () => {
  const turn = (id: string, source: PersonalAgentMessage['source'], content: string): PersonalAgentMessage => ({ ...message(source, content), id: `msg_${id}${source}`, turnId: `msg_${id}` });
  const LIST = /<ol class="conversation" id="conversation" data-source="\/agent\/chats\/chat_[0-9a-z]+"( data-pending="true")?>/;

  it('shows a question at once, says how many are ahead of it, and marks the list for the page script', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    const id = userIdOf(world, alex);
    fake.conversations.set(id, [turn('1', 'user', 'answered question'), turn('1', 'agent', 'its answer'), turn('2', 'user', 'being answered'), turn('3', 'user', 'second in line'), turn('4', 'user', 'far back')]);
    fake.queued.set(id, [
      { turnId: 'msg_2', chatId: chatIdOf(id), ahead: 0 },
      { turnId: 'msg_3', chatId: chatIdOf(id), ahead: 1 },
      { turnId: 'msg_4', chatId: chatIdOf(id), ahead: 5 },
    ]);
    const { body } = await alex.get(chatAddressOf(world, alex));
    expect(LIST.exec(body)![1]).toBe(' data-pending="true"');
    const items = body.split('<li class="conversation__message').slice(1);
    expect(items.map((item) => /^ conversation__message--(\w+)/.exec(item)![1])).toEqual(['user', 'agent', 'user', 'waiting', 'user', 'waiting', 'user', 'waiting']);
    expect(items[3]).toContain('Being answered now. The answer shows here when it is ready.');
    expect(items[5]).toContain('Waiting in line: 1 question is ahead of this one.');
    expect(items[7]).toContain('Waiting in line: 5 questions are ahead of this one.');
    // Without the script, the answer is one click away.
    expect(items[3]).toContain(`<a href="/agent/chats/${chatIdOf(id)}#newest">Check now</a>`);
    expect(body).not.toContain(NOT_ANSWERED_TEXT);
    // The form stays, so the next question can be asked meanwhile.
    expect(body).toContain(`<form method="post" action="/agent/chats/${chatIdOf(id)}/ask" class="stack-form" data-waiting="Sending…">`);
  });

  it('does not mark the list when every question has its answer', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    fake.conversations.set(userIdOf(world, alex), [turn('1', 'user', 'answered question'), turn('1', 'records', 'its answer')]);
    const { body } = await alex.get(chatAddressOf(world, alex));
    expect(LIST.exec(body)![1]).toBeUndefined();
    expect(body).not.toContain('conversation__message--waiting');
    expect(body).not.toContain(NOT_ANSWERED_TEXT);
  });

  it('says so when a question has no answer and is not waiting any more, and stops refreshing', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    fake.conversations.set(userIdOf(world, alex), [turn('1', 'user', 'lost in a restart')]);
    const { body } = await alex.get(chatAddressOf(world, alex));
    expect(LIST.exec(body)![1]).toBeUndefined();
    expect(body).toContain(NOT_ANSWERED_TEXT);
    expect(body).not.toContain('conversation__message--waiting');
  });

  it("shows only the user's own waiting questions", async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    const blake = await signIn(world.app, 'fixture-blake');
    fake.conversations.set(userIdOf(world, alex), [turn('1', 'user', 'question of Alex')]);
    fake.queued.set(userIdOf(world, alex), [{ turnId: 'msg_1', chatId: chatIdOf(userIdOf(world, alex)), ahead: 0 }]);
    const other = await blake.get('/agent');
    expect(other.body).not.toContain('question of Alex');
    expect(other.body).not.toContain('data-pending');
  });

  it('serves the page script as a file of the site, and it holds no markup of its own', async () => {
    const world = makeWorld();
    const res = await world.app.inject({ method: 'GET', url: '/static/waiting.js' });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toMatch(/javascript/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    // The script only moves the server's own lists into the page: it builds no HTML and evaluates nothing.
    expect(res.body).not.toMatch(/innerHTML\s*=[^=]|outerHTML\s*=[^=]|insertAdjacentHTML|document\.write|eval\(|new Function/);
    expect(res.body).toContain("var LIST_IDS = ['conversation', 'chat-list'];");
    expect(res.body).toContain('document.importNode(fresh, true)');
  });
});

describe('personal agent: the project of each cited record', () => {
  const label = (path: string, id: string, project: string) => `[<a href="/${path}/${id}">${id} <span class="citation__project">· ${project}</span></a>]`;

  it('is shown on the link for a run and a finding of different projects, from the records and not the message', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const shop = await addProject(alex, SHOP.id);
    const shopRun = await startReview(alex, shop, C1);
    await finishRun(world, alex, shopRun);
    const finding = world.services.store.listFindings(userId, shop)[0]!.id;
    const notes = await addProject(alex, NOTES.id);
    const notesRun = await startReview(alex, notes, NOTES.commits[0]!.sha);
    fake.conversations.set(userId, [
      message('agent', `In ${SHOP.fullName}, all passed in [${notesRun}], unlike [${finding}].`, [
        { type: 'run', id: notesRun },
        { type: 'finding', id: finding },
      ]),
    ]);
    const { body } = await alex.get(chatAddressOf(world, alex));
    expect(body).toContain(`In ${SHOP.fullName}, all passed in ${label('runs', notesRun, NOTES.fullName)}, unlike ${label('findings', finding, SHOP.fullName)}.`);
  });

  it("is left out for another user's record, whose project is not named", async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app, 'fixture-alex');
    const blake = await signIn(world.app, 'fixture-blake');
    const project = await addProject(alex, SHOP.id);
    const run = await startReview(alex, project, C1);
    await finishRun(world, alex, run);
    const finding = world.services.store.listFindings(userIdOf(world, alex), project)[0]!.id;
    fake.conversations.set(userIdOf(world, blake), [
      message('agent', `See [${run}] and [${finding}].`, [
        { type: 'run', id: run },
        { type: 'finding', id: finding },
      ]),
    ]);
    const { body } = await blake.get(chatAddressOf(world, blake));
    expect(body).toContain(`See [<a href="/runs/${run}">${run}</a>] and [<a href="/findings/${finding}">${finding}</a>].`);
    expect(body).not.toContain('citation__project');
    expect(body).not.toContain(SHOP.fullName);
  });

  it('is left out for a project of the other mode, and is escaped', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const { store } = world.services;
    const runIn = (mode: 'fixture' | 'live', repoFullName: string) => {
      const project = store.createProject({ userId, mode, repoId: 991, repoFullName, installationId: null, defaultBranch: 'main' });
      return store.createRun({ projectId: project.id, userId, mode, commitSha: C1, commitSummary: '', commitCommittedAt: null, checksRequested: [], idempotencyKey: `key-${mode}`, snapshotId: `snap-${mode}`, commitRelations: {} }).id;
    };
    const here = runIn('fixture', 'example-org/<b>"one"</b>');
    const elsewhere = runIn('live', 'example-org/other-mode');
    fake.conversations.set(userId, [
      message('agent', `[${here}] [${elsewhere}]`, [
        { type: 'run', id: here },
        { type: 'run', id: elsewhere },
      ]),
    ]);
    const { body } = await alex.get(chatAddressOf(world, alex));
    expect(body).toContain(`${label('runs', here, 'example-org/&lt;b&gt;&quot;one&quot;&lt;/b&gt;')} [<a href="/runs/${elsewhere}">${elsewhere}</a>]`);
    expect(body).not.toContain('other-mode');
  });

  it('changes nothing on the per-project assistant page', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const citations: PersonalAgentMessage['citations'] = [
      { type: 'run', id: RUN_ID },
      { type: 'finding', id: FINDING_ID },
    ];
    const content = `<b>See</b> [${RUN_ID}],\n[${FINDING_ID}] & [run_00000000dddd].`;
    // What the page rendered for this text before links could name a project.
    const before =
      '&lt;b&gt;See&lt;/b&gt; [<a href="/runs/run_00000000aaaa">run_00000000aaaa</a>],\n[<a href="/findings/fnd_00000000bbbb">fnd_00000000bbbb</a>] &amp; [run_00000000dddd].';
    expect(linkCitations(content, citations).value).toBe(before);
    world.services.store.createChat({ userId: userIdOf(world, alex), projectId, title: 'A chat' });
    world.services.assistant.page = () => ({ messages: [{ ...message('agent', content, citations), projectId }], earlier: null, later: null, stored: 1 });
    const { body } = await alex.get(`/projects/${projectId}/assistant`);
    expect(body).toContain(`<li class="conversation__message conversation__message--agent" id="newest">
            <p class="conversation__meta"><strong>Your agent</strong> <span class="muted">2026-12-19 12:00:00 UTC</span></p>
            <div class="prewrap" id="msg_00000000cccc">${before}</div>
          </li>`);
    expect(body).not.toContain(CITATION_NOTE);
  });

  it('is explained wherever an agent can answer or has answered', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    const shown = async () => (await alex.get(chatAddressOf(world, alex))).body.includes(CITATION_NOTE);
    fake.conversations.set(userIdOf(world, alex), [message('records', 'Nothing yet.')]);
    expect(await shown()).toBe(false);
    fake.current = READY;
    expect(await shown()).toBe(true);
    fake.current = { ...READY, available: false, agent: 'unavailable' };
    expect(await shown()).toBe(true);
    fake.current = FIXTURE;
    fake.conversations.set(userIdOf(world, alex), [message('agent', 'An earlier answer.'), message('records', 'Nothing yet.')]);
    expect(await shown()).toBe(true);
  });
});

const STILL_TRIED = 'Each question is still tried with your agent first, and is answered from the records if your agent cannot answer it. Reports are unaffected.';

/** Every other sentence on the page about who answers, by what the status lets it expect. */
const SENTENCES = {
  records: ['<h2>What the answers cover</h2>'],
  doubtful: ['Whether your agent or the records answer, the answer is about these projects.', 'An answer may take a while, because your agent is tried first.'],
  agent: ['Each question is sent to your agent with the records of these projects, as far as they fit.', 'Your agent may take a while to answer.'],
};
type Expected = keyof typeof SENTENCES;

describe('personal agent: who answers', () => {
  const cases: Array<[string, PersonalAgentStatus, string, Expected]> = [
    ['fixture mode', FIXTURE, '', 'records'],
    ['no agent host', { ...FIXTURE, mode: 'live' }, 'No personal agent is configured. Answers use project records.', 'records'],
    ['ready', READY, 'Your own personal agent is available. It covers all of your projects and keeps its memory for you alone.', 'agent'],
    ['pending', { ...READY, agent: 'pending' }, 'Your own personal agent will be set up when you ask your first question. It covers all of your projects', 'agent'],
    ['unchecked', { ...READY, agent: 'unchecked' }, 'Your questions go to your own personal agent. Whether it can answer is checked when you ask; if it cannot, the records answer.', 'agent'],
    ['agent unavailable', { ...READY, available: false, agent: 'unavailable' }, `The agent host is reachable, but your personal agent is not ready. ${STILL_TRIED}`, 'doubtful'],
    ['gateway unavailable', { ...READY, available: false, agent: 'unavailable', gateway: false }, `Your personal agent looks unavailable right now. ${STILL_TRIED}`, 'doubtful'],
    ['pending behind an unavailable gateway', { ...READY, available: false, agent: 'pending', gateway: false }, `Your personal agent looks unavailable right now. ${STILL_TRIED}`, 'doubtful'],
    ['available, readiness unknown', { mode: 'live', backend: 'agent', configured: true, available: true }, 'which is set up on the first question if it does not exist yet', 'agent'],
    ['unavailable, readiness unknown', { mode: 'live', backend: 'agent', configured: true, available: false }, `Your personal agent looks unavailable right now. ${STILL_TRIED}`, 'doubtful'],
  ];
  it.each(cases)('%s', async (_name, status, line, expected) => {
    expect(personalStatusLine(status)).toContain(line);
    const world = makeWorld();
    const fake = install(world);
    fake.current = status;
    const alex = await signIn(world.app);
    fake.listed.set(userIdOf(world, alex), [listed('example-org/one')]);
    const { body } = await alex.get('/agent');
    if (line) expect(body).toContain(line);
    else expect(body).toContain('assistants answer from records, not a model.');
    for (const [kind, sentences] of Object.entries(SENTENCES)) {
      for (const sentence of sentences) expect(body.includes(sentence), sentence).toBe(kind === expected);
    }
    expect(body.includes('<h2>What your agent can see</h2>')).toBe(expected !== 'records');
    // While the agent looks unavailable, nothing says for certain who will answer.
    if (expected === 'doubtful') expect(body).not.toMatch(/so questions are answered|come straight from|is sent to your agent/);
  });
});

function listed(repoFullName: string, latestRun: Partial<Run> | null = null, openFindings = 0, verificationRequired = 0): PersonalAgentProject {
  return { project: { id: 'prj_00000000eeee', repoFullName } as Project, latestRun: latestRun as Run | null, latestRunVerdicts: null, latestFinished: null, openFindings, verificationRequired };
}

describe('personal agent: the projects it can see', () => {
  it('lists each project with its latest run and open findings', async () => {
    const world = makeWorld();
    const fake = install(world);
    const alex = await signIn(world.app);
    fake.listed.set(userIdOf(world, alex), [listed('example-org/<b>one</b>', { id: RUN_ID, commitSha: C1, state: 'failed' }, 1, 2), listed('example-org/two', null, 0, 1)]);
    const { body } = await alex.get('/agent');
    expect(body).toContain('<a href="/projects/prj_00000000eeee">example-org/&lt;b&gt;one&lt;/b&gt;</a>');
    expect(body).toContain(`<a href="/runs/${RUN_ID}">${C1.slice(0, 7)}</a> <span class="badge badge--error">Incomplete</span>`);
    expect(body).toContain('1 open finding, 2 verification required');
    expect(body).toContain('no runs yet');
    expect(body).toContain('0 open findings (no finished review), 1 verification required');
  });

  it('points to the projects page when there are none', async () => {
    const world = makeWorld();
    install(world);
    const { body } = await (await signIn(world.app)).get('/agent');
    expect(body).toContain('You have no projects yet');
    expect(body).toContain('<a href="/projects">Add a repository on the projects page</a>');
  });
});

describe('navigation', () => {
  it('marks the current section on every page of a signed-in user, and is absent when signed out', async () => {
    const world = makeWorld();
    install(world);
    expect((await new Client(world.app).get('/')).body).not.toContain('<nav');
    expect((await new Client(world.app).get('/no-such-page')).body).not.toContain('<nav');

    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const runId = await startReview(alex, projectId, C1);
    await finishRun(world, alex, runId);
    const findingId = world.services.store.listFindings(userIdOf(world, alex), projectId)[0]!.id;
    const pages = ['/projects', `/projects/${projectId}`, `/runs/${runId}`, `/findings/${findingId}`, `/projects/${projectId}/compare?base=${runId}&head=${runId}`, `/projects/${projectId}/assistant`];
    for (const url of pages) {
      const res = await alex.get(url);
      expect(res.status, url).toBe(200);
      expect(currentLinks(res.body), url).toEqual(['/projects']);
      expect(res.body, url).toContain('<a class="site-nav__link" href="/agent">Personal agent</a>');
    }
    const agent = await alex.get('/agent');
    expect(currentLinks(agent.body)).toEqual(['/agent']);
    expect(agent.body).toContain('<a class="site-nav__link" href="/projects">Projects</a>');

    const missing = await alex.get('/no-such-page');
    expect(missing.body).toContain('<nav');
    expect(currentLinks(missing.body)).toEqual([]);
  });

  it('points from the projects page and the per-project assistant to the personal agent', async () => {
    const world = makeWorld();
    install(world);
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    expect((await alex.get('/projects')).body).toContain('href="/agent">Personal agent</a>');
    expect((await alex.get(`/projects/${projectId}/assistant`)).body).toContain('Ask about all projects in <a href="/agent">Personal agent</a>.');
  });
});
