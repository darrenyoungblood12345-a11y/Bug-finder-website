import { CHAT_BUSY_TEXT, chatForQuestion, createAskingCount, latestChat, ownedChat, requireTitle } from '../chats/index.ts';
import type { ChatChoice } from '../chats/index.ts';
import type { ChatPage, TurnMessage } from '../chats/exchanges.ts';
import { EMPTY_PAGE, first, readChat } from '../chats/reader.ts';
import type { ChatReader } from '../chats/reader.ts';
import type { Clock } from '../core/clock.ts';
import { newId } from '../core/ids.ts';
import { AgentBusyError, InferenceUnavailableError, NotFoundError, ValidationError } from '../core/errors.ts';
import type { AgentDirectory, AssistantService, MessageOutline, ModelChatResponse, ModelClient, ReviewService, Store } from '../core/ports.ts';
import type { AssistantMessage, Chat, Citation, Mode, Project, RunReport, User } from '../core/types.ts';
import { wasCancelled } from '../reviews/cancelled.ts';
import { noFindingsCaveat, reviewStanding } from '../reviews/verdicts.ts';
import { recordTokenUse, recordUnansweredUse } from '../stats/record.ts';
import { checkModelCitations, checkOutcomeClaims, markLegacyInputLimitations, markUnverified, withoutCopiedNotes, withoutUnverifiedNote } from './citations.ts';
import { buildAssistantPrompt, DEFAULT_PROMPT_RUNS, MAX_HISTORY_PAIRS } from './prompt.ts';
import { buildChangeSummary, openFindingLine, runOutcomeLine, setAsideLine } from './summary.ts';
import { setAside } from '../reviews/dismissal.ts';
import type { SummaryLine } from './summary.ts';
import { shortSha } from './wording.ts';

const MAX_TEXT = 2000;

export const FIXTURE_PREFIX = 'Fixture mode has no model, so this answer comes straight from the records.';
export const OUTAGE_TEXT = "The local model is unavailable, so I can't answer in my own words right now. Reports and findings are unaffected.";
/** Not an outage: questions wait in line for the agent, and this one found the line full or waited too long in it. */
export const AGENT_BUSY_TEXT = 'Your agent for this project was not asked this question, because too many earlier questions are waiting or they are taking too long. Ask again in a while. This answer comes straight from the records.';
export const AGENT_OUTAGE_TEXT = "Your agent for this project is unavailable, so I can't answer in my own words right now. Reports and findings are unaffected.";
export const EMPTY_REPLY_TEXT = 'The local model returned an empty answer, so this answer comes straight from the records.';
export const AGENT_EMPTY_REPLY_TEXT = 'Your agent for this project returned an empty answer, so this answer comes straight from the records.';
export const CUT_OFF_TEXT = "The local model's answer was cut off by its output limit before it finished, so it is not shown. This answer comes straight from the records.";
export const AGENT_CUT_OFF_TEXT = "Your agent's answer was cut off before it finished, so it is not shown. This answer comes straight from the records.";
export const TOO_LARGE_TEXT = "The question and the records it needs are too large for the local model's context window, so the model was not asked. This answer comes straight from the records.";
export const AGENT_TOO_LARGE_TEXT = "The question and the records it needs are too large for your agent's context window, so it was not asked. This answer comes straight from the records.";
export const CONTRADICTED_TEXT = "The local model's answer stated a verdict or a resolution that the records it cited do not show, so it is not shown. This answer comes straight from the records.";
export const AGENT_CONTRADICTED_TEXT = "Your agent's answer stated a verdict or a resolution that the records it cited do not show, so it is not shown. This answer comes straight from the records.";
export const NAMED_RUN = /(?<![A-Za-z0-9_])run_[0-9a-z]{8,40}(?![A-Za-z0-9_])/g;

const CHANGE_INTENT = /\b(chang\w*|since|differ\w*|compar\w*|fix\w*)\b/i;
const FINDING_INTENT = /\b(open\w*|findings?|bugs?|issues?|problems?)\b/i;

