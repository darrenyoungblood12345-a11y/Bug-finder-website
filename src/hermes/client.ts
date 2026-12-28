import { z } from 'zod';
import { orAborted } from '../core/abort.ts';
import { InferenceUnavailableError, UnusableReplyError } from '../core/errors.ts';
import type { AgentRun, ModelChatRequest, ModelChatResponse, ModelClient, Store } from '../core/ports.ts';
import { estimateTokens } from '../model/client.ts';
import { replyReserveTokens } from '../model/limits.ts';

/**
 * Talks to one Hermes agent through the gateway's run routes:
 *
 *   POST /p/<agent>/v1/runs               start a run, answers at once with a run id
 *   GET  /p/<agent>/v1/runs/<id>          the run's status, and its answer once it has one
 *   POST /p/<agent>/v1/runs/<id>/stop     interrupt it
 *   DELETE /p/<agent>/api/sessions/<id>   remove the run's stored conversation
 *   GET  /p/<agent>/api/sessions          what is stored, to find a run whose id was never learned
 *
 * Runs are used rather than chat completions because they can be stopped and watched until
 * Hermes has really finished with the agent's home, because every run is a session of its
 * own (so the agent always starts from its current memory), and because the run routes pass
 * a long prompt through whole.
 */

/**
 * Tokens kept free for what Hermes adds around the site's prompt: its own instructions, the
 * agent's SOUL.md and its memory files. Measured at roughly 1,500 tokens with an empty memory;
 * memory is capped by Hermes at a few thousand characters.
 */
export const HERMES_PROMPT_RESERVE_TOKENS = 6_000;

/**
 * The Hermes API server refuses request bodies over 10 MB. A prompt that would not fit is
 * stopped here, as an outage, instead of being sent and refused.
 */
export const HERMES_MAX_REQUEST_BYTES = 9_500_000;

/**
 * What Hermes puts in place of an answer when a turn ended without one (an empty model reply,
 * retries used up, an interrupted call). The run still counts as completed there, so this
 * text is the only sign, and it must never be shown as the agent's answer.
 */
export const HERMES_NO_REPLY_PREFIX = '\u26a0\ufe0f No reply:';

/** How long an abandoned run is watched for Hermes to report that it has ended. */
export const HERMES_SETTLE_MS = 120_000;
const POLL_FIRST_MS = 200;
const POLL_MAX_MS = 1500;
const CONTROL_TIMEOUT_MS = 5000;
/** How often removing a run's session is tried, and the wait before the next try (times the attempt). */
const DELETE_ATTEMPTS = 3;
const DELETE_WAIT_MS = 500;
/** Status reads that may fail in a row (a blip, a restart) before the run is given up. */
const MAX_FAILED_POLLS = 4;

export interface HermesEndpoint {
  /** Gateway origin, without a trailing slash and without /v1. */
  baseUrl: string;
  agentName: string;
  /**
   * What a run is recorded under until it is over, when the agent's name alone would not find
   * the agent again (with one container per user, the container is part of where it is).
   */
  recordAs?: string;
  apiKey: string;
  /** Sent with every request besides the key: what the agent door in front of the gateway asks for. */
  headers?: Record<string, string>;
  contextTokens: number;
  /** Null means no limit. Only used to size prompts; Hermes sets its own limits on the reply. */
  maxOutputTokens: number | null;
  /** Longest a whole answer may take. */
  timeoutMs: number;
}

const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const startedSchema = z.object({ run_id: z.string().regex(RUN_ID) });
/** Every run is stored as a session with the run's id. */
const sessionsSchema = z.object({ data: z.array(z.object({ id: z.string() })), has_more: z.boolean().optional() });
/** Hermes lists at most so many sessions at a time, and 50 when it is not told. */
const SESSIONS_PER_PAGE = 200;
/** A list that goes on for longer than this is not read to its end: no agent has so many, so the host does not say where it ends. */
const MOST_SESSIONS = 100_000;
/** What Hermes begins the ids of runs with. A session without it is somebody's who used the agent by hand. */
const RUN_ID_PREFIX = 'run_';
/**
 * Failures to connect: nothing was sent, so nothing was started. After any other failure of the
 * request that starts a run, the run may have started all the same.
 */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
