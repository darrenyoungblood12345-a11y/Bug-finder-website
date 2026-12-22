import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import type { ModelChatRequest, ModelClient } from '../core/ports.ts';
import { MODEL_NAME_MAX } from './contract.ts';
import type { ModelUsageV1 } from './contract.ts';

/**
 * Counts what one job asks of its models. Every model call of the job goes through a client
 * wrapped here, so the checks themselves do not count anything.
 */
export interface ModelMeter {
  /**
   * The same client, counted under the model name it is configured with. `contextTokens` is that
   * model's context window, or null when the configuration does not say.
   */
  wrap(client: ModelClient, contextTokens: number | null): ModelClient;
}

type Entry = Omit<ModelUsageV1, 'in_flight'> & { running: Set<NonNullable<ModelUsageV1['in_flight']>> };

const add = (sum: number | null, reported: number | undefined): number | null => (reported === undefined ? sum : (sum ?? 0) + reported);

/** `report` gets the whole list at once, empty, and again whenever a call starts or ends. */
export function createModelMeter(report: (usage: ModelUsageV1[]) => void, clock: Clock = systemClock): ModelMeter {
  const entries = new Map<string, Entry>();

  function publish(): void {
    report(
      [...entries.values()].map(({ running, ...sums }) => {
        const [oldest] = running;
        return { ...sums, in_flight: oldest ? { ...oldest } : null };
      }),
    );
  }

  function entryFor(name: string | null, contextTokens: number | null): Entry {
    const model = (name || 'unnamed model').slice(0, MODEL_NAME_MAX);
    let entry = entries.get(model);
    if (!entry) {
      entry = {
        model,
        context_tokens: contextTokens,
        calls: 0,
        calls_without_usage: 0,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        cached_input_tokens: null,
        reasoning_tokens: null,
        largest_prompt_tokens: 0,
        running: new Set(),
      };
      entries.set(model, entry);
    }
    entry.context_tokens ??= contextTokens;
    return entry;
  }

  publish();

  return {
    wrap: (client, contextTokens) => ({
      describe: () => client.describe(),
      available: () => client.available(),
      estimateTokens: (text) => client.estimateTokens(text),
      async chat(request: ModelChatRequest) {
        const entry = entryFor(client.describe().model, contextTokens);
        const call = {
          prompt_tokens_estimate: request.messages.reduce((sum, m) => sum + client.estimateTokens(m.content), client.estimateTokens(request.system)),
          started_at: clock.now().toISOString(),
        };
        entry.running.add(call);
        publish();
        try {
          const response = await client.chat(request);
          const { usage } = response;
          entry.calls += 1;
          if (usage) {
            entry.input_tokens += usage.promptTokens;
            entry.output_tokens += usage.completionTokens;
            entry.total_tokens += usage.totalTokens ?? usage.promptTokens + usage.completionTokens;
            entry.cached_input_tokens = add(entry.cached_input_tokens, usage.cachedPromptTokens);
            entry.reasoning_tokens = add(entry.reasoning_tokens, usage.reasoningTokens);
            entry.largest_prompt_tokens = Math.max(entry.largest_prompt_tokens, usage.promptTokens);
          } else {
            entry.calls_without_usage += 1;
          }
          return response;
        } finally {
          // A call that failed or was cancelled only loses its mark: it reported nothing to add.
          entry.running.delete(call);
          publish();
        }
      },
    }),
  };
}
