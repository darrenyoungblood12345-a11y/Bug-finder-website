import { findCatalogEntry } from '../checks/catalog.ts';
import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import type { ReviewGaps, ReviewModelUse, StatsPeriodId, Store, TokenUseSource, TokenUseStat } from '../core/ports.ts';
import type { Mode, ModelUsage, TokenSum } from '../core/types.ts';
import type { StatSource } from './index.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The periods the card shows, shortest first. `days` null is all time. */
export const TOKEN_PERIODS: ReadonlyArray<{ id: StatsPeriodId; days: number | null }> = [
  { id: '7d', days: 7 },
  { id: '30d', days: 30 },
  { id: 'all', days: null },
];
/** The order of the rows. */
export const TOKEN_SOURCES: readonly TokenUseSource[] = ['reviews', 'personal_agent', 'assistant'];

const nothing = (): TokenSum => ({ calls: 0, callsWithoutCounts: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });

function add(sum: TokenSum, more: TokenSum): TokenSum {
  return {
    calls: sum.calls + more.calls,
    callsWithoutCounts: sum.callsWithoutCounts + more.callsWithoutCounts,
    inputTokens: sum.inputTokens + more.inputTokens,
    outputTokens: sum.outputTokens + more.outputTokens,
    totalTokens: sum.totalTokens + more.totalTokens,
  };
}

/** One model's use over one review, as a sum. A model whose calls all came without counts adds calls only. */
function ofReview(usage: ModelUsage): TokenSum {
  const counted = usage.calls > usage.callsWithoutUsage;
  return {
    calls: usage.calls,
    callsWithoutCounts: Math.min(usage.calls, usage.callsWithoutUsage),
    inputTokens: counted ? usage.inputTokens : 0,
    outputTokens: counted ? usage.outputTokens : 0,
    totalTokens: counted ? usage.totalTokens : 0,
  };
}

/** The failures that say that the review did not run at all (see src/reviews/index.ts). */
const DID_NOT_RUN: ReadonlySet<string | null> = new Set(['lab_refused', 'lab_not_submitted']);

/** What is missing of a review's use, or null when nothing is: also when none of its checks could have asked a model. */
function gapOf(review: ReviewModelUse): keyof ReviewGaps | null {
  // Of a check that this version does not know, nobody can say here that it asks no model.
  if (!review.checksRequested.some((check) => findCatalogEntry(check)?.needsModel ?? true)) return null;
  if (review.usage === 'unreadable') return 'unreadable';
  const cancelledInLine = review.failureCode === 'cancelled' && !review.started;
  const ran = review.state !== 'queued' && !DID_NOT_RUN.has(review.failureCode) && !cancelledInLine;
  if (review.usage === null && ran) return 'notReported';
  return review.attempt > 1 ? 'earlierAttemptsLost' : null;
}

export interface TokenUseDeps {
  store: Pick<Store, 'sumTokenUse' | 'firstTokenUseAt' | 'listReviewModelUse'>;
  mode: Mode;
  clock?: Clock;
}

/** The user's token use in this mode: what their reviews asked of the models, and what their agents' and assistants' answers cost. */
export function tokenUse(deps: TokenUseDeps, userId: string): TokenUseStat {
  const { store, mode } = deps;
  const now = (deps.clock ?? systemClock).now().getTime();
  const reviews = store.listReviewModelUse(userId, mode);
  const periods = TOKEN_PERIODS.map(({ id, days }) => {
    const since = days === null ? undefined : new Date(now - days * DAY_MS).toISOString();
    const sums = new Map<TokenUseSource, TokenSum>(TOKEN_SOURCES.map((source) => [source, nothing()]));
    const reviewGaps: ReviewGaps = { notReported: 0, unreadable: 0, earlierAttemptsLost: 0 };
    // A review counts under the time it finished (or, unfinished, started): ISO times in UTC compare as text.
    for (const review of reviews) {
      if (since !== undefined && review.at < since) continue;
      const gap = gapOf(review);
      if (gap) reviewGaps[gap] += 1;
      if (review.usage === null || review.usage === 'unreadable') continue;
      for (const usage of review.usage) sums.set('reviews', add(sums.get('reviews') as TokenSum, ofReview(usage)));
    }
    for (const { source, ...sum } of store.sumTokenUse(userId, mode, since)) sums.set(source, add(sums.get(source) ?? nothing(), sum));
    const rows = TOKEN_SOURCES.map((source) => ({ source, ...(sums.get(source) as TokenSum) }));
    return { id, rows, total: rows.reduce<TokenSum>(add, nothing()), reviewGaps };
  });
  return { periods, answersCountedSince: store.firstTokenUseAt(userId, mode) };
}

export function tokenUseSource(deps: TokenUseDeps): StatSource {
  return { id: 'tokens', title: 'Token use', load: (user) => ({ kind: 'tokens', tokens: tokenUse(deps, user.id) }) };
}
