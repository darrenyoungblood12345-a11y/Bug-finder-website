import { UnusableReplyError } from '../core/errors.ts';
import type { ModelChatResponse, Store } from '../core/ports.ts';
import type { Mode, TokenSource } from '../core/types.ts';
import { AgentRunAbandonedError } from '../hermes/client.ts';

export interface AnsweredCall {
  userId: string;
  mode: Mode;
  source: TokenSource;
  /** The project of an assistant's answer; null for the personal agent. */
  projectId: string | null;
  /** What answered, as the site names it: a model's configured name, or "Hermes agent". Never an agent's own name. */
  model: string;
}

/**
 * Records what an answered call cost, for the user's stats. It is called as soon as the reply
 * is there, whatever becomes of it afterwards: a reply that is thrown away (empty, cut off,
 * contradicted by the records) used its tokens all the same.
 *
 * Never throws: the numbers only inform, and failing to keep them must not cost the answer.
 */
export function recordTokenUse(store: Pick<Store, 'addTokenUse'>, call: AnsweredCall, response: Pick<ModelChatResponse, 'usage'>, logger?: { error(msg: string): void }): void {
  try {
    const { usage } = response;
    store.addTokenUse({
      ...call,
      counts: usage
        ? { inputTokens: usage.promptTokens, outputTokens: usage.completionTokens, totalTokens: usage.totalTokens ?? usage.promptTokens + usage.completionTokens }
        : null,
    });
  } catch (error) {
    logger?.error(`stats: the token use of an answer could not be recorded: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

/**
 * The same for a call that ended in an outage: what it used is recorded when that was reported
 * all the same. A run that was given up on may only report it when it ends, long after the person
 * got their answer from the records, so nobody waits for that here. When nothing was reported,
 * nothing is recorded: whether a model was asked at all is then not known.
 */
export function recordUnansweredUse(store: Pick<Store, 'addTokenUse'>, call: AnsweredCall, error: unknown, logger?: { error(msg: string): void }): void {
  if (error instanceof UnusableReplyError) recordTokenUse(store, call, error, logger);
  if (error instanceof AgentRunAbandonedError) {
    void error.settled.then((usage) => {
      if (usage) recordTokenUse(store, call, { usage }, logger);
    });
  }
}