/** No run comes near this: a larger count is not believed, and reads as not sent. */
const tokenCount = z.number().int().min(0).max(1_000_000_000);
const statusSchema = z.object({
  status: z.string(),
  output: z.string().nullable().optional(),
  // What the whole run asked of the agent's model. Hermes 0.19.0 sends it with a completed run,
  // also when its answer is missing or cut short, and not with a failed or cancelled one. Counts
  // that cannot be read are no reason to lose the answer: they read as not sent.
  usage: z.object({ input_tokens: tokenCount, output_tokens: tokenCount, total_tokens: tokenCount.optional() }).nullable().optional().catch(undefined),
});
type RunStatus = z.infer<typeof statusSchema>;

/**
 * The run's token counts, summed by Hermes over every model call the run made (one question can
 * take several, when the agent uses its memory tool). Hermes sends zeros when it could not tell,
 * so all zeros read as no counts.
 */
function usageOf(status: RunStatus): ModelChatResponse['usage'] {
  const usage = status.usage;
  if (!usage || (usage.input_tokens === 0 && usage.output_tokens === 0)) return null;
  return { promptTokens: usage.input_tokens, completionTokens: usage.output_tokens, ...(usage.total_tokens ? { totalTokens: usage.total_tokens } : {}) };
}

/** The outage a run without an answer ends in. What the run used goes along when Hermes reported it. */
function noAnswer(message: string, status: RunStatus): InferenceUnavailableError {
  const usage = usageOf(status);
  return usage ? new UnusableReplyError(message, usage) : new InferenceUnavailableError(message);
}

/** A run in one of these states will not touch the agent's home again. */
const ENDED = new Set(['completed', 'failed', 'cancelled']);

export function agentPath(agentName: string, path: string): string {
  return `/p/${encodeURIComponent(agentName)}${path}`;
}

/** A refusal from the agent host. 404 means the host does not serve this agent (yet). */
export class AgentHttpError extends InferenceUnavailableError {
  readonly status: number;
  constructor(status: number) {
    super(`The agent host answered with status ${status}`);
    this.status = status;
  }
}

/**
 * The answer was given up on (too slow, cancelled, or the run could no longer be followed)
 * while the run may still have been going. `settled` resolves, and never rejects, once Hermes
 * reports the run ended or the watch gave up; until then nothing else should be sent to this
 * agent, so that its home keeps a single writer. It resolves to what the run used when Hermes
 * reported that at the end, else to null.
 */
export class AgentRunAbandonedError extends InferenceUnavailableError {
  readonly settled: Promise<ModelChatResponse['usage']>;
  constructor(message: string, settled: Promise<ModelChatResponse['usage']>) {
    super(message);
    this.settled = settled;
  }
}

/**
 * Keeps track of runs outside this process. A run is recorded before Hermes is asked to start
 * it, and removed once it is known to have ended and its session is gone (or could not be
 * removed, with a warning). A run whose end was not seen stays recorded.
 */
export type AgentRunJournal = Pick<Store, 'beginAgentRun' | 'setAgentRunId' | 'endAgentRun'>;

export interface HermesClientDeps {
  fetch?: typeof fetch;
  /** Test hooks. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  settleMs?: number;
  runs?: AgentRunJournal;
  logger?: { warn(msg: string): void };
}

export interface HermesAgentClient extends ModelClient {
  /**
   * Resolves, and never rejects, once every session delete this client started in the
   * background has been confirmed or given up (with its warning logged).
   */
  cleanupDone(): Promise<void>;
  /**
   * Stops a run that is recorded but that nobody follows any more, and removes its session. The
   * question is not asked again. Resolves, and never rejects, to whether the run is known to be
   * over; only then is its record removed. What did not get done in time is done by another call.
   */
  cleanUp(run: AgentRun, how: CleanUp): Promise<boolean>;
}

