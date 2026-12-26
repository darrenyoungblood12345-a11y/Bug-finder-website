import { checkModelCitations, markLegacyInputLimitations, markUnverified, projectOfRecord, withoutCopiedNotes, withoutUnverifiedNote } from '../assistant/citations.ts';
import { NAMED_RUN, completePairs, requireText } from '../assistant/index.ts';
import { DEFAULT_PROMPT_RUNS } from '../assistant/prompt.ts';
import { buildChangeSummary } from '../assistant/summary.ts';
import { CHAT_BUSY_TEXT, chatForQuestion, latestChat, ownedChat, requireTitle } from '../chats/index.ts';
import type { ChatChoice } from '../chats/index.ts';
import type { ChatPage } from '../chats/exchanges.ts';
import { EMPTY_PAGE, readChat } from '../chats/reader.ts';
import type { ChatReader } from '../chats/reader.ts';
import { orAborted } from '../core/abort.ts';
import type { Clock } from '../core/clock.ts';
import { AgentBusyError, InferenceUnavailableError, NotFoundError, ValidationError } from '../core/errors.ts';
import { newId } from '../core/ids.ts';
import type { AgentClient, AgentDirectory, MessageOutline, ModelChatResponse, ModelClient, PersonalAgentService, PersonalAgentStatus, PersonalAgentWaiting, ReviewService, Store } from '../core/ports.ts';
import type { AssistantSource, Chat, Citation, Mode, PersonalAgentMessage, Project, Run, RunReport, User } from '../core/types.ts';
import { reviewStanding } from '../reviews/verdicts.ts';
import { recordTokenUse, recordUnansweredUse } from '../stats/record.ts';
import { checkPersonalClaims } from './claims.ts';
import { buildPersonalPrompt } from './prompt.ts';
import type { PersonalPrompt, ProjectRecords } from './prompt.ts';
import { namedProjects, personalRecordsAnswer } from './records.ts';

/** How many runs are read at a time to count them: the most the store lists at once. */
const COUNT_PAGE = 200;

export const PERSONAL_FIXTURE_PREFIX = 'Fixture mode has no agent, so this answer comes straight from the records.';
export const PERSONAL_NOT_SET_UP_TEXT = 'Personal agents are not set up on this site, so this answer comes straight from the records.';
export const PERSONAL_OUTAGE_TEXT = "Your personal agent is unavailable, so it can't answer right now. Reports and findings are unaffected.";
/** Not an outage: questions wait in line, and this one found the line full or waited too long in it. */
export const PERSONAL_BUSY_TEXT = 'Your personal agent was not asked this question, because too many earlier questions are waiting or they are taking too long. Ask again in a while. This answer comes straight from the records.';
/** The site stopped (for an update, say) before the agent had answered. */
export const PERSONAL_STOPPED_TEXT = 'The site was restarted before your personal agent answered this question. You can ask it again. This answer comes straight from the records.';
/** Questions that may be unanswered at a time, the one being answered and those waiting: of one user, and of everybody. */
export const MAX_UNANSWERED_PER_USER = 10;
export const MAX_UNANSWERED_ON_SITE = 40;
/** Longest a question waits for its turn, when nothing else is configured: as long as an answer may take by default. */
const DEFAULT_WAIT_MS = 600_000;
/** Something other than an outage went wrong while a question was answered in the background. */
export const PERSONAL_FAILED_TEXT = 'Something went wrong on the site while this question was being answered, so this answer comes straight from the records. Asking again may work.';
export const PERSONAL_EMPTY_REPLY_TEXT = 'Your personal agent returned an empty answer, so this answer comes straight from the records.';
export const PERSONAL_CUT_OFF_TEXT = "Your personal agent's answer was cut off before it finished, so it is not shown. This answer comes straight from the records.";
export const PERSONAL_TOO_LARGE_TEXT = "The question and the records it needs are too large for your personal agent's context window, so it was not asked. This answer comes straight from the records.";
export const PERSONAL_CONTRADICTED_TEXT = "Your personal agent's answer stated a verdict or a resolution that the records it cited do not show, so it is not shown. This answer comes straight from the records.";

