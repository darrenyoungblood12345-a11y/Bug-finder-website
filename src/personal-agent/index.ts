import { checkModelCitations, markUnverified, projectOfRecord, withoutCopiedNotes, withoutUnverifiedNote } from '../assistant/citations.ts';
import { NAMED_RUN, completePairs, requireText, transcript } from '../assistant/index.ts';
import { DEFAULT_PROMPT_RUNS } from '../assistant/prompt.ts';
import { buildChangeSummary } from '../assistant/summary.ts';
import type { Clock } from '../core/clock.ts';
import { InferenceUnavailableError } from '../core/errors.ts';
import { newId } from '../core/ids.ts';
import type { AgentDirectory, ModelChatResponse, ModelClient, PersonalAgentService, PersonalAgentStatus, ReviewService, Store } from '../core/ports.ts';
import type { AssistantSource, Citation, Mode, PersonalAgentMessage, Project, Run, RunReport, User } from '../core/types.ts';
import { checkPersonalClaims } from './claims.ts';
import { buildPersonalPrompt } from './prompt.ts';
import type { PersonalPrompt, ProjectRecords } from './prompt.ts';
import { namedProjects, personalRecordsAnswer } from './records.ts';

const HISTORY_LIMIT = 100;
/** How many stored messages are searched for the exchanges sent with a question. */
const HISTORY_SCAN = 50;
/** How many runs are read at a time to count them: the most the store lists at once. */
const COUNT_PAGE = 200;

export const PERSONAL_FIXTURE_PREFIX = 'Fixture mode has no agent, so this answer comes straight from the records.';
export const PERSONAL_NOT_SET_UP_TEXT = 'Personal agents are not set up on this site, so this answer comes straight from the records.';
export const PERSONAL_OUTAGE_TEXT = "Your personal agent is unavailable, so it can't answer right now. Reports and findings are unaffected.";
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
}

/**
 * The personal agent section's service: one conversation per user, about all of the user's
 * projects, answered by the user's own Hermes agent.
 *
 * Every read is by the authenticated user's id and starts from the user's projects in the
 * site's current mode. There is no bare model here on purpose: without the user's agent, the
 * answer comes from the records.
 */
export function createPersonalAgentService(deps: PersonalAgentDeps): PersonalAgentService {
  const { store, reviews, mode } = deps;
  /** The agent host, when there is one that can be asked in this mode. */
  const host = (): AgentDirectory | null => (mode === 'live' && deps.agents?.describe().configured ? deps.agents : null);

  /**
   * The newest stored messages, without turns that cite a project of the other mode. A database
   * normally holds one mode only; should it hold both, neither shows the other's records.
   */
  function messages(userId: string, limit: number): PersonalAgentMessage[] {
    const stored = store.listPersonalAgentMessages(userId, { limit });
    const current = new Set(store.listProjects(userId, mode).map((p) => p.id));
    const foreign = new Map<string, boolean>();
    const isForeign = ({ id }: Citation) => {
      if (!foreign.has(id)) {
        // A record that no longer exists stays: nothing says it was the other mode's.
        const projectId = projectOfRecord(store, userId, id);
        foreign.set(id, projectId !== null && !current.has(projectId));
      }
      return foreign.get(id)!;
    };
    const hidden = new Set(stored.filter((m) => m.citations.some(isForeign)).map((m) => m.turnId ?? m.id));
    return stored.filter((m) => !hidden.has(m.turnId ?? m.id));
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

  function promptFor(userId: string, projects: Project[], question: string, turnId: string, client: ModelClient): PersonalPrompt {
    // The "not checked" note is for the reader; the agent sees its earlier answers as written.
    const history = completePairs(messages(userId, HISTORY_SCAN).filter((m) => m.turnId !== turnId)).map((m) =>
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

  async function ask(user: User, question: unknown): Promise<PersonalAgentMessage[]> {
    const text = requireText(question, 'The question');
    const turnId = newId('msg');
    store.addPersonalAgentMessage({ userId: user.id, role: 'user', content: text, citations: [], source: 'user', turnId });

    const answer = (content: string, citations: Citation[], source: AssistantSource) =>
      store.addPersonalAgentMessage({ userId: user.id, role: 'assistant', content, citations, source, turnId });
    const fromRecords = (why?: string) => {
      const records = personalRecordsAnswer(store, reviews, user.id, store.listProjects(user.id, mode), text);
      return answer(why ? `${why}\n\n${records.text}` : records.text, records.citations, 'records');
    };
    const outage = (error: unknown) => {
      if (!(error instanceof InferenceUnavailableError)) throw error;
      return [answer(PERSONAL_OUTAGE_TEXT, [], 'outage'), fromRecords()];
    };

    if (mode === 'fixture') return [fromRecords(PERSONAL_FIXTURE_PREFIX)];
    const agents = host();
    if (!agents) return [fromRecords(PERSONAL_NOT_SET_UP_TEXT)];

    let client: ModelClient;
    try {
      client = await agents.personalClientFor(user.id);
    } catch (error) {
      return outage(error);
    }

    const projects = store.listProjects(user.id, mode);
    const prompt = promptFor(user.id, projects, text, turnId, client);
    if (!prompt.fits) return [fromRecords(PERSONAL_TOO_LARGE_TEXT)];

    let response: ModelChatResponse;
    try {
      response = await client.chat({ system: prompt.system, messages: prompt.messages });
    } catch (error) {
      return outage(error);
    }

    // Held to the same checks as the per-project assistant's replies (see src/assistant/index.ts):
    // an empty or cut-off reply is not an answer, references must be to this user's records, and
    // a stated verdict or resolution must agree with the records sent. A repository's name can only
    // leave a statement unchecked, never have the reply thrown away (see claims.ts).
    const reply = withoutCopiedNotes(response.content);
    if (!reply) return [fromRecords(PERSONAL_EMPTY_REPLY_TEXT)];
    if (response.truncated) return [fromRecords(PERSONAL_CUT_OFF_TEXT)];
    const checked = checkModelCitations(store, user.id, new Set(projects.map((p) => p.id)), reply, "your projects' records");
    const claims = checkPersonalClaims(checked.content, prompt.supplied, projects);
    if (claims.contradicted > 0) return [fromRecords(PERSONAL_CONTRADICTED_TEXT)];
    const marked = markUnverified(checked, claims.unverified);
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
    history: (userId) => transcript(messages(userId, HISTORY_LIMIT)),
    projects: (userId) =>
      store.listProjects(userId, mode).map((project) => ({
        project,
        latestRun: store.listRuns(userId, project.id, { limit: 1 })[0] ?? null,
        openFindings: store.listFindings(userId, project.id, { status: 'open' }).length,
      })),
  };
}
