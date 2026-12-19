import type { CheckKind, CheckRef, CheckResultV1 } from '../contract.ts';

export function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

/**
 * Replaces control and text-direction characters in text that an app or a repository chose,
 * so it cannot hide or reorder what is shown next to it.
 */
export function plainText(text: string): string {
  return text.replace(/\t/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '\ufffd');
}

/** Keeps the end of a text, for log tails. */
export function clipTail(text: string, max: number): string {
  return text.length > max ? `...${text.slice(text.length - Math.max(0, max - 3))}` : text;
}

export function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

/** A result with no verdict: skipped, unsupported or error. Always carries a reason. */
export function noVerdictResult(
  check: CheckRef,
  kind: CheckKind,
  outcome: 'skipped' | 'unsupported' | 'error',
  summary: string,
  reason: string,
  durationMs: number,
): CheckResultV1 {
  return {
    check: { id: check.id, version: check.version },
    kind,
    outcome,
    summary: clipText(summary, 1000),
    reason: clipText(reason, 1000),
    observations: [],
    duration_ms: Math.max(0, Math.round(durationMs)),
  };
}