export interface CleanUp {
  /**
   * Longest that all of it may take, in milliseconds: watching for the run's end, and every request
   * made for that. Whatever is under way then is cut off.
   */
  within: number;
  /** Looks once, and does not wait for a run to end or to show up: for one that is too old to be still going. */
  once?: boolean;
  /**
   * How far the search for a run whose id is not known has come. To be kept for the agent's next
   * call, which goes on from there: there can be more stored than one call has the time for. Only one
   * call at a time may have it.
   */
  search?: SessionSearch;
  /**
   * The ids of this agent's other recorded runs, which are not to be taken for a run whose id is
   * not known. Null while somebody else may be starting one, whose id is not recorded yet.
   */
  others(): ReadonlySet<string> | null;
  /** Ends it early. */
  signal?: AbortSignal;
}

/** Where the search through what is stored of one agent has got to. Listing and asking go on separately, so neither has to be done over because the other took all of the time. */
export interface SessionSearch {
  /** Sessions that nothing is left to do about: no run's (somebody used the agent by hand), or a run's that is over. */
  readonly done: Set<string>;
  /** Listed, and not yet known to be no lost run. */
  readonly open: Set<string>;
  /** The pass through the list that is under way. It is no proof that something is not stored before its end. */
  pass: ListPass | null;
}

interface ListPass {
  /** When it began: what was stored then is in it, once it is whole. */
  began: number;
  /** Everything it has listed. */
  ids: Set<string>;
  /** How many sessions of the list lie behind it. */
  at: number;
  /** The end was reached, on another page than the first: only the start is left to be read again. */
  startAgain: boolean;
}

export function sessionSearch(): SessionSearch {
  return { done: new Set(), open: new Set(), pass: null };
}

/** The time that a piece of work has, all of its requests together. */
interface Limit {
  /** In milliseconds; 0 when it is up or the work was called off. */
  left(): number;
  signal?: AbortSignal;
}

