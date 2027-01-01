import type { AgentReadiness, ChangeSummary } from '../../core/ports.ts';
import type { AssistantMessage, Citation, Project, ProjectNote } from '../../core/types.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { formatTime } from '../labels.ts';
import { csrfField, layout, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';
import { NEWEST_MESSAGE_ID, NO_QUESTION_TEXT, askAction, chatHead, chatHref, chatLayout, lacksQuestion, newChatIntro, whichChatForm, withMoreMessages } from './chats.ts';
import type { ChatChoiceView, ChatListView, ShownPart } from './chats.ts';

export interface AssistantView {
  project: Project;
  status: {
    available: boolean;
    configured: boolean;
    model: string | null;
    mode: 'fixture' | 'live';
    backend?: 'agent' | 'model' | 'none';
    /** For the agent backend: whether this project's own agent can answer (see AgentDirectory.readiness). */
    agent?: AgentReadiness['agent'];
    /** For the agent backend: whether the agent host's gateway is reachable and keeps agents apart. */
    gateway?: boolean;
  };
  changes: ChangeSummary;
  /** The user's chats with this project's assistant, and the one that is open (none: a new chat). */
  chats: ChatListView;
  /** The open chat's messages, or the part of them that `part` names, oldest first. */
  messages: AssistantMessage[];
  part?: ShownPart | undefined;
  notes: ProjectNote[];
  /** A question that was not accepted, with the reason. */
  refused?: { reason: string; question: string } | null;
  /** Set when it was refused for not saying which chat it is for: the chats to choose from, in place of a chat. */
  whichChat?: ChatChoiceView | null;
  /** Something else that was asked of a chat and not done (a title, a delete), as a sentence. */
  problem?: string | null;
}

/** What a new chat offers to ask at a tap. */
export const ASSISTANT_STARTERS = ['What changed since my last run?', 'Which findings are still open?', 'What was fixed?'];
const ASKING = 'Waiting for the answer… this can take a minute';

export const SOURCE_LABELS: Record<AssistantMessage['source'], string> = {
  records: 'From the records',
  model: 'Local model',
  agent: 'Your agent',
  outage: 'Outage notice',
  user: 'You',
};

const CITED_ID = /\[((?:run|fnd)_[0-9a-z]{8,40})\]/g;

/** The repository a cited record belongs to, or null when that is not known. */
export type CitationProject = (citation: Citation) => string | null;

/**
 * Escapes the text and turns `[run_…]` / `[fnd_…]` into links, but only for ids among the citations.
 * With `projectOf`, a link also names its record's project. The name is inside the link, where
 * the message's own words can never be, so a message cannot imitate it.
 */
export function linkCitations(text: string, citations: Citation[], projectOf?: CitationProject): SafeHtml {
  const allowed = new Map(citations.map((c) => [c.id, c.type]));
  const parts: SafeHtml[] = [];
  let last = 0;
  for (const match of text.matchAll(CITED_ID)) {
    const id = match[1] as string;
    const type = allowed.get(id);
    if (!type) continue;
    const start = match.index ?? 0;
    parts.push(html`${text.slice(last, start)}`);
    const project = projectOf?.({ type, id });
    const label = project ? html` <span class="citation__project">· ${project}</span>` : '';
    parts.push(html`[<a href="/${type === 'run' ? 'runs' : 'findings'}/${id}">${id}${label}</a>]`);
    last = start + match[0].length;
  }
  parts.push(html`${text.slice(last)}`);
  return html`${parts}`;
}

function statusLine(view: AssistantView): string {
  if (view.status.mode === 'fixture') return '';
  if (view.status.backend === 'agent') {
    if (view.status.agent === 'pending' && view.status.gateway) {
      return "Your own agent for this project will be set up when you ask your first question. It keeps its memory for this project only, and it answers from this project's records.";
    }
    if (view.status.agent === 'unchecked' && view.status.gateway) {
      return "Your questions go to your own agent for this project. Whether it can answer is checked when you ask; if it cannot, the records answer. It keeps its memory for this project only, and it answers from this project's records.";
    }
    if (view.status.agent === 'unavailable' && view.status.gateway) {
      return 'The agent host is reachable, but your agent for this project is not ready, so questions are answered from the records. Reports are unaffected.';
    }
    return view.status.available && view.status.agent !== 'unavailable'
      ? 'Your own agent for this project is available. It keeps its memory for this project only, and it answers from this project\'s records.'
      : 'Your agent for this project is unavailable. Reports are unaffected.';
  }
  if (!view.status.available) return 'The local model is unavailable. Reports are unaffected.';
  return `The local model${view.status.model ? ` (${view.status.model})` : ''} is available. It answers from this project's records only.`;
}

export function renderAssistant(ctx: PageContext, view: AssistantView): string {
  const { project, messages } = view;
  const { base, current: chat } = view.chats;
  const refused = view.refused ?? null;
  const noQuestion = lacksQuestion(messages);
  // Pages contain whole modern turns, including late replies. Legacy messages have no reliable
  // turn identity, and an outage notice alone is not the records answer that normally follows it.
  const answered = new Set(messages.filter((m) => m.role === 'assistant' && m.source !== 'outage' && m.turnId).map((m) => m.turnId));
  const conversation =
    messages.length === 0
      ? html`<p class="muted">No questions yet.</p>`
      : html`<ol class="conversation">${withMoreMessages(
          chat ? chatHref(base, chat.id) : base,
          view.part,
          messages.map(
            (m, i) => html`<li class="conversation__message conversation__message--${m.source}"${i === messages.length - 1 && !view.part?.later ? html` id="${NEWEST_MESSAGE_ID}"` : ''}>
            <p class="conversation__meta"><strong>${SOURCE_LABELS[m.source]}</strong> <span class="muted">${formatTime(m.createdAt)}</span></p>${noQuestion(m) ? html`<p class="muted">${NO_QUESTION_TEXT}</p>` : ''}
            <div class="prewrap" id="${m.id}">${linkCitations(m.content, m.citations)}</div>${m.role === 'user' && m.turnId && !answered.has(m.turnId) ? html`<p class="muted">No answer is recorded for this question on this page. It may still be processing.</p>` : ''}
          </li>`,
          ),
        )}</ol>`;
  const choice = view.whichChat ? whichChatForm(ctx, base, view.whichChat, { label: 'Question', question: refused?.question ?? '', waiting: ASKING }) : null;
  return layout(ctx, {
    section: 'projects',
    title: chat ? `${chat.title} - Assistant: ${project.repoFullName}` : `Assistant: ${project.repoFullName}`,
    // The newline after <textarea> is dropped by the browser, so one the person typed first is kept.
    body: html`<h1>Assistant for ${project.repoFullName}</h1>
      ${refused ? notice('error', `Your question was not sent. ${refused.reason}${refused.reason.endsWith('.') ? '' : '.'}`) : ''}
      ${view.problem ? notice('error', view.problem) : ''}
      ${view.status.mode !== 'fixture' ? notice('info', statusLine(view)) : ''}
      <p class="muted">Ask about all projects in <a href="/agent">Personal agent</a>.</p>
      ${choice ?? chatLayout(
        view.chats,
        html`${chat ? html`${chatHead(ctx, base, chat, view.part?.stored ?? messages.length)}${conversation}` : newChatIntro(ctx, base, { heading: 'New chat about this project', starters: ASSISTANT_STARTERS, waiting: ASKING })}
          <form method="post" action="${askAction(base, chat)}" class="stack-form" data-waiting="${ASKING}">
            ${csrfField(ctx)}
            <label class="field">Question <textarea name="question" rows="3" maxlength="2000" required>
${refused?.question ?? ''}</textarea></label>
            <button type="submit" class="button button--primary">Ask</button>
          </form>`,
      )}
      <section class="card">
        <h2>What changed since the last run</h2>
        ${view.changes.lines.length
          ? html`<ul class="plain-list">${view.changes.lines.map((l) => html`<li class="prewrap">${linkCitations(l.text, l.citations)}</li>`)}</ul>`
          : html`<p class="muted">Nothing to compare yet.</p>`}
      </section>
      <section class="card">
        <h2>Notes</h2>
        ${view.notes.length === 0 ? html`<p class="muted">No notes yet.</p>` : ''}
        <ul class="plain-list">
          ${view.notes.map(
            (n) => html`<li class="note"><span class="prewrap">${n.body}</span> <span class="muted">${formatTime(n.createdAt)}</span>
              <form method="post" action="/projects/${project.id}/notes/${n.id}/delete" class="inline-form">${csrfField(ctx)}<input type="hidden" name="chatId" value="${chat?.id ?? 'new'}"><button type="submit" class="button button--link" aria-label="Delete note: ${Array.from(n.body).slice(0, 80).join('')} (${n.id})">Delete</button></form></li>`,
          )}
        </ul>
        <form method="post" action="/projects/${project.id}/notes" class="stack-form">
          ${csrfField(ctx)}<input type="hidden" name="chatId" value="${chat?.id ?? 'new'}">
          <label class="field">New note <textarea name="body" rows="2" maxlength="2000" required></textarea></label>
          <button type="submit" class="button">Add note</button>
        </form>
      </section>
      <p class="links"><a href="/projects/${project.id}">Back to the project</a></p>`,
  });
}