export interface PersonalAgentDeps {
  store: Store;
  /** The agent host. Null when none is configured: answers then come from the records. */
  agents: AgentDirectory | null;
  reviews: Pick<ReviewService, 'compareRuns'>;
  mode: Mode;
  clock?: Clock;
  /** Longest a question waits for its turn, from when it was asked. After that the records answer it. */
  waitMs?: number;
  logger?: { error(msg: string): void };
}

/**
 * The personal agent section's service: each user's chats about all of their projects,
 * answered by the user's own Hermes agent. The agent and its memory are one per user; a chat
 * decides only which earlier exchanges are sent along with a question.
 *
 * Every read is by the authenticated user's id and starts from the user's projects in the
 * site's current mode. There is no bare model here on purpose: without the user's agent, the
 * answer comes from the records.
 */
export function createPersonalAgentService(deps: PersonalAgentDeps): PersonalAgentService {
  const { store, reviews, mode } = deps;
  const waitMs = deps.waitMs ?? DEFAULT_WAIT_MS;
  /** Aborted once, when the site stops. */
  const stopping = new AbortController();
  const orStopped = <T>(work: Promise<T>) => orAborted(work, stopping.signal, () => new InferenceUnavailableError('The site is stopping'));
  /** The agent host, when there is one that can be asked in this mode. */
  const host = (): AgentDirectory | null => (mode === 'live' && deps.agents?.describe().configured ? deps.agents : null);

  /** Messages of the user with their texts. */
  const withTexts = (userId: string, messages: MessageOutline[]) => store.getPersonalAgentMessages(userId, messages.map((m) => m.id));

  /**
   * One of this user's chats, to be read a part at a time, without the exchanges that cite a
   * project of the other mode. A database normally holds one mode only; should it hold both,
   * neither shows the other's records. Null for anything else than a chat of this user's.
   */
  function reader(userId: string, chatId: string): ChatReader | null {
    const outline = store.chatOutline(userId, null, chatId);
    if (!outline) return null;
    const whole = !store.keepsLateMessages(userId, chatId);
    const others = new Set(store.listProjects(userId, mode === 'live' ? 'fixture' : 'live').map((p) => p.id));
    if (others.size === 0) return readChat(outline, whole);
    const foreign = new Map<string, boolean>();
    const isForeign = ({ id }: Citation) => {
      if (!foreign.has(id)) {
        // A record that no longer exists stays: nothing says it was the other mode's.
        const projectId = projectOfRecord(store, userId, id);
        foreign.set(id, projectId !== null && others.has(projectId));
      }
      return foreign.get(id)!;
    };
    return readChat(outline, whole, (exchanges) => {
      const citing = new Set(withTexts(userId, exchanges.flat()).filter((m) => m.citations.some(isForeign)).map((m) => m.id));
      return exchanges.filter((exchange) => !exchange.some((m) => citing.has(m.id)));
    });
  }

  function pageOf(userId: string, chatId: string, at?: string): ChatPage<PersonalAgentMessage> {
    const page = reader(userId, chatId)?.page(at) ?? EMPTY_PAGE;
    return { ...page, messages: withTexts(userId, page.messages) };
  }

  /** Every run of a project. The store lists at most one page at a time, so they are counted page by page. */
  function countRuns(userId: string, projectId: string): number {
    let count = 0;
    for (let before: string | undefined; ; ) {
      const page = store.listRunsPage(userId, projectId, { limit: COUNT_PAGE, before });
      count += page.runs.length;
      if (page.nextBefore === null) return count;
      before = page.nextBefore;
    }
  }

  function projectRecords(userId: string, project: Project, question: string): ProjectRecords {
    const newest = store.listRuns(userId, project.id, { limit: DEFAULT_PROMPT_RUNS });
    const listed = new Set(newest.map((r) => r.id));
    // The newest runs, plus any older run of this project that the question names. Those are
    // read by id, however many runs came after them.
    const named = [...new Set(question.match(NAMED_RUN) ?? [])]
      .filter((id) => !listed.has(id))
      .map((id) => store.getRun(userId, id))
      .filter((r): r is Run => r !== null && r.projectId === project.id)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return {
      project,
      reports: [...newest, ...named].map((r) => store.getRunReport(userId, r.id)).filter((r): r is RunReport => r !== null),
      totalRuns: countRuns(userId, project.id),
      changes: buildChangeSummary(store, reviews, userId, project.id).lines,
      notes: store.listProjectNotes(userId, project.id),
    };
  }

  function promptFor(userId: string, chatId: string, projects: Project[], question: string, turnId: string, client: ModelClient): PersonalPrompt {
    // Only this chat's earlier exchanges go along: a new chat starts clean.
    // The "not checked" note is for the reader; the agent sees its earlier answers as written.
    const history = withTexts(userId, completePairs(reader(userId, chatId)?.newestFirst() ?? [], turnId)).map((m) =>
      m.role === 'assistant' ? { ...m, content: withoutUnverifiedNote(m.content) } : m,
    );
    return buildPersonalPrompt(
      {
        store,
        userId,
        projects: projects.map((p) => projectRecords(userId, p, question)),
        namedProjects: new Set(namedProjects(projects, question).named.map((p) => p.id)),
        history,
        question,
      },
      client,
    );
  }

  /** Questions that are stored but not answered yet, in the order they were asked, with who asked and in which chat. */
  const unanswered = new Map<string, { userId: string; chatId: string }>();
  /** The end of each user's line: a question is started when the one before it has its answer. */
  const tails = new Map<string, Promise<void>>();
  const inBackground = new Set<Promise<void>>();

  /** Waits for the question before this one: true when its turn came, false when it waited too long or the site stops. */
  function turnCame(before: Promise<void>, longestMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), longestMs);
    });
    return orStopped(Promise.race([before.then(() => true), late]))
      .catch(() => false)
      .finally(() => clearTimeout(timer));
  }

  /** Why the agent did not answer, when that is no outage. */
  const notAsked = () => (stopping.signal.aborted ? PERSONAL_STOPPED_TEXT : PERSONAL_BUSY_TEXT);

  /** An answer from the records, stored as the reply to this turn; `why` says why the agent did not answer. */
  function recordsReply(userId: string, chatId: string, text: string, turnId: string, why?: string): PersonalAgentMessage {
    const records = personalRecordsAnswer(store, reviews, userId, store.listProjects(userId, mode), text);
    return store.addPersonalAgentMessage({ userId, chatId, role: 'assistant', content: why ? `${why}\n\n${records.text}` : records.text, citations: records.citations, source: 'records', turnId });
  }

  /**
   * Validates and stores the question in its chat, then puts it in the user's line. Nothing is
   * stored, and no chat is made, for a question that is refused. A user's questions are answered
   * one after the other, whichever chats they are in: the user has one agent, and its home has
   * one writer. The agent host lines the users up against each other.
   */
  function begin(user: User, question: unknown, choice: ChatChoice | undefined): { asked: PersonalAgentMessage; answers: Promise<PersonalAgentMessage[]> } {
    const text = requireText(question, 'The question');
    const chatId = chatForQuestion(store, user.id, null, choice, text).id;
    const turnId = newId('msg');
    const asked = store.addPersonalAgentMessage({ userId: user.id, chatId, role: 'user', content: text, citations: [], source: 'user', turnId });
    const mine = [...unanswered.values()].filter((q) => q.userId === user.id).length;
    if (stopping.signal.aborted || mine >= MAX_UNANSWERED_PER_USER || unanswered.size >= MAX_UNANSWERED_ON_SITE) {
      return { asked, answers: Promise.resolve().then(() => [recordsReply(user.id, chatId, text, turnId, notAsked())]) };
    }

    unanswered.set(turnId, { userId: user.id, chatId });
    const before = tails.get(user.id) ?? Promise.resolve();
    const giveUpAt = performance.now() + waitMs;
    const answers = turnCame(before, waitMs)
      .then((came) => (came ? answerTurn(user, chatId, text, turnId, giveUpAt) : [recordsReply(user.id, chatId, text, turnId, notAsked())]))
      .finally(() => unanswered.delete(turnId));
    // A question that waited too long has its answer while the one before it may still have none:
    // the next one waits for both.
    const tail = Promise.allSettled([before, answers]).then(() => undefined);
    tails.set(user.id, tail);
    void tail.then(() => {
      if (tails.get(user.id) === tail) tails.delete(user.id);
    });
    return { asked, answers };
  }

  async function ask(user: User, question: unknown, chat?: ChatChoice): Promise<PersonalAgentMessage[]> {
    return begin(user, question, chat).answers;
  }

  function submit(user: User, question: unknown, chat?: ChatChoice): PersonalAgentMessage {
    const { asked, answers } = begin(user, question, chat);
    const turnId = asked.turnId as string;
    const chatId = asked.chatId as string;
    const settled = answers
      .then(() => undefined)
      .catch((error: unknown) => {
        // Nobody is waiting on this promise, so the failure is told in the conversation instead.
        deps.logger?.error(`personal agent: a question could not be answered: ${error instanceof Error ? error.message : 'unknown error'}`);
        try {
          recordsReply(user.id, chatId, asked.content, turnId, PERSONAL_FAILED_TEXT);
        } catch (again) {
          deps.logger?.error(`personal agent: the failure could not be stored either: ${again instanceof Error ? again.message : 'unknown error'}`);
        }
      })
      .finally(() => {
        inBackground.delete(settled);
      });
    inBackground.add(settled);
    return asked;
  }

  function waiting(userId: string): PersonalAgentWaiting[] {
    return [...unanswered.entries()].flatMap(([turnId, q], ahead) => (q.userId === userId ? [{ turnId, chatId: q.chatId, ahead }] : []));
  }

  async function idle(): Promise<void> {
    while (inBackground.size > 0 || tails.size > 0) await Promise.allSettled([...inBackground, ...tails.values()]);
  }

  function stop(): Promise<void> {
    stopping.abort();
    return idle();
  }

  async function answerTurn(user: User, chatId: string, text: string, turnId: string, giveUpAt: number): Promise<PersonalAgentMessage[]> {
    const answer = (content: string, citations: Citation[], source: AssistantSource) =>
      store.addPersonalAgentMessage({ userId: user.id, chatId, role: 'assistant', content, citations, source, turnId });
    const fromRecords = (why?: string) => recordsReply(user.id, chatId, text, turnId, why);
    const outage = (error: unknown) => {
      if (!(error instanceof InferenceUnavailableError)) throw error;
      if (error instanceof AgentBusyError || stopping.signal.aborted) return [fromRecords(notAsked())];
      return [answer(PERSONAL_OUTAGE_TEXT, [], 'outage'), fromRecords()];
    };

    if (mode === 'fixture') return [fromRecords(PERSONAL_FIXTURE_PREFIX)];
    const agents = host();
    if (!agents) return [fromRecords(PERSONAL_NOT_SET_UP_TEXT)];

    let client: AgentClient;
    try {
      client = await orStopped(agents.personalClientFor(user.id));
      // The prompt holds the records of every project, so it is built only once it can be sent.
      if (client.waitForTurn) await orStopped(client.waitForTurn(Math.max(0, giveUpAt - performance.now())));
    } catch (error) {
      return outage(error);
    }

    const projects = store.listProjects(user.id, mode);
    const prompt = promptFor(user.id, chatId, projects, text, turnId, client);
    if (!prompt.fits) return [fromRecords(PERSONAL_TOO_LARGE_TEXT)];

    const call = { userId: user.id, mode, source: 'personal_agent' as const, projectId: null, model: client.describe().model ?? 'Hermes agent' };
    let response: ModelChatResponse;
    try {
      response = await orStopped(client.chat({ system: prompt.system, messages: prompt.messages }));
    } catch (error) {
      recordUnansweredUse(store, call, error, deps.logger);
      return outage(error);
    }
    recordTokenUse(store, call, response, deps.logger);

    // Held to the same checks as the per-project assistant's replies (see src/assistant/index.ts):
    // an empty or cut-off reply is not an answer, references must be to this user's records, and
    // a stated verdict or resolution must agree with the records sent. A repository's name can only
    // leave a statement unchecked, never have the reply thrown away (see claims.ts).
    const reply = withoutCopiedNotes(response.content);
    if (!reply) return [fromRecords(PERSONAL_EMPTY_REPLY_TEXT)];
    if (response.truncated) return [fromRecords(PERSONAL_CUT_OFF_TEXT)];
    const checked = checkModelCitations(store, user.id, new Set(projects.map((p) => p.id)), reply, "your projects' records");
    const claims = checkPersonalClaims(checked.content, prompt.supplied, projects, text);
    if (claims.contradicted > 0) return [fromRecords(PERSONAL_CONTRADICTED_TEXT)];
    const marked = markLegacyInputLimitations(markUnverified(checked, claims.unverified), prompt.supplied);
    return [answer(marked.content, marked.citations, 'agent')];
  }

  async function status(userId: string): Promise<PersonalAgentStatus> {
    const backend = { mode, backend: 'agent' as const, configured: true };
    try {
      const agents = host();
      if (!agents) return { mode, backend: 'none', configured: false, available: false };
      if (!agents.personalReadiness) return { ...backend, available: await agents.available() };
      const { agent, gateway } = await agents.personalReadiness(userId);
      return { ...backend, available: gateway && agent !== 'unavailable', agent, gateway };
    } catch {
      // Whatever went wrong while asking, the agent cannot be said to be available. The page
      // that shows the status must still open.
      return { ...backend, available: false };
    }
  }

  return {
    status,
    ask,
    submit,
    waiting,
    idle,
    stop,
    history(userId, chatId) {
      const chat = chatId === undefined ? latestChat(store, userId, null) : ownedChat(store, userId, null, chatId);
      return chat ? pageOf(userId, chat.id).messages : [];
    },
    page: pageOf,
    chats: (userId, options) => store.listChats(userId, null, options),
    chat: (userId, chatId) => ownedChat(store, userId, null, chatId),
    renameChat(userId, chatId, title) {
      const text = requireTitle(title);
      if (!ownedChat(store, userId, null, chatId) || !store.renameChat(userId, chatId, text)) throw new NotFoundError('Chat not found');
      return store.getChat(userId, chatId) as Chat;
    },
    deleteChat(userId, chatId) {
      if (!ownedChat(store, userId, null, chatId)) throw new NotFoundError('Chat not found');
      // The answer to a waiting question is stored in its chat, so the chat stays until then.
      if ([...unanswered.values()].some((q) => q.chatId === chatId)) throw new ValidationError(CHAT_BUSY_TEXT);
      store.deleteChat(userId, chatId);
    },
    projects: (userId) =>
      store.listProjects(userId, mode).map((project) => ({
        project,
        ...reviewStanding(store, userId, project.id),
        openFindings: store.listFindings(userId, project.id, { status: 'open' }).length,
        verificationRequired: store.listFindings(userId, project.id, { status: 'verification_required' }).length,
      })),
  };
}
