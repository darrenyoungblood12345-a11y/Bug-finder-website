import { z } from 'zod';
import type { ModelConfig } from '../config.ts';
import { InferenceUnavailableError } from '../core/errors.ts';
import type { ModelChatRequest, ModelChatResponse, ModelClient } from '../core/ports.ts';
import { replyReserveTokens } from './limits.ts';
import { modelFetch } from './transport.ts';

const AVAILABILITY_TIMEOUT_MS = 3000;
const DEFAULT_TEMPERATURE = 0.2;

const chatResponseSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string() }),
        finish_reason: z.unknown().optional(),
      }),
    )
    .min(1),
  usage: z.unknown().optional(),
});

/** Usage is informational: anything other than two whole, non-negative counts is ignored. */
const usageSchema = z.object({
  prompt_tokens: z.number().int().min(0),
  completion_tokens: z.number().int().min(0),
});

function readUsage(raw: unknown): ModelChatResponse['usage'] {
  const result = usageSchema.safeParse(raw);
  return result.success ? { promptTokens: result.data.prompt_tokens, completionTokens: result.data.completion_tokens } : null;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

export function createModelClient(config: ModelConfig, deps: { fetch?: typeof fetch } = {}): ModelClient {
  // Not the built-in fetch: it ends a request after 300 seconds of silence, sooner than a long review takes.
  const doFetch = deps.fetch ?? modelFetch;
  const configured = Boolean(config.baseUrl && config.name);
  const baseUrl = (config.baseUrl ?? '').replace(/\/+$/, '');

  function headers(json: boolean): Record<string, string> {
    const out: Record<string, string> = { accept: 'application/json' };
    if (json) out['content-type'] = 'application/json';
    if (config.apiKey) out.authorization = `Bearer ${config.apiKey}`;
    return out;
  }

  async function chat(request: ModelChatRequest): Promise<ModelChatResponse> {
    if (!configured) throw new InferenceUnavailableError('No local model is configured');
    const body: Record<string, unknown> = {
      model: config.name,
      messages: [{ role: 'system', content: request.system }, ...request.messages.map((m) => ({ role: m.role, content: m.content }))],
      temperature: request.temperature ?? DEFAULT_TEMPERATURE,
      stream: false,
    };
    // No limit configured and none asked for: max_tokens is left out, so the server sets no cap of ours.
    const limit = request.maxOutputTokens ?? config.maxOutputTokens;
    if (limit !== null) body.max_tokens = limit;
    if (request.json) body.response_format = { type: 'json_object' };

    // The one deadline on a request: the transport adds none of its own.
    const timeout = AbortSignal.timeout(config.timeoutMs);
    const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;

    let response: Response;
    try {
      response = await doFetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify(body),
        signal,
        // Never follow a redirect: the prompt must not be re-sent anywhere but the configured endpoint.
        redirect: 'error',
      });
    } catch {
      throw new InferenceUnavailableError(failureMessage(timeout, request.signal));
    }
    if (!response.ok) {
      await discard(response);
      throw new InferenceUnavailableError(`The local model answered with status ${response.status}`);
    }

    let parsed: z.infer<typeof chatResponseSchema>;
    try {
      const raw: unknown = await response.json();
      const result = chatResponseSchema.safeParse(raw);
      if (!result.success) throw new Error('shape');
      parsed = result.data;
    } catch {
      if (timeout.aborted || request.signal?.aborted) throw new InferenceUnavailableError(failureMessage(timeout, request.signal));
      throw new InferenceUnavailableError("The local model's reply could not be read");
    }

    const first = parsed.choices[0];
    if (!first) throw new InferenceUnavailableError("The local model's reply could not be read");
    return {
      content: first.message.content,
      model: parsed.model ?? config.name ?? '',
      usage: readUsage(parsed.usage),
      truncated: first.finish_reason === 'length',
    };
  }

  async function available(): Promise<boolean> {
    if (!configured) return false;
    try {
      const response = await doFetch(`${baseUrl}/models`, {
        method: 'GET',
        headers: headers(false),
        signal: AbortSignal.timeout(AVAILABILITY_TIMEOUT_MS),
        redirect: 'error',
      });
      await discard(response);
      return response.ok;
    } catch {
      return false;
    }
  }

  return {
    describe: () => ({
      configured,
      model: config.name,
      contextTokens: config.contextTokens,
      maxOutputTokens: config.maxOutputTokens,
      replyReserveTokens: replyReserveTokens(config.contextTokens, config.maxOutputTokens),
    }),
    available,
    chat,
    estimateTokens,
  };
}

function failureMessage(timeout: AbortSignal, callerSignal: AbortSignal | undefined): string {
  if (callerSignal?.aborted) return 'The request to the local model was cancelled';
  if (timeout.aborted) return 'The local model did not answer in time';
  return 'The local model could not be reached';
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // nothing to release
  }
}
