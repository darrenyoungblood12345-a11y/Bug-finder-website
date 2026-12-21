import type { Clock } from '../core/clock.ts';
import type { AgentDirectory, PersonalAgentService, ReviewService, Store } from '../core/ports.ts';
import type { Mode } from '../core/types.ts';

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
 * Placeholder: this fixes the factory's name and arguments so the rest of the site can be
 * wired to it. The real service replaces the body.
 */
export function createPersonalAgentService(deps: PersonalAgentDeps): PersonalAgentService {
  const { store, mode } = deps;
  return {
    async status() {
      return { mode, backend: 'none', configured: false, available: false };
    },
    async ask() {
      throw new Error('The personal agent service is not built yet');
    },
    history(userId) {
      return store.listPersonalAgentMessages(userId, { limit: 100 });
    },
    projects() {
      return [];
    },
  };
}
