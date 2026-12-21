import type { Clock } from '../core/clock.ts';
import { newId } from '../core/ids.ts';
import { InferenceUnavailableError, NotFoundError, ValidationError } from '../core/errors.ts';
import type { AgentDirectory, AssistantService, ModelChatResponse, ModelClient, ReviewService, Store } from '../core/ports.ts';
import type { AssistantMessage, Citation, Mode, Project, RunReport, User } from '../core/types.ts';
import { checkModelCitations, checkOutcomeClaims, markUnverified, withoutUnverifiedNote } from './citations.ts';
import { buildAssistantPrompt, DEFAULT_PROMPT_RUNS, MAX_HISTORY_PAIRS } from './prompt.ts';
import { buildChangeSummary, openFindingLine, runOutcomeLine } from './summary.ts';
import type { SummaryLine } from './summary.ts';
import { shortSha } from './wording.ts';

const MAX_TEXT = 2000;
const HISTORY_LIMIT = 100;
const HISTORY_SCAN = 50;

export const FIXTURE_PREFIX = 'Fixture mode has no model, so this answer comes straight from the records.';
export const OUTAGE_TEXT = "The local model is unavailable, so I can't answer in my own words right now. Reports and findings are unaffected.";
export const AGENT_OUTAGE_TEXT = "Your agent for this project is unavailable, so I can't answer in my own words right now. Reports and findings are unaffected.";
export const EMPTY_REPLY_TEXT = 'The local model returned an empty answer, so this answer comes straight from the records.';
export const AGENT_EMPTY_REPLY_TEXT = 'Your agent for this project returned an empty answer, so this answer comes straight from the records.';
export const CUT_OFF_TEXT = "The local model's answer was cut off by its output limit before it finished, so it is not shown. This answer comes straight from the records.";
export const AGENT_CUT_OFF_TEXT = "Your agent's answer was cut off before it finished, so it is not shown. This answer comes straight from the records.";
export const TOO_LARGE_TEXT = "The question and the records it needs are too large for the local model's context window, so the model was not asked. This answer comes straight from the records.";
export const AGENT_TOO_LARGE_TEXT = "The question and the records it needs are too large for your agent's context window, so it was not asked. This answer comes straight from the records.";
export const CONTRADICTED_TEXT = "The local model's answer stated a verdict or a resolution that the records it cited do not show, so it is not shown. This answer comes straight from the records.";
export const AGENT_CONTRADICTED_TEXT = "Your agent's answer stated a verdict or a resolution that the records it cited do not show, so it is not shown. This answer comes straight from the records.";
const NAMED_RUN = /(?<![A-Za-z0-9_])run_[0-9a-z]{8,40}(?![A-Za-z0-9_])/g;

const CHANGE_INTENT = /\b(chang\w*|since|differ\w*|compar\w*|fix\w*)\b/i;
const FINDING_INTENT = /\b(open\w*|findings?|bugs?|issues?|problems?)\b/i;

function requireText(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new ValidationError(`${what} must be text`);
  const text = value.trim();
  if (text.length < 1 || text.length > MAX_TEXT) throw new ValidationError(`${what} must be between 1 and ${MAX_TEXT} characters`);
  return text;
}

/**
 * Earlier conversation as complete exchanges only: a user question and the model or agent
 * answer to that same question. A question and its answers share a turn id, so questions
 * asked side by side (two tabs) are never paired with each other's answers. Messages stored
 * before turn ids existed have none; among those, a question immediately followed by an
 * answer still counts as an exchange. Questions that got only outage/records answers are left
 * out, so the chat strictly alternates user/assistant. Keeps the last MAX_HISTORY_PAIRS
 * exchanges, oldest first.
 */
export function completePairs(messages: AssistantMessage[]): AssistantMessage[] {
  const answered = (m: AssistantMessage) => m.role === 'assistant' && (m.source === 'model' || m.source === 'agent');
  const answers = new Map<string, AssistantMessage>();
  for (const m of messages) if (m.turnId && answered(m) && !answers.has(m.turnId)) answers.set(m.turnId, m);
  const out: AssistantMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const question = messages[i]!;
    if (question.role !== 'user') continue;
    if (question.turnId) {
      const answer = answers.get(question.turnId);
      if (answer) out.push(question, answer);
      continue;
    }
    const next = messages[i + 1];
    if (next && !next.turnId && answered(next)) {
      out.push(question, next);
      i += 1;
    }
  }
  return out.slice(-MAX_HISTORY_PAIRS * 2);
}

/**
 * The conversation as it is shown: each question followed by its own answers, whatever order
 * the answers were stored in. Messages without a turn id (stored before turns existed), and
 * answers whose question is not in the list, stay where they are.
 */