export function requireText(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new ValidationError(`${what} must be text`);
  const text = value.trim();
  if (text.length < 1 || text.length > MAX_TEXT) throw new ValidationError(`${what} must be between 1 and ${MAX_TEXT} characters`);
  return text;
}

/** How many exchanges are looked at for those that are sent along. An answer from before that many questions without one is of no use to the next. */
const HISTORY_LOOKED_AT = 200;

/**
 * The exchanges of a chat that are sent along with a question: a question and the model or agent
 * answer to that same question, oldest first. Questions that got only outage or records answers
 * are left out, so the chat strictly alternates user/assistant, and so is every message of which
 * it is not certain what it belongs to: an exchange left out misleads the model less than a wrong
 * one. Keeps the last MAX_HISTORY_PAIRS. `newestFirst` is read only as far as those need, and
 * `asked` is the turn of the question itself.
 */
export function completePairs<T extends TurnMessage>(newestFirst: Iterable<T[]>, asked?: string): T[] {
  const pairs: T[][] = [];
  for (const [question, ...answers] of first(HISTORY_LOOKED_AT, newestFirst)) {
    const answer = answers.find((m) => m.source === 'model' || m.source === 'agent');
    if (question?.role !== 'user' || !answer || (asked !== undefined && question.turnId === asked)) continue;
    if (pairs.unshift([question, answer]) === MAX_HISTORY_PAIRS) break;
  }
  return pairs.flat();
}

