import type { StatCard, StatData, StatsService } from '../core/ports.ts';
import type { User } from '../core/types.ts';

/**
 * One stat of the stats page: where its numbers come from. Adding a stat to the page is a new
 * source in the list given to `createStatsService`, a member of `StatData` for what it loads,
 * and a view for that member (src/web/views/stats.ts). No source knows of another.
 */
export interface StatSource {
  /** Stable, for the page's markup. */
  id: string;
  title: string;
  /**
   * Loads the stat of this user and of nobody else. May throw StatUnavailableError to say, in
   * words for the user, why there is nothing to show right now.
   */
  load(user: User): Promise<StatData> | StatData;
}

/** A stat that cannot be shown right now, for a reason the user may read. */
export class StatUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'StatUnavailableError';
  }
}

export const STAT_FAILED_TEXT = 'This could not be loaded right now. Reloading the page may help.';

export interface StatsDeps {
  sources: readonly StatSource[];
  logger?: { warn(msg: string): void };
}

export function createStatsService(deps: StatsDeps): StatsService {
  async function card(source: StatSource, user: User): Promise<StatCard> {
    const { id, title } = source;
    try {
      return { id, title, data: await source.load(user), unavailable: null };
    } catch (error) {
      if (error instanceof StatUnavailableError) return { id, title, data: null, unavailable: error.message };
      // What went wrong is for the operator. It may name files or hosts, so the page says only that it failed.
      deps.logger?.warn(`stats: the "${id}" card could not be loaded: ${error instanceof Error ? error.message : 'unknown error'}`);
      return { id, title, data: null, unavailable: STAT_FAILED_TEXT };
    }
  }

  return {
    // The cards load side by side: a slow one (the agent host) does not hold up the others.
    cards: (user) => Promise.all(deps.sources.map((source) => card(source, user))),
  };
}
