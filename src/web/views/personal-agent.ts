import type { PersonalAgentProject, PersonalAgentStatus } from '../../core/ports.ts';
import type { PersonalAgentMessage } from '../../core/types.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { formatTime, runStateBadge, shortSha } from '../labels.ts';
import { csrfField, layout, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';
import { SOURCE_LABELS, linkCitations } from './assistant.ts';

export interface PersonalAgentView {
  status: PersonalAgentStatus;
  projects: PersonalAgentProject[];
  /** Oldest first, each question followed by its own answers. */
  messages: PersonalAgentMessage[];
  /** A question that was not accepted, with the reason. */
  refused: { reason: string; question: string } | null;
}

/** The page fragment of the last message, where the page opens after a question. */
export const NEWEST_MESSAGE_ID = 'newest';

const SCOPE = 'It covers all of your projects and keeps its memory for you alone.';

export function personalStatusLine(status: PersonalAgentStatus): string {
  if (status.mode === 'fixture') return 'Fixture mode has no personal agent: answers come straight from the records of all of your projects.';
  if (status.backend === 'none') return 'Personal agents are not set up on this site: answers come straight from the records of all of your projects.';
  if (status.agent === 'unavailable' && status.gateway) {
    return 'The agent host is reachable, but your personal agent is not ready, so questions are answered from the records. Reports are unaffected.';
  }
  if (!status.available || status.agent === 'unavailable' || status.gateway === false) {
    return 'Your personal agent is unavailable, so questions are answered from the records. Reports are unaffected.';
  }
  if (status.agent === 'pending') return `Your own personal agent will be set up when you ask your first question. ${SCOPE}`;
  if (status.agent === 'ready') return `Your own personal agent is available. ${SCOPE}`;
  // The agent host could not say whether the agent exists yet, so neither does the page.
  return `Your questions go to your own personal agent, which is set up on the first question if it does not exist yet. ${SCOPE}`;
}

function projectList(view: PersonalAgentView): SafeHtml {
  if (view.projects.length === 0) return html`<p>You have no projects yet, so there are no records to ask about. <a href="/projects">Add a repository on the projects page</a>.</p>`;
  return html`<p class="muted">${
    view.status.backend === 'agent'
      ? 'Each question is sent to your agent with the records of these projects, as far as they fit.'
      : 'Answers come from the records of these projects.'
  }</p>
    <ul class="plain-list agent-projects">
      ${view.projects.map(
        ({ project, latestRun, openFindings }) => html`<li class="agent-projects__item"><a href="/projects/${project.id}">${project.repoFullName}</a>:
          ${latestRun ? html`latest run <a href="/runs/${latestRun.id}">${shortSha(latestRun.commitSha)}</a> ${runStateBadge(latestRun.state)}` : html`<span class="muted">no runs yet</span>`},
          ${openFindings === 1 ? '1 open finding' : `${openFindings} open findings`}</li>`,
      )}
    </ul>`;
}

function messageItem(message: PersonalAgentMessage, newest: boolean): SafeHtml {
  return html`<li class="conversation__message conversation__message--${message.source}"${newest ? html` id="${NEWEST_MESSAGE_ID}"` : ''}>
    <p class="conversation__meta"><strong>${SOURCE_LABELS[message.source]}</strong> <span class="muted">${formatTime(message.createdAt)}</span></p>
    <div class="prewrap">${linkCitations(message.content, message.citations)}</div>
  </li>`;
}

export function renderPersonalAgent(ctx: PageContext, view: PersonalAgentView): string {
  const { messages, refused } = view;
  return layout(ctx, {
    section: 'agent',
    title: 'Personal agent',
    // The newline after <textarea> is dropped by the browser, so one the person typed first is kept.
    body: html`<h1>Personal agent</h1>
      ${refused ? notice('error', `Your question was not sent. ${refused.reason}${refused.reason.endsWith('.') ? '' : '.'}`) : ''}
      ${notice('info', personalStatusLine(view.status))}
      <section class="card">
        <h2>What your agent can see</h2>
        ${projectList(view)}
      </section>
      <section class="card">
        <h2>Conversation</h2>
        ${messages.length === 0
          ? html`<p class="muted">No questions yet.</p>`
          : html`<ol class="conversation">${messages.map((m, i) => messageItem(m, i === messages.length - 1))}</ol>`}
        <form method="post" action="/agent/ask" class="stack-form">
          ${csrfField(ctx)}
          <label class="field">Question about any of your projects <textarea name="question" rows="3" maxlength="2000" required>
${refused?.question ?? ''}</textarea></label>
          ${view.status.backend === 'agent' ? html`<p class="muted">Your agent may take a while to answer. This page stays as it is until the answer is ready.</p>` : ''}
          <button type="submit" class="button button--primary">Ask</button>
        </form>
      </section>`,
  });
}