export function createHermesAgentClient(endpoint: HermesEndpoint, deps: HermesClientDeps = {}): HermesAgentClient {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const settleMs = deps.settleMs ?? HERMES_SETTLE_MS;
  const url = (path: string) => `${endpoint.baseUrl}${agentPath(endpoint.agentName, path)}`;
  const headers = { ...endpoint.headers, accept: 'application/json', authorization: `Bearer ${endpoint.apiKey}` };

  function limitOf(ms: number, signal: AbortSignal | undefined): Limit {
    const until = now() + ms;
    return { left: () => (signal?.aborted ? 0 : Math.max(0, until - now())), signal };
  }

  /** One short request about a run. The prompt is never in it. Redirects are never followed. With a limit it does not go on past that, nor its answer. */
  async function control(method: 'GET' | 'POST' | 'DELETE', path: string, limit?: Limit): Promise<Response> {
    const ms = Math.min(CONTROL_TIMEOUT_MS, limit?.left() ?? CONTROL_TIMEOUT_MS);
    if (ms <= 0) throw new Error('no time left');
    const timeout = AbortSignal.timeout(Math.ceil(ms));
    return doFetch(url(path), { method, headers, signal: limit?.signal ? AbortSignal.any([timeout, limit.signal]) : timeout, redirect: 'error' });
  }

  /** The run's status; null when it could not be read this time. */
  async function readStatus(runId: string, limit?: Limit): Promise<RunStatus | 'gone' | null> {
    try {
      const response = await control('GET', `/v1/runs/${runId}`, limit);
      if (response.status === 404) {
        await discard(response);
        return 'gone';
      }
      if (!response.ok) {
        await discard(response);
        return null;
      }
      const parsed = statusSchema.safeParse(await readJson(response, RUN_ANSWER_BYTES));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /**
   * Removes what Hermes stored of the run: the question, the records sent with it, the answer.
   * Deleted is confirmed by a 2xx, or by a 404 (there is no such session). Anything else is
   * tried again a few times; if it is still not confirmed, the operator's log says which
   * agent and session to remove by hand. The log line names ids only, never the content.
   * Resolves to false when `limit` was up before that: then somebody has to go on with it.
   */
  async function forget(runId: string, limit?: Limit): Promise<boolean> {
    let last = 'no answer';
    for (let attempt = 1; attempt <= DELETE_ATTEMPTS; attempt++) {
      try {
        const response = await control('DELETE', `/api/sessions/${runId}`, limit);
        await discard(response);
        if (response.ok || response.status === 404) return true;
        last = `status ${response.status}`;
        // A refusal that will not change on its own (bad key, bad route) is not tried again.
        if (response.status < 500 && response.status !== 408 && response.status !== 429) break;
      } catch {
        last = 'no answer';
      }
      if (limit?.left() === 0) return false;
      if (attempt < DELETE_ATTEMPTS) await pause(DELETE_WAIT_MS * attempt, limit);
    }
    deps.logger?.warn(
      `hermes: agent ${endpoint.agentName}: session ${runId} could not be confirmed deleted (${last}). It may still hold a question and the records sent with it; remove it by hand (see deploy/hermes/README.md).`,
    );
    return true;
  }

  /** Changes the record of a run that has started. Failing to must not keep the run from being followed and stopped. */
  function record(change: (runs: AgentRunJournal) => void): void {
    try {
      if (deps.runs) change(deps.runs);
    } catch (error) {
      deps.logger?.warn(`hermes: agent ${endpoint.agentName}: the record of a run could not be updated: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  const cleanups = new Set<Promise<void>>();

  /**
   * Removes the run's session in the background, so the user's answer (or the records answer
   * after a failed run) is not held up by the delete and its retries. Never rejects.
   */
  function forgetLater(runId: string, over: () => void): void {
    const cleanup = forget(runId).then(over).catch(() => undefined);
    cleanups.add(cleanup);
    void cleanup.then(() => cleanups.delete(cleanup));
  }

  /** Sleeps, but not on after the limit. */
  function pause(ms: number, limit: Limit | undefined): Promise<void> {
    if (!limit) return sleep(ms);
    const slept = sleep(Math.min(ms, limit.left()));
    return limit.signal ? orAborted(slept, limit.signal, () => new Error('stopped')).catch(() => undefined) : slept;
  }

  /**
   * Asks Hermes to stop the run, then watches until it has ended, and removes its session.
   * `over` is false when the watch gave up first: the run may still be going. `usage` is what the
   * run used, if that was reported. `limit` is for all of it; without one, only the watch ends after
   * `settleMs`. `once`: does not wait for the end.
   */
  async function settle(runId: string, limit?: Limit, once = false): Promise<{ over: boolean; usage: ModelChatResponse['usage'] }> {
    try {
      await discard(await control('POST', `/v1/runs/${runId}/stop`, limit));
    } catch {
      // The status below still tells whether the run ended.
    }
    const watch = limit ?? limitOf(settleMs, undefined);
    let usage: ModelChatResponse['usage'] = null;
    let wait = POLL_FIRST_MS;
    for (;;) {
      const status = await readStatus(runId, limit);
      if (status === 'gone') break; // the host restarted or forgot the run: nothing is running, but its session may remain
      if (status && ENDED.has(status.status)) {
        usage = usageOf(status);
        break;
      }
      if (watch.signal?.aborted) return { over: false, usage: null };
      if (once || watch.left() === 0) {
        deps.logger?.warn(`hermes: agent ${endpoint.agentName} did not confirm that a stopped run ended`);
        return { over: false, usage: null };
      }
      await pause(wait, watch);
      wait = Math.min(wait * 2, POLL_MAX_MS);
    }
    return { over: await forget(runId, limit), usage };
  }

  /** One page of the sessions Hermes has stored for this agent; null when it could not be read this time. */
  async function sessionPage(offset: number, limit: Limit): Promise<{ ids: string[]; more: boolean } | null> {
    try {
      const response = await control('GET', `/api/sessions?limit=${SESSIONS_PER_PAGE}&offset=${offset}`, limit);
      if (!response.ok) {
        await discard(response);
        return null;
      }
      const parsed = sessionsSchema.safeParse(await readJson(response, RUN_ANSWER_BYTES));
      return parsed.success ? { ids: parsed.data.data.map((s) => s.id), more: parsed.data.has_more === true } : null;
    } catch {
      return null;
    }
  }

  /**
   * Reads one more page of the pass that is under way, or begins one, and puts what is new to the
   * search among what is still to be asked after. Resolves to when the pass began once it is whole.
   *
   * The list changes between two pages. One that is deleted moves all behind it up, so every page
   * begins with the last session of the one before; when that is not one the pass has listed, some may
   * have been missed, and the pass goes back a page. Hermes puts the session that was used last first,
   * so one that is used meanwhile can move from the part not read yet to the start. That is
   * therefore read again at the end.
   */
  async function readOn(search: SessionSearch, limit: Limit): Promise<{ wholeSince: number } | 'more' | 'unread'> {
    const asked = now();
    const offset = search.pass === null || search.pass.startAgain ? 0 : Math.max(0, search.pass.at - 1);
    const page = await sessionPage(offset, limit);
    if (page === null) return 'unread';
    if (search.pass === null || (offset === 0 && !search.pass.startAgain)) search.pass = { began: asked, ids: new Set(), at: 0, startAgain: false };
    const { pass } = search;
    const [first] = page.ids;
    if (offset > 0 && (first === undefined || !pass.ids.has(first))) {
      pass.at = Math.max(0, pass.at - SESSIONS_PER_PAGE);
      return 'more';
    }
    for (const id of page.ids) {
      if (pass.ids.has(id)) continue;
      pass.ids.add(id);
      if (RUN_ID.test(id) && !search.done.has(id)) search.open.add(id);
    }
    // A page can have more than was asked for (sessions that somebody pinned), which do not count for the offset.
    const at = offset + Math.min(page.ids.length, SESSIONS_PER_PAGE);
    if (!pass.startAgain && page.more) {
      // With one session to a page the next would begin where this one did.
      if (page.ids.length > 1 && pass.ids.size <= MOST_SESSIONS) {
        pass.at = at;
        return 'more';
      }
      search.pass = null;
      return 'unread';
    }
    if (!pass.startAgain && offset > 0) {
      pass.startAgain = true;
      return 'more';
    }
    search.pass = null;
    return { wholeSince: pass.began };
  }

  /**
   * Asks after the sessions that are still open in the search, and ends and removes those that are
   * runs, but for the `others`. `skip`: those that gave no answer just now; added to. Resolves to
   * whether one of them was still going until then.
   */
  async function askAfterOpen(search: SessionSearch, others: ReadonlySet<string>, skip: Set<string>, limit: Limit, once: boolean | undefined): Promise<boolean> {
    let found = false;
    const over = (id: string, removed: boolean): void => {
      search.open.delete(id);
      search.done.add(id);
      if (removed && search.pass?.ids.has(id)) search.pass.at = Math.max(0, search.pass.at - 1);
    };
    for (const id of [...search.open]) {
      if (others.has(id)) {
        search.open.delete(id);
        continue;
      }
      if (skip.has(id)) continue;
      // The rest is for the next try, which has fewer to ask after.
      if (limit.left() === 0) break;
      const status = await readStatus(id, limit);
      if (status === 'gone') {
        // Hermes has restarted since: nothing runs, but what was sent is still stored.
        if (!id.startsWith(RUN_ID_PREFIX)) over(id, false);
        else if (await forget(id, limit)) over(id, true);
      } else if (status !== null) {
        // One that had already ended may be from before, so the search goes on after it.
        const going = !ENDED.has(status.status);
        if ((await settle(id, limit, once)).over) {
          over(id, true);
          found ||= going;
        }
      }
      if (search.open.delete(id)) {
        // To the end: one that never gets an answer must not take the time of all the others each time.
        search.open.add(id);
        skip.add(id);
      }
    }
    return found;
  }

  /**
   * Finds and stops a run whose id never reached the website, if there is one. Every run is
   * stored as a session, so it is looked for there, among those that belong to no other record.
   * Resolves to true once a run was found and has ended, or once there is none although it has
   * had the time to show up: the request that starts a run may be worked on after the site is gone.
   * Both need every stored session to be listed and asked after, by this call and those before it.
   */
  async function settleUnnamed(run: AgentRun, how: CleanUp): Promise<boolean> {
    const limit = limitOf(how.within, how.signal);
    const wouldShowBy = Math.min(Date.parse(run.startedAt), now()) + settleMs;
    const search = how.search ?? sessionSearch();
    const unanswered = new Set<string>();
    let wait = POLL_FIRST_MS;
    let found = false;
    for (;;) {
      const listed = await readOn(search, limit);
      // Read after the sessions: whatever is among them was recorded before.
      const others = how.others();
      if (others !== null && (await askAfterOpen(search, others, unanswered, limit, how.once))) found = true;
      if (typeof listed === 'object' && others !== null && search.open.size === 0 && (found || listed.wholeSince >= wouldShowBy)) return true;
      if (limit.left() === 0) return false;
      if (listed === 'more') continue;
      if (how.once) return false;
      await pause(wait, limit);
      wait = Math.min(wait * 2, POLL_MAX_MS);
      unanswered.clear();
    }
  }

  async function cleanUp(run: AgentRun, how: CleanUp): Promise<boolean> {
    let over = false;
    try {
      over = run.runId !== null ? (await settle(run.runId, limitOf(how.within, how.signal), how.once)).over : await settleUnnamed(run, how);
    } catch {
      // Only a logger or a journal that throws gets here. The run stays recorded.
    }
    if (over) record((runs) => runs.endAgentRun(run.id));
    return over;
  }

  async function chat(request: ModelChatRequest): Promise<ModelChatResponse> {
    const body = {
      model: endpoint.agentName,
      instructions: request.system,
      input: request.messages.map((m) => ({ role: m.role, content: m.content })),
    };
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload, 'utf8') > HERMES_MAX_REQUEST_BYTES) {
      throw new InferenceUnavailableError("The question and its records are too large for the agent's host");
    }
    if (request.signal?.aborted) throw new InferenceUnavailableError('The request to the agent was cancelled');
    const deadline = now() + endpoint.timeoutMs;
    // Not started at all when it cannot be recorded: nobody could clean up after it.
    const recordId = deps.runs?.beginAgentRun(endpoint.recordAs ?? endpoint.agentName) ?? '';
    const over = () => record((runs) => runs.endAgentRun(recordId));

    /** It cannot be told whether a run was started: it stays recorded, for whoever asked this client to look for it (cleanUp). */
    const unnamed = () => deps.logger?.warn(`hermes: agent ${endpoint.agentName}: a run may have been started without its id reaching the website`);

    let response: Response;
    try {
      response = await doFetch(url('/v1/runs'), {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(Math.min(endpoint.timeoutMs, 60_000)),
        // The prompt holds this user's records: it is sent to the configured agent host and nowhere else.
        redirect: 'error',
      });
    } catch (error) {
      if (neverConnected(error)) over();
      else unnamed();
      throw new InferenceUnavailableError('The agent could not be reached');
    }
    if (!response.ok) {
      // A refusal starts nothing. An error of the host, or of the door in front of it, may come
      // after it has; 503 is the one that says it did not begin.
      if (response.status < 500 || response.status === 503) over();
      else unnamed();
      await discard(response);
      throw new AgentHttpError(response.status);
    }
    let runId: string;
    try {
      runId = startedSchema.parse(await readJson(response, SHORT_ANSWER_BYTES)).run_id;
    } catch {
      // Without a run id the run cannot be followed.
      unnamed();
      throw new InferenceUnavailableError("The agent's reply could not be read");
    }

    record((runs) => runs.setAgentRunId(recordId, runId));

    const abandon = (message: string) => {
      const settled = settle(runId).then((end) => {
        if (end.over) over();
        return end.usage;
      });
      return new AgentRunAbandonedError(message, settled.catch(() => null));
    };
    let wait = POLL_FIRST_MS;
    let failedPolls = 0;
    for (;;) {
      const status = await readStatus(runId);
      if (status === 'gone') {
        // The run is gone, but its session (with the records sent) may still be stored.
        forgetLater(runId, over);
        throw new InferenceUnavailableError('The agent host lost track of the answer (it may have restarted)');
      }
      if (status === null) {
        failedPolls += 1;
        if (failedPolls >= MAX_FAILED_POLLS) throw abandon('The agent could no longer be reached');
      } else {
        failedPolls = 0;
        if (status.status === 'completed') {
          forgetLater(runId, over);
          const content = status.output ?? '';
          if (!content.trim()) throw noAnswer('The agent returned an empty answer', status);
          // Hermes puts this notice first when the model said nothing, and after a blank line when
          // the model stopped part-way. Either way the text is not an answer.
          if (content.split('\n').some((line) => line.trimStart().startsWith(HERMES_NO_REPLY_PREFIX))) throw noAnswer('The agent could not produce an answer (its model returned nothing usable)', status);
          return { content, model: endpoint.agentName, usage: usageOf(status) };
        }
        if (status.status === 'failed' || status.status === 'cancelled') {
          forgetLater(runId, over);
          // The run's own error text is not passed on: it can quote the model server's reply.
          throw noAnswer('The agent could not finish an answer (its model may be unavailable)', status);
        }
        // An agent with only its memory tool never needs an approval. Asking for one means
        // the agent is not set up as intended, so the run is stopped, not approved.
        if (status.status === 'waiting_for_approval') throw abandon('The agent asked for an approval it should never need');
      }
      if (request.signal?.aborted) throw abandon('The request to the agent was cancelled');
      if (now() >= deadline) throw abandon('The agent did not answer in time');
      const pause = sleep(Math.min(wait, Math.max(1, deadline - now())));
      // A cancelled request is not slept through; the status is read once more, then it is given up.
      await (request.signal ? orAborted(pause, request.signal, () => new Error('cancelled')).catch(() => undefined) : pause);
      wait = Math.min(wait * 2, POLL_MAX_MS);
    }
  }

  // The window the website may fill, after what Hermes adds itself; the reply reserve is a share of that.
  const promptWindow = Math.max(4096, endpoint.contextTokens - HERMES_PROMPT_RESERVE_TOKENS);

  return {
    describe: () => ({
      configured: true,
      model: 'Hermes agent',
      contextTokens: promptWindow,
      maxOutputTokens: endpoint.maxOutputTokens,
      replyReserveTokens: replyReserveTokens(promptWindow, endpoint.maxOutputTokens),
    }),
    async available() {
      try {
        const response = await doFetch(url('/v1/models'), { method: 'GET', headers, signal: AbortSignal.timeout(3000), redirect: 'error' });
        await discard(response);
        return response.ok;
      } catch {
        return false;
      }
    },
    chat,
    estimateTokens,
    async cleanupDone() {
      while (cleanups.size > 0) await Promise.all([...cleanups]);
    },
    cleanUp,
  };
}

function neverConnected(error: unknown): boolean {
  const cause = error instanceof Error ? (error.cause as { code?: unknown; errors?: unknown } | undefined) : undefined;
  // Several addresses were tried: every one of them has to have failed that way.
  const all = Array.isArray(cause?.errors) && cause.errors.length > 0 ? (cause.errors as Array<{ code?: unknown }>) : [cause];
  return all.every((e) => typeof e?.code === 'string' && NOT_CONNECTED.has(e.code));
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // nothing to release
  }
}

/** Most that a short answer of the agent host may be: a name, a status, a list of tools. */
export const SHORT_ANSWER_BYTES = 1024 * 1024;
/** Most that the status of a run may be. It carries the agent's whole answer, which is text. */
export const RUN_ANSWER_BYTES = 16 * 1024 * 1024;

/**
 * Reads a JSON answer of the agent host, up to a size. Whatever answers there is not trusted
 * with this process's memory: with one container per user it may be a container that was
 * taken over, and an answer without end would otherwise be read until the site is out of
 * memory. Throws when the answer is larger, or is not JSON.
 */
export async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    await discard(response);
    throw new Error('the answer is too large');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('the answer is empty');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('the answer is too large');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
