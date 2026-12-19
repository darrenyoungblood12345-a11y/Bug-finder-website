/**
 * Room left free for the model's reply when a prompt is sized against the context window.
 *
 * With an output cap, the cap is the reserve. With no cap (`MODEL_MAX_OUTPUT_TOKENS` unset or
 * "unlimited") the reply may be any length, so prompts leave a fixed share of the window free:
 * a quarter of it, and never more than 65,536 tokens. Either way the reserve is at most half
 * the window, so a cap larger than the window cannot leave a prompt no room at all.
 */
export const UNCAPPED_REPLY_RESERVE_TOKENS = 65_536;

export function replyReserveTokens(contextTokens: number, maxOutputTokens: number | null): number {
  if (maxOutputTokens !== null) return Math.min(maxOutputTokens, Math.floor(contextTokens / 2));
  return Math.min(UNCAPPED_REPLY_RESERVE_TOKENS, Math.floor(contextTokens / 4));
}