export function transcript(messages: AssistantMessage[]): AssistantMessage[] {
  const questions = new Set(messages.filter((m) => m.role === 'user' && m.turnId).map((m) => m.turnId as string));
  const answersOf = new Map<string, AssistantMessage[]>();
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.turnId || !questions.has(m.turnId)) continue;
    answersOf.set(m.turnId, [...(answersOf.get(m.turnId) ?? []), m]);
  }
  const out: AssistantMessage[] = [];
  for (const m of messages) {
    if (m.role === 'assistant' && m.turnId && questions.has(m.turnId)) continue;
    out.push(m);
    if (m.role === 'user' && m.turnId) out.push(...(answersOf.get(m.turnId) ?? []));
  }
  return out;
}

function mergeCitations(lines: SummaryLine[]): Citation[] {
  const seen = new Set<string>();
  const out: Citation[] = [];
  for (const line of lines) {
    for (const c of line.citations) {
      const key = `${c.type}:${c.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

export function createAssistantService(deps: {
  store: Store;
  model: ModelClient;
  /** When set, each user's own agent for the project answers instead of the bare model. */
  agents?: AgentDirectory | null;
  reviews: Pick<ReviewService, 'compareRuns'>;
  mode: Mode;
  clock?: Clock;
}): AssistantService {
  const { store, model, reviews, mode } = deps;
  const agents = deps.agents ?? null;

  function ownedProject(userId: string, projectId: string): Project {
    const project = store.getProject(userId, projectId);
    if (!project) throw new NotFoundError('Project not found');
    return project;
  }

  function whatChanged(userId: string, projectId: string) {
    ownedProject(userId, projectId);
    return buildChangeSummary(store, reviews, userId, projectId);
  }

  function findingsLines(userId: string, projectId: string): SummaryLine[] {
    const open = store.listFindings(userId, projectId, { status: 'open' });
    if (open.length === 0) return [{ text: 'There are no open findings for this project.', citations: [] }];
    return [{ text: `There ${open.length === 1 ? 'is 1 open finding' : `are ${open.length} open findings`}:`, citations: [] }, ...open.map(openFindingLine)];
  }

  function overviewLines(userId: string, projectId: string, changes: SummaryLine[]): SummaryLine[] {
    const latest = store.listRuns(userId, projectId, { limit: 1 })[0];
    const lines: SummaryLine[] = [];
    if (latest) {
      lines.push(
        latest.state === 'complete'
          ? runOutcomeLine(store, userId, latest, 'The latest review is')
          : {
              text: `The latest review is run [${latest.id}] on commit ${shortSha(latest.commitSha)}, which is ${latest.state}${latest.failure ? ` (${latest.failure.code}: ${latest.failure.message})` : ''}.`,
              citations: [{ type: 'run', id: latest.id }],
            },
      );
    }
    const findings = store.listFindings(userId, projectId);
    const open = findings.filter((f) => f.status === 'open').length;
    lines.push({ text: `Findings: ${open} open, ${findings.length - open} resolved.`, citations: [] });
    return [...lines, ...changes];
  }

  function recordsAnswer(userId: string, projectId: string, question: string): { text: string; citations: Citation[] } {
    const changes = buildChangeSummary(store, reviews, userId, projectId).lines;
    let lines: SummaryLine[];
    if (CHANGE_INTENT.test(question)) lines = changes;
    else if (FINDING_INTENT.test(question)) lines = findingsLines(userId, projectId);
    else lines = overviewLines(userId, projectId, changes);
    return { text: lines.map((l) => l.text).join('\n'), citations: mergeCitations(lines) };
  }

  function addAssistant(user: User, projectId: string, turnId: string, content: string, citations: Citation[], source: AssistantMessage['source']) {
    return store.addAssistantMessage({ userId: user.id, projectId, role: 'assistant', content, citations, source, turnId });
  }

  async function ask(user: User, projectId: string, question: unknown): Promise<AssistantMessage[]> {
    const project = ownedProject(user.id, projectId);
    const text = requireText(question, 'The question');
    const turnId = newId('msg');
    const asked = store.addAssistantMessage({ userId: user.id, projectId, role: 'user', content: text, citations: [], source: 'user', turnId });

    if (mode === 'fixture') {
      const answer = recordsAnswer(user.id, projectId, text);
      return [addAssistant(user, projectId, turnId, `${FIXTURE_PREFIX}\n\n${answer.text}`, answer.citations, 'records')];
    }

    const outageAnswer = () => {
      const outage = addAssistant(user, projectId, turnId, agents ? AGENT_OUTAGE_TEXT : OUTAGE_TEXT, [], 'outage');
      const answer = recordsAnswer(user.id, projectId, text);
      return [outage, addAssistant(user, projectId, turnId, answer.text, answer.citations, 'records')];
    };

    const recordsInstead = (why: string) => {
      const answer = recordsAnswer(user.id, projectId, text);
      return addAssistant(user, projectId, turnId, `${why}\n\n${answer.text}`, answer.citations, 'records');
    };

    // With an agent host, the answer comes from this user's own agent for this project. Its
    // name is derived here from the ids just authorized above, never from anything the user sent.
    let chatModel = model;
    if (agents) {
      try {
        chatModel = await agents.clientFor(user.id, projectId);
      } catch (error) {
        if (!(error instanceof InferenceUnavailableError)) throw error;
        return outageAnswer();
      }
    }

    const changes = buildChangeSummary(store, reviews, user.id, projectId).lines;
    // The newest runs, plus any older run of this project that the question names.
    const runIds = store.listRuns(user.id, projectId, { limit: DEFAULT_PROMPT_RUNS }).map((r) => r.id);
    for (const id of new Set(text.match(NAMED_RUN) ?? [])) if (!runIds.includes(id)) runIds.push(id);
    const reports = runIds.map((id) => store.getRunReport(user.id, id)).filter((r): r is RunReport => r !== null && r.run.projectId === projectId);
    // The "not checked" note is for the reader; the model sees its earlier answers as written.
    const history = completePairs(store.listAssistantMessages(user.id, projectId, { limit: HISTORY_SCAN }).filter((m) => m.id !== asked.id)).map((m) =>
      m.role === 'assistant' ? { ...m, content: withoutUnverifiedNote(m.content) } : m,
    );
    const prompt = buildAssistantPrompt(
      {
        project,
        reports,
        store,
        userId: user.id,
        changes,
        notes: store.listProjectNotes(user.id, projectId),
        history,
        question: text,
        agentMemory: agents !== null,
      },
      chatModel,
    );

    // Not even the question and the records it names fit the model's context window: asking
    // would only be refused, so the model is not asked.
    if (!prompt.fits) return [recordsInstead(agents ? AGENT_TOO_LARGE_TEXT : TOO_LARGE_TEXT)];

    let response: ModelChatResponse;
    try {
      response = await chatModel.chat({ system: prompt.system, messages: prompt.messages });
    } catch (error) {
      if (!(error instanceof InferenceUnavailableError)) throw error;
      return outageAnswer();
    }
    // A copy of the "not checked" note in the reply itself is the model's, not the checker's:
    // it is taken off, so the stored reply carries the note only when the checker adds it.
    let reply = response.content.trim();
    for (let before = ''; before !== reply; ) {
      before = reply;
      reply = withoutUnverifiedNote(reply).trimEnd();
    }

    // A blank reply, or one the server says stopped at its output limit, is not an answer: a
    // cut-off one can stop before its qualifications. It is not stored as the model's words
    // (so it is never shown as such, nor sent back as earlier conversation): the records answer.
    if (!reply.trim()) return [recordsInstead(agents ? AGENT_EMPTY_REPLY_TEXT : EMPTY_REPLY_TEXT)];
    if (response.truncated) return [recordsInstead(agents ? AGENT_CUT_OFF_TEXT : CUT_OFF_TEXT)];

    // A statement about a verdict or a resolution must agree with the records it cites, among
    // those sent with this question. One that the cited records contradict means the answer
    // cannot be shown as resting on them: the records answer is given instead. One that cites
    // no such record is kept, with a plain line saying it was not checked.
    const checked = checkModelCitations(store, user.id, projectId, reply);
    const claims = checkOutcomeClaims(checked.content, prompt.supplied);
    if (claims.contradicted > 0) return [recordsInstead(agents ? AGENT_CONTRADICTED_TEXT : CONTRADICTED_TEXT)];
    const marked = markUnverified(checked, claims.unverified);
    return [addAssistant(user, projectId, turnId, marked.content, marked.citations, agents ? 'agent' : 'model')];
  }

  return {
    async status(userId, projectId) {
      if (mode === 'fixture') return { available: false, configured: false, model: null, mode, backend: 'none' as const };
      if (agents) {
        const configured = agents.describe().configured;
        const backend = configured ? ('agent' as const) : ('none' as const);
        // For one project, say whether that project's own agent can answer, not only whether
        // the agent host's gateway is reachable.
        if (userId !== undefined && projectId !== undefined && configured && agents.readiness) {
          ownedProject(userId, projectId);
          const ready = await agents.readiness(userId, projectId);
          return { available: ready.gateway && ready.agent !== 'unavailable', configured, model: null, mode, backend, agent: ready.agent, gateway: ready.gateway };
        }
        return { available: await agents.available(), configured, model: null, mode, backend };
      }
      const description = model.describe();
      return { available: await model.available(), configured: description.configured, model: description.model, mode, backend: description.configured ? ('model' as const) : ('none' as const) };
    },
    ask,
    history(userId, projectId) {
      return transcript(store.listAssistantMessages(userId, projectId, { limit: HISTORY_LIMIT }));
    },
    whatChanged,
    addNote(user, projectId, body) {
      ownedProject(user.id, projectId);
      const text = requireText(body, 'The note');
      return store.addProjectNote({ userId: user.id, projectId, body: text, author: 'user' });
    },
    listNotes(userId, projectId) {
      return store.listProjectNotes(userId, projectId);
    },
    deleteNote(userId, noteId) {
      return store.deleteProjectNote(userId, noteId);
    },
  };
}