export function mergeCitations(lines: SummaryLine[]): Citation[] {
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

function noFindingsLines(store: Store, userId: string, projectId: string): SummaryLine[] {
  const caveat = noFindingsCaveat(reviewStanding(store, userId, projectId).latestFinished);
  return [{ text: 'There are no open findings for this project.', citations: [] }, ...(caveat ? [{ text: caveat, citations: [] }] : [])];
}

function findingsLines(store: Store, userId: string, projectId: string): SummaryLine[] {
  const open = store.listFindings(userId, projectId, { status: 'open' });
  const required = store.listFindings(userId, projectId, { status: 'verification_required' });
  const lines = open.length === 0 ? (required.length ? [] : noFindingsLines(store, userId, projectId)) : [{ text: `There ${open.length === 1 ? 'is 1 open finding' : `are ${open.length} open findings`}:`, citations: [] }, ...open.map(openFindingLine)];
  const marked = store.listFindings(userId, projectId).flatMap((f) => {
    const dismissal = setAside(f);
    return dismissal ? [setAsideLine(f, dismissal)] : [];
  });
  return [...lines, ...required.map(openFindingLine), ...marked];
}

function overviewLines(store: Store, userId: string, projectId: string, changes: SummaryLine[]): SummaryLine[] {
  const latest = store.listRuns(userId, projectId, { limit: 1 })[0];
  const lines: SummaryLine[] = [];
  if (latest) {
    lines.push(
      latest.state === 'complete'
        ? runOutcomeLine(store, userId, latest, 'The latest review is')
        : {
            text: `The latest review is run [${latest.id}] on commit ${shortSha(latest.commitSha)}, which ${wasCancelled(latest) ? 'was cancelled before it finished' : `is ${latest.state}${latest.failure ? ` (${latest.failure.code}: ${latest.failure.message})` : ''}`}.`,
            citations: [{ type: 'run', id: latest.id }],
          },
    );
  }
  const findings = store.listFindings(userId, projectId);
  const marked = findings.filter(setAside).length;
  const open = findings.filter((f) => f.status === 'open' && !f.dismissal).length;
  const required = findings.filter((f) => f.status === 'verification_required' && !f.dismissal).length;
  lines.push({ text: `Findings: ${open} open, ${required ? `${required} verification required, ` : ''}${marked ? `${marked} marked by you as not a problem, ` : ''}${findings.length - open - required - marked} resolved.`, citations: [] });
  return [...lines, ...changes];
}

/** The answer to a question about one project, straight from its stored records. */
export function recordsLines(store: Store, reviews: Pick<ReviewService, 'compareRuns'>, userId: string, projectId: string, question: string): SummaryLine[] {
  if (!CHANGE_INTENT.test(question) && FINDING_INTENT.test(question)) return findingsLines(store, userId, projectId);
  const changes = buildChangeSummary(store, reviews, userId, projectId).lines;
  return CHANGE_INTENT.test(question) ? changes : overviewLines(store, userId, projectId, changes);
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

  function recordsAnswer(userId: string, projectId: string, question: string): { text: string; citations: Citation[] } {
    const lines = recordsLines(store, reviews, userId, projectId, question);
    return { text: lines.map((l) => l.text).join('\n'), citations: mergeCitations(lines) };
  }

  /** One of this user's chats about this project, to be read a part at a time. Null for anything else. */
  function reader(userId: string, projectId: string, chatId: string): ChatReader | null {
    const outline = store.chatOutline(userId, projectId, chatId);
    return outline && readChat(outline, !store.keepsLateMessages(userId, chatId));
  }

  /** The same messages with their texts. */
  const withTexts = (userId: string, projectId: string, messages: MessageOutline[]) => store.getAssistantMessages(userId, projectId, messages.map((m) => m.id));

  function pageOf(userId: string, projectId: string, chatId: string, at?: string): ChatPage<AssistantMessage> {
    const page = reader(userId, projectId, chatId)?.page(at) ?? EMPTY_PAGE;
    return { ...page, messages: withTexts(userId, projectId, page.messages) };
  }

  /** Chats with a question that is being answered: the answer is stored in the chat, so it is not deleted meanwhile. */
  const asking = createAskingCount();

  /**
   * Validates the question, finds or makes its chat, and answers in it. Nothing is stored, and
   * no chat is made, for a question that is refused.
   */
  async function ask(user: User, projectId: string, question: unknown, choice?: ChatChoice): Promise<AssistantMessage[]> {
    const project = ownedProject(user.id, projectId);
    const text = requireText(question, 'The question');
    const chatId = chatForQuestion(store, user.id, projectId, choice, text).id;
    asking.begin(chatId);
    try {
      return await answerIn(user, project, chatId, text);
    } finally {
      asking.end(chatId);
    }
  }

  async function answerIn(user: User, project: Project, chatId: string, text: string): Promise<AssistantMessage[]> {
    const projectId = project.id;
    const turnId = newId('msg');
    const addAssistant = (content: string, citations: Citation[], source: AssistantMessage['source']) =>
      store.addAssistantMessage({ userId: user.id, projectId, chatId, role: 'assistant', content, citations, source, turnId });
    store.addAssistantMessage({ userId: user.id, projectId, chatId, role: 'user', content: text, citations: [], source: 'user', turnId });

    if (mode === 'fixture') {
      const answer = recordsAnswer(user.id, projectId, text);
      return [addAssistant(`${FIXTURE_PREFIX}\n\n${answer.text}`, answer.citations, 'records')];
    }

    const outageAnswer = () => {
      const outage = addAssistant(agents ? AGENT_OUTAGE_TEXT : OUTAGE_TEXT, [], 'outage');
      const answer = recordsAnswer(user.id, projectId, text);
      return [outage, addAssistant(answer.text, answer.citations, 'records')];
    };

    const recordsInstead = (why: string) => {
      const answer = recordsAnswer(user.id, projectId, text);
      return addAssistant(`${why}\n\n${answer.text}`, answer.citations, 'records');
    };

    // With an agent host, the answer comes from this user's own agent for this project. Its
    // name is derived here from the ids just authorized above, never from anything the user sent.
    let chatModel = model;
    if (agents) {
      try {
        const agent = await agents.clientFor(user.id, projectId);
        // The prompt is built, right below, only once it can be sent. Nothing may be awaited in between.
        await agent.waitForTurn?.();
        chatModel = agent;
      } catch (error) {
        if (!(error instanceof InferenceUnavailableError)) throw error;
        if (error instanceof AgentBusyError) return [recordsInstead(AGENT_BUSY_TEXT)];
        return outageAnswer();
      }
    }

    const changes = buildChangeSummary(store, reviews, user.id, projectId).lines;
    // The newest runs, plus any older run of this project that the question names.
    const runIds = store.listRuns(user.id, projectId, { limit: DEFAULT_PROMPT_RUNS }).map((r) => r.id);
    for (const id of new Set(text.match(NAMED_RUN) ?? [])) if (!runIds.includes(id)) runIds.push(id);
    const reports = runIds.map((id) => store.getRunReport(user.id, id)).filter((r): r is RunReport => r !== null && r.run.projectId === projectId);
    // Only this chat's earlier exchanges go along: a new chat starts clean.
    // The "not checked" note is for the reader; the model sees its earlier answers as written.
    const history = withTexts(user.id, projectId, completePairs(reader(user.id, projectId, chatId)?.newestFirst() ?? [], turnId)).map((m) =>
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

    const call = { userId: user.id, mode, source: 'assistant' as const, projectId, model: chatModel.describe().model ?? 'unnamed model' };
    let response: ModelChatResponse;
    try {
      response = await chatModel.chat({ system: prompt.system, messages: prompt.messages });
    } catch (error) {
      if (!(error instanceof InferenceUnavailableError)) throw error;
      recordUnansweredUse(store, call, error);
      if (error instanceof AgentBusyError) return [recordsInstead(AGENT_BUSY_TEXT)];
      return outageAnswer();
    }
    recordTokenUse(store, call, response);
    const reply = withoutCopiedNotes(response.content);

    // A blank reply, or one the server says stopped at its output limit, is not an answer: a
    // cut-off one can stop before its qualifications. It is not stored as the model's words
    // (so it is never shown as such, nor sent back as earlier conversation): the records answer.
    if (!reply.trim()) return [recordsInstead(agents ? AGENT_EMPTY_REPLY_TEXT : EMPTY_REPLY_TEXT)];
    if (response.truncated) return [recordsInstead(agents ? AGENT_CUT_OFF_TEXT : CUT_OFF_TEXT)];

    // A statement about a verdict or a resolution must agree with the records it cites, among
    // those sent with this question. One that the cited records contradict means the answer
    // cannot be shown as resting on them: the records answer is given instead. Otherwise it
    // is kept, with a plain line saying it was not checked unless every sentence of it was.
    const checked = checkModelCitations(store, user.id, projectId, reply);
    const claims = checkOutcomeClaims(checked.content, prompt.supplied, text);
    if (claims.contradicted > 0) return [recordsInstead(agents ? AGENT_CONTRADICTED_TEXT : CONTRADICTED_TEXT)];
    const marked = markLegacyInputLimitations(markUnverified(checked, claims.unverified), prompt.supplied);
    return [addAssistant(marked.content, marked.citations, agents ? 'agent' : 'model')];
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
    history(userId, projectId, chatId) {
      const chat = chatId === undefined ? latestChat(store, userId, projectId) : ownedChat(store, userId, projectId, chatId);
      return chat ? pageOf(userId, projectId, chat.id).messages : [];
    },
    page: pageOf,
    chats(userId, projectId, options) {
      ownedProject(userId, projectId);
      return store.listChats(userId, projectId, options);
    },
    chat: (userId, projectId, chatId) => ownedChat(store, userId, projectId, chatId),
    renameChat(userId, projectId, chatId, title) {
      const text = requireTitle(title);
      if (!ownedChat(store, userId, projectId, chatId) || !store.renameChat(userId, chatId, text)) throw new NotFoundError('Chat not found');
      return store.getChat(userId, chatId) as Chat;
    },
    deleteChat(userId, projectId, chatId) {
      if (!ownedChat(store, userId, projectId, chatId)) throw new NotFoundError('Chat not found');
      if (asking.has(chatId)) throw new ValidationError(CHAT_BUSY_TEXT);
      store.deleteChat(userId, chatId);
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
