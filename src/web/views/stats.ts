import type { AgentMemoryFile, AgentMemoryStat, ReviewGaps, StatCard, StatData, StatsPeriodId, StorageStat, TokenUseSource, TokenUseStat } from '../../core/ports.ts';
import type { TokenSum } from '../../core/types.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { formatCount, formatTime } from '../labels.ts';
import { layout, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';

export interface StatsView {
  cards: StatCard[];
}

export const STATS_INTRO = 'These numbers are yours alone. Nothing on this page can be changed from here.';

export const PERIOD_LABELS: Record<StatsPeriodId, string> = { '7d': 'Last 7 days', '30d': 'Last 30 days', all: 'All time' };
export const TOKEN_SOURCE_LABELS: Record<TokenUseSource, string> = {
  reviews: 'Reviews',
  personal_agent: 'Personal agent',
  assistant: 'Project assistants',
};

const calls = (n: number) => `${formatCount(n)} ${n === 1 ? 'call' : 'calls'}`;

const withoutCounts = (n: number) => (n === 1 ? '1 of these calls came without token counts and is not in the sum' : `${formatCount(n)} of these calls came without token counts and are not in the sum`);

/** The reviews whose tokens are not, or not all, in a sum, as a list of what is missing. */
function missingReviews({ notReported, unreadable, earlierAttemptsLost }: ReviewGaps): string[] {
  const reviews = (n: number, one: string, more: string) => (n === 0 ? [] : [`${formatCount(n)} ${n === 1 ? one : more}`]);
  return [
    ...reviews(notReported, 'review that could use a model but has no token counts', 'reviews that could use a model but have no token counts'),
    ...reviews(unreadable, 'review whose stored token counts could not be read', 'reviews whose stored token counts could not be read'),
    ...reviews(earlierAttemptsLost, 'review used before it was interrupted and started again', 'reviews used before they were interrupted and started again').map((text) => `what ${text}`),
  ];
}

/**
 * One cell: the total, and under it what it is made of. A sum nobody measured is not shown as a
 * zero, and one that something is missing from says so. `zero` is what a measured zero means.
 */
function tokenCell(sum: TokenSum, zero: string, gaps: ReviewGaps | null): SafeHtml {
  const missing = gaps ? missingReviews(gaps) : [];
  const cell = (number: string, ...details: string[]) => html`<td><span class="stat__number">${number}</span>${details.map((text) => html`<span class="stat__detail">${text}</span>`)}</td>`;
  if (sum.calls === 0) return missing.length > 0 ? cell('not counted', ...missing) : cell('0', zero);
  if (sum.calls <= sum.callsWithoutCounts) return cell('not counted', `${calls(sum.calls)} came without token counts`, ...missing);
  return cell(
    formatCount(sum.totalTokens),
    `${formatCount(sum.inputTokens)} in, ${formatCount(sum.outputTokens)} out, ${calls(sum.calls)}`,
    ...(sum.callsWithoutCounts > 0 ? [withoutCounts(sum.callsWithoutCounts)] : []),
    ...(missing.length > 0 ? ['Partial sum. Not in it:', ...missing] : []),
  );
}

export const TOKENS_NOTE =
  'Tokens are counted by the model server and the agent host with each answer, and added up here. An answer of an agent can take several calls of its model: they count as one call here, with all of their tokens. A review counts under the time it finished, with the last numbers the lab reported for its latest attempt. A question that got no answer from a model or an agent (an outage, a timeout, an answer from the records) is counted only when what it used was reported all the same.';

export function answersSinceNote(tokens: TokenUseStat): string {
  return tokens.answersCountedSince
    ? `Answers of your personal agent and of your projects' assistants are counted since ${formatTime(tokens.answersCountedSince)}. Earlier answers were not counted.`
    : "No answer of your personal agent or of a project's assistant has been counted yet. Answers given before this page existed were not counted.";
}

function tokensCard(tokens: TokenUseStat): SafeHtml {
  const nothing: TokenSum = { calls: 0, callsWithoutCounts: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const sources = tokens.periods[0]?.rows.map((r) => r.source) ?? [];
  // What a review did not report is missing from its own row and from the total, not from the answers.
  const row = (source: TokenUseSource) =>
    tokens.periods.map((p) => tokenCell(p.rows.find((r) => r.source === source) ?? nothing, source === 'reviews' ? 'no answered calls' : 'no answers counted', source === 'reviews' ? p.reviewGaps : null));
  return html`<div class="table-scroll" role="region" aria-label="Token use by period" tabindex="0">
      <table class="table table--stats">
        <thead><tr><th scope="col">Used by</th>${tokens.periods.map((p) => html`<th scope="col">${PERIOD_LABELS[p.id]}</th>`)}</tr></thead>
        <tbody>
          ${sources.map((source) => html`<tr><th scope="row">${TOKEN_SOURCE_LABELS[source]}</th>${row(source)}</tr>`)}
          <tr class="table__total"><th scope="row">All together</th>${tokens.periods.map((p) => tokenCell(p.total, 'nothing counted', p.reviewGaps))}</tr>
        </tbody>
      </table>
    </div>
    <p class="muted">${TOKENS_NOTE}</p>
    <p class="muted">${answersSinceNote(tokens)}</p>`;
}

// ---- agent memory ----------------------------------------------------------------------

export const MEMORY_INTRO = 'What your agents have written down to remember between questions. Only the agents write it. This page shows it and cannot change it.';
export const MEMORY_FILE_LABELS: Record<AgentMemoryFile['id'], string> = { notes: 'Its own notes', user: 'What it knows about you' };
export const NO_MEMORY_YET = 'No memory yet.';
export const AGENT_NOT_MADE_YET = 'This agent does not exist yet. It is made when you ask it your first question.';
export const MEMORY_CUT_NOTE = 'This file is longer than what is read for this page, so only its start is shown.';

/** What an agent wrote is shown as text, entry by entry: never as markup, and with nothing to edit it. */
function memoryFileBlock(file: AgentMemoryFile): SafeHtml {
  const fill = `${formatCount(file.characters)} of ${formatCount(file.limit)} characters`;
  return html`<div class="memory__file">
      <h4>${MEMORY_FILE_LABELS[file.id]} <span class="muted memory__fill">${fill}</span></h4>
      ${file.entries.length > 0
        ? html`<ul class="memory__entries">${file.entries.map((entry) => html`<li class="prewrap" dir="auto">${entry}</li>`)}</ul>`
        : html`<p class="muted empty">${NO_MEMORY_YET}</p>`}
      ${file.truncated ? html`<p class="muted">${MEMORY_CUT_NOTE}</p>` : ''}
    </div>`;
}

function memoryAgent(agent: AgentMemoryStat['agents'][number]): SafeHtml {
  const name = agent.project ? html`Agent for <a href="/projects/${agent.project.id}">${agent.project.repoFullName}</a>` : html`Personal agent`;
  const entries = agent.files.reduce((sum, file) => sum + file.entries.length, 0);
  const summary = !agent.setUp ? 'not made yet' : entries === 0 ? 'no memory yet' : `${formatCount(entries)} ${entries === 1 ? 'entry' : 'entries'}`;
  // The personal agent is open from the start; a project's agent opens at a tap, so that many projects stay a short list.
  return html`<details class="memory__agent"${agent.project ? '' : html` open`}>
      <summary><span class="memory__name">${name}</span> <span class="muted">${summary}</span></summary>
      ${agent.setUp ? agent.files.map(memoryFileBlock) : html`<p class="muted">${AGENT_NOT_MADE_YET}</p>`}
    </details>`;
}

function memoryCard(memory: AgentMemoryStat): SafeHtml {
  const left = memory.projectsNotShown;
  return html`<p class="muted">${MEMORY_INTRO}</p>
    ${memory.agents.map(memoryAgent)}
    ${left > 0 ? html`<p class="muted">The agents of ${formatCount(left)} more ${left === 1 ? 'project are' : 'projects are'} not shown: this page reads the personal agent and the first ${formatCount(memory.agents.length - 1)} projects.</p>` : ''}`;
}

// ---- storage ---------------------------------------------------------------------------

/** A size in the largest unit that keeps it readable: 0 B, 512 KB, 412 MB, 1.5 GB. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = value >= 100 || unit === 0 || Number.isInteger(value) ? Math.round(value) : Math.round(value * 10) / 10;
  return `${shown.toLocaleString('en-US')} ${units[unit]}`;
}

export const STORAGE_NOTE = 'This is everything your agents keep on the agent host: their memory, the conversations Hermes stores while it answers, its settings and its logs.';
/** Under a size that may leave something out. */
export const STORAGE_PART_NOTE = 'It is not certain that everything was counted, so your agents may hold more than this.';
export const STORAGE_FULL_TEXT = 'Your storage is over its limit. Your agents cannot answer until it is cleared: ask whoever runs this site.';
export const STORAGE_NO_LIMIT = 'No limit is set on this site.';

function storageCard(storage: StorageStat): SafeHtml {
  const { usedBytes, capBytes } = storage;
  const used = formatBytes(usedBytes);
  const over = capBytes !== null && usedBytes > capBytes ? notice('warning', STORAGE_FULL_TEXT) : '';
  if (!storage.complete) {
    // No bar: one that ends below the limit would say that the storage is below it, which nobody knows.
    return html`${over}
      <p><span class="stat__number">At least ${used} used</span><span class="stat__detail">${capBytes === null ? STORAGE_NO_LIMIT : `Your limit is ${formatBytes(capBytes)}.`}</span></p>
      <p class="muted">Counted at ${formatTime(storage.measuredAt)}. ${STORAGE_PART_NOTE}</p>`;
  }
  const measured = html`<p class="muted">Measured at ${formatTime(storage.measuredAt)}. ${STORAGE_NOTE}</p>`;
  if (capBytes === null) {
    return html`<p><span class="stat__number">${used} used</span><span class="stat__detail">${STORAGE_NO_LIMIT}</span></p>
      ${measured}`;
  }
  const label = `${used} of ${formatBytes(capBytes)} used`;
  return html`${over}
    <p><span class="stat__number">${label}</span></p>
    <progress class="stat__bar" max="${capBytes}" value="${Math.min(usedBytes, capBytes)}" aria-label="${label}">${label}</progress>
    ${measured}`;
}

/** The view of each kind of stat. A new kind gets its view here. */
function cardBody(data: StatData): SafeHtml {
  switch (data.kind) {
    case 'tokens':
      return tokensCard(data.tokens);
    case 'memory':
      return memoryCard(data.memory);
    case 'storage':
      return storageCard(data.storage);
  }
}

function card(c: StatCard): SafeHtml {
  return html`<section class="card stat" id="stat-${c.id}" aria-labelledby="stat-${c.id}-title">
    <h2 id="stat-${c.id}-title">${c.title}</h2>
    ${c.data ? cardBody(c.data) : html`<p class="muted stat__unavailable">${c.unavailable ?? ''}</p>`}
  </section>`;
}

export function renderStats(ctx: PageContext, view: StatsView): string {
  return layout(ctx, {
    title: 'Your stats',
    section: 'stats',
    body: html`<h1>Your stats</h1>
      <p class="lead">${STATS_INTRO}</p>
      ${view.cards.map(card)}`,
  });
}
