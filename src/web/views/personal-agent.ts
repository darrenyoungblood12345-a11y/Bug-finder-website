import type { PersonalAgentProject, PersonalAgentStatus, PersonalAgentWaiting } from '../../core/ports.ts';
import type { PersonalAgentMessage } from '../../core/types.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { zeroFindingsNote } from '../../reviews/verdicts.ts';
import { formatTime, runResultBadge, shortSha } from '../labels.ts';
import { csrfField, layout, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';
import { SOURCE_LABELS, linkCitations } from './assistant.ts';
import type { CitationProject } from './assistant.ts';
import { NEWEST_MESSAGE_ID, NO_QUESTION_TEXT, askAction, chatHead, chatHref, chatRail, lacksQuestion, whichChatForm, withMoreMessages } from './chats.ts';
import type { ChatChoiceView, ChatListView, ShownPart } from './chats.ts';

export { NEWEST_MESSAGE_ID };

export interface PersonalAgentView {
  status: PersonalAgentStatus;
  projects: PersonalAgentProject[];
  /** The user's chats with their agent, and the one that is open (none: a new chat). */
  chats: ChatListView;
  /** The open chat's messages, or the part of them that `part` names, oldest first, each question followed by its own answers. */
  messages: PersonalAgentMessage[];
  part?: ShownPart | undefined;
  /** The user's questions that are being answered or waiting in line (see PersonalAgentService.waiting). */
  waiting: PersonalAgentWaiting[];
  /** Looked up in the user's own records, never taken from a message. */
  projectOf: CitationProject;
  /** A question that was not accepted, with the reason. */
  refused: { reason: string; question: string } | null;
  /** Set when it was refused for not saying which chat it is for: the chats to choose from, in place of a chat. */
  whichChat?: ChatChoiceView | null;
  /** Something else that was asked of a chat and not done (a title, a delete), as a sentence. */
  problem?: string | null;
}

/** What a new chat offers to ask at a tap. */
export const PERSONAL_STARTERS = ['What changed since my last runs?', 'Which findings are still open?', 'Which project needs attention first?'];

const QUESTION_LABEL = 'Question about any of your projects';
const SCOPE = 'It covers all of your projects and keeps its memory for you alone.';

/**
 * Who can be expected to answer, decided once so that every sentence on the page agrees.
 * "records": there is no agent to ask. "doubtful": the agent looks unavailable, but the service
 * still tries it with each question, so the page promises neither outcome. "agent": the
 * question goes to the agent.
 */
export function expectedAnswer(status: PersonalAgentStatus): 'records' | 'doubtful' | 'agent' {
  if (status.mode === 'fixture' || status.backend === 'none') return 'records';
  return !status.available || status.agent === 'unavailable' || status.gateway === false ? 'doubtful' : 'agent';
}

const STILL_TRIED = 'Each question is still tried with your agent first, and is answered from the records if your agent cannot answer it. Reports are unaffected.';

export function personalStatusLine(status: PersonalAgentStatus): string {
  if (status.mode === 'fixture') return '';
  const expected = expectedAnswer(status);
  if (expected === 'records') return 'No personal agent is configured. Answers use project records.';
  if (expected === 'doubtful') {
    const state = status.agent === 'unavailable' && status.gateway ? 'The agent host is reachable, but your personal agent is not ready.' : 'Your personal agent looks unavailable right now.';
    return `${state} ${STILL_TRIED}`;
  }
  if (status.agent === 'pending') return `Your own personal agent will be set up when you ask your first question. ${SCOPE}`;
  if (status.agent === 'ready') return `Your own personal agent is available. ${SCOPE}`;
  if (status.agent === 'unchecked') return `Your questions go to your own personal agent. Whether it can answer is checked when you ask; if it cannot, the records answer. ${SCOPE}`;
  // The agent host could not say whether the agent exists yet, so neither does the page.
  return `Your questions go to your own personal agent, which is set up on the first question if it does not exist yet. ${SCOPE}`;
}

const PROJECTS_HEADING = {
  records: 'What the answers cover',
  doubtful: 'What your agent can see',
  agent: 'What your agent can see',
};

const PROJECTS_NOTE = {
  records: null,
  doubtful: 'Whether your agent or the records answer, the answer is about these projects. If your agent answers, it was given their records as far as they fit.',
  agent: 'Each question is sent to your agent with the records of these projects, as far as they fit.',
};

const WAIT_NOTE = {
  records: null,
  doubtful: 'An answer may take a while, because your agent is tried first. Your question shows here at once, and you can ask another meanwhile: questions are answered one at a time, in order.',
  agent: 'Your agent may take a while to answer. Your question shows here at once, and you can ask another meanwhile: questions are answered one at a time, in order.',
};

/** The list of messages: public/waiting.js replaces it with a fresh copy while a question waits. */
export const CONVERSATION_ID = 'conversation';

export const NOT_ANSWERED_TEXT = 'This question was not answered: the site was restarted, or something failed, while it waited. Ask it again.';

function waitingText(ahead: number): string {
  if (ahead === 0) return 'Being answered now.';
  return `Waiting in line: ${ahead === 1 ? '1 question is' : `${ahead} questions are`} ahead of this one.`;
}

/** What stands in the place of the answer to a question that has none yet. */
function unansweredItem(waiting: PersonalAgentWaiting | undefined, chatAddress: string): SafeHtml {
  if (!waiting) return html`<li class="conversation__message conversation__message--outage"><p class="muted">${NOT_ANSWERED_TEXT}</p></li>`;
  return html`<li class="conversation__message conversation__message--waiting">
    <p class="muted">${waitingText(waiting.ahead)} The answer shows here when it is ready. <a href="${chatAddress}#${NEWEST_MESSAGE_ID}">Check now</a></p>
  </li>`;
}

/** What the label on a link is for: the site cannot tell which project a sentence is about. */
export const CITATION_NOTE =
  'Links to runs and findings show the project each belongs to: compare it with the project the sentence names. The site checks that cited records are yours and checks stated results against them, but not which project a sentence is about.';

function projectList(view: PersonalAgentView): SafeHtml {
  if (view.projects.length === 0) return html`<p>You have no projects yet, so there are no records to ask about. <a href="/projects">Add a repository on the projects page</a>.</p>`;
  const note = PROJECTS_NOTE[expectedAnswer(view.status)];
  return html`${note ? html`<p class="muted">${note}</p>` : ''}
    <ul class="plain-list agent-projects">
      ${view.projects.map(
        ({ project, latestRun, latestRunVerdicts, latestFinished, openFindings, verificationRequired }) => html`<li class="agent-projects__item"><a href="/projects/${project.id}">${project.repoFullName}</a>:
          ${latestRun ? html`latest run <a href="/runs/${latestRun.id}">${shortSha(latestRun.commitSha)}</a> ${runResultBadge(latestRun, latestRunVerdicts)}` : html`<span class="muted">no runs yet</span>`},
          ${openFindings === 1 ? '1 open finding' : `${openFindings} open findings`}${openFindings === 0 && zeroFindingsNote(latestFinished) ? ` (${zeroFindingsNote(latestFinished)})` : ''}, ${verificationRequired} verification required</li>`,
      )}
    </ul>`;
}

function messageItem(message: PersonalAgentMessage, newest: boolean, noQuestion: boolean, projectOf: CitationProject): SafeHtml {
  return html`<li class="conversation__message conversation__message--${message.source}"${newest ? html` id="${NEWEST_MESSAGE_ID}"` : ''}>
    <p class="conversation__meta"><strong>${SOURCE_LABELS[message.source]}</strong> <span class="muted">${formatTime(message.createdAt)}</span></p>${noQuestion ? html`<p class="muted">${NO_QUESTION_TEXT}</p>` : ''}
    <div class="prewrap" id="${message.id}">${linkCitations(message.content, message.citations, projectOf)}</div>
  </li>`;
}

export function renderPersonalAgent(ctx: PageContext, view: PersonalAgentView): string {
  const { messages, refused } = view;
  const { base, current: chat } = view.chats;
  const answered = new Set(messages.filter((m) => m.role === 'assistant').map((m) => m.turnId));
  const waitingOf = new Map(view.waiting.map((w) => [w.turnId, w]));
  const stillWaiting = messages.some((m) => m.role === 'user' && m.turnId !== null && !answered.has(m.turnId) && waitingOf.has(m.turnId));
  const expected = expectedAnswer(view.status);
  const waitNote = WAIT_NOTE[expected];
  // Answers from the records need no such care; an agent's earlier answers do, even once it is gone.
  const agentSpeaks = expected !== 'records' || messages.some((m) => m.source === 'agent');
  const chatAddress = chat ? chatHref(base, chat.id) : base;
  const noQuestion = lacksQuestion(messages);
  const conversation =
    messages.length === 0
      ? html`<p class="muted">No questions yet.</p>`
      : html`<ol class="conversation" id="${CONVERSATION_ID}" data-source="${chatAddress}"${stillWaiting ? html` data-pending="true"` : ''}>${withMoreMessages(
          chatAddress,
          view.part,
          messages.flatMap((m, i) => [
            messageItem(m, i === messages.length - 1 && !view.part?.later, noQuestion(m), view.projectOf),
            ...(m.role === 'user' && m.turnId !== null && !answered.has(m.turnId) ? [unansweredItem(waitingOf.get(m.turnId), chatAddress)] : []),
          ]),
        )}</ol>`;
  const choice = view.whichChat ? whichChatForm(ctx, base, view.whichChat, { label: QUESTION_LABEL, question: refused?.question ?? '', waiting: 'Sending…' }) : null;
  const noHistory = view.chats.chats.length === 0 && view.chats.search === '' && !view.chats.more && !view.chats.all;
  const composer = html`<form method="post" action="${askAction(base, chat)}" class="stack-form" data-waiting="Sending…">
    ${csrfField(ctx)}
    <label class="field">${QUESTION_LABEL} <textarea name="question" rows="3" maxlength="2000" required>
${refused?.question ?? ''}</textarea></label>
    <button type="submit" class="button button--primary">Ask</button>
  </form>`;
  const starters = html`<div class="chat__starters personal-agent__starters">
    ${PERSONAL_STARTERS.map((question) => html`<form method="post" action="${askAction(base, null)}" class="inline-form" data-waiting="Sending…">
      ${csrfField(ctx)}<input type="hidden" name="question" value="${question}"><button type="submit" class="button">${question}</button>
    </form>`)}
  </div>`;
  return layout(ctx, {
    section: 'agent',
    title: chat ? `${chat.title} - Personal agent` : 'Personal agent',
    // The newline after <textarea> is dropped by the browser, so one the person typed first is kept.
    body: html`<div class="personal-agent personal-agent--${chat ? 'active' : 'new'}${noHistory ? ' personal-agent--no-history' : ''}"><h1>Personal agent</h1>
      ${refused ? notice('error', `Your question was not sent. ${refused.reason}${refused.reason.endsWith('.') ? '' : '.'}`) : ''}
      ${view.problem ? notice('error', view.problem) : ''}
      ${view.status.mode !== 'fixture' ? notice('info', personalStatusLine(view.status)) : ''}
      ${choice ?? html`<div class="chat personal-agent__workspace">
          ${chatRail(view.chats)}
          <section class="card chat__main personal-agent__main">
            ${chat
              ? html`${chatHead(ctx, base, chat, view.part?.stored ?? messages.length)}${conversation}<div class="personal-agent__composer">${composer}</div>`
              : html`<div class="chat__empty"><div class="personal-agent__greeting"><h2>What would you like to know?</h2><p>Ask about your projects and their review records.</p><div class="personal-agent__composer">${composer}</div>${starters}</div></div>`}
            ${waitNote ? html`<p class="muted personal-agent__note">${waitNote}</p>` : ''}
            ${agentSpeaks ? html`<p class="muted personal-agent__note">${CITATION_NOTE}</p>` : ''}
          </section>
      </div>`}
      <section class="card personal-agent__scope">
        <h2>${PROJECTS_HEADING[expected]}</h2>
        ${projectList(view)}
      </section></div>`,
  });
}
