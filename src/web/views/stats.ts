import type { StatCard, StatData, StatsPeriodId, TokenUseSource, TokenUseStat } from '../../core/ports.ts';
import type { TokenSum } from '../../core/types.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { formatCount, formatTime } from '../labels.ts';
import { layout } from '../layout.ts';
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

/** One cell: the total, and under it what it is made of. A sum nobody measured is not shown as a zero. */
function tokenCell(sum: TokenSum): SafeHtml {
  if (sum.calls === 0) return html`<td><span class="stat__number">0</span><span class="stat__detail">nothing asked</span></td>`;
  const counted = sum.calls - sum.callsWithoutCounts;
  if (counted <= 0) return html`<td><span class="stat__number">not counted</span><span class="stat__detail">${calls(sum.calls)} came without token counts</span></td>`;
  return html`<td><span class="stat__number">${formatCount(sum.totalTokens)}</span><span class="stat__detail">${formatCount(sum.inputTokens)} in, ${formatCount(sum.outputTokens)} out, ${calls(sum.calls)}</span>${
    sum.callsWithoutCounts > 0 ? html`<span class="stat__detail">${calls(sum.callsWithoutCounts)} of them came without token counts and are not in the sum</span>` : ''
  }</td>`;
}

export const TOKENS_NOTE =
  'Tokens are counted by the model server and the agent host with each answer, and added up here. An answer of an agent can take several calls of its model: they count as one call here, with all of their tokens. A review counts under the time it finished. A question that got no answer from a model or an agent (an outage, a timeout, an answer from the records) is not counted.';

export function answersSinceNote(tokens: TokenUseStat): string {
  return tokens.answersCountedSince
    ? `Answers of your personal agent and of your projects' assistants are counted since ${formatTime(tokens.answersCountedSince)}. Earlier answers were not counted.`
    : "No answer of your personal agent or of a project's assistant has been counted yet. Answers given before this page existed were not counted.";
}

function tokensCard(tokens: TokenUseStat): SafeHtml {
  const sources = tokens.periods[0]?.rows.map((r) => r.source) ?? [];
  const cells = (pick: (period: TokenUseStat['periods'][number]) => TokenSum | undefined) => tokens.periods.map((p) => tokenCell(pick(p) ?? { calls: 0, callsWithoutCounts: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }));
  return html`<div class="table-scroll" role="region" aria-label="Token use by period" tabindex="0">
      <table class="table table--stats">
        <thead><tr><th scope="col">Used by</th>${tokens.periods.map((p) => html`<th scope="col">${PERIOD_LABELS[p.id]}</th>`)}</tr></thead>
        <tbody>
          ${sources.map((source) => html`<tr><th scope="row">${TOKEN_SOURCE_LABELS[source]}</th>${cells((p) => p.rows.find((r) => r.source === source))}</tr>`)}
          <tr class="table__total"><th scope="row">All together</th>${cells((p) => p.total)}</tr>
        </tbody>
      </table>
    </div>
    <p class="muted">${TOKENS_NOTE}</p>
    <p class="muted">${answersSinceNote(tokens)}</p>`;
}

/** The view of each kind of stat. A new kind gets its view here. */
function cardBody(data: StatData): SafeHtml {
  switch (data.kind) {
    case 'tokens':
      return tokensCard(data.tokens);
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
