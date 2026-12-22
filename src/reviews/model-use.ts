/** The words for a review's model use that the run page and the exported report share, so that both say the same. */
import type { ModelUsage, Run } from '../core/types.ts';
import { formatCount } from '../web/labels.ts';

type ModelRun = Pick<Run, 'state' | 'attempt' | 'modelUsage'>;

function isActive(run: Pick<Run, 'state'>): boolean {
  return run.state === 'queued' || run.state === 'running';
}

/** Why there are no numbers, in one line. */
export function noModelUsageLine(run: ModelRun): string {
  const active = isActive(run);
  if (run.modelUsage) {
    if (active) return 'No model has been asked yet.';
    return run.state === 'complete' ? 'No model was used by the checks of this review.' : 'No model had been asked when this review ended.';
  }
  if (run.state === 'queued') return 'The checks have not started, so no model has been asked yet.';
  return active ? 'The lab has not reported any model use for this review.' : 'The lab did not report model use for this review, so there are no numbers to show.';
}

/** For a model without an answered call. */
export function noAnswerLine(run: ModelRun): string {
  return isActive(run) ? 'No reply from this model yet, so there are no token counts.' : 'This model was asked but gave no answer, so there are no token counts.';
}

/** Answered calls that came with token counts. At zero, the entry's sums are zeros nobody measured. */
export function countedCalls(usage: ModelUsage): number {
  return Math.max(0, usage.calls - usage.callsWithoutUsage);
}

/** The totals across models, or null when there is only one. Calls without token counts add nothing to the token sums, and that is said. */
export function modelTotalsLine(usage: readonly ModelUsage[]): string | null {
  if (usage.length < 2) return null;
  const sum = (pick: (u: ModelUsage) => number, entries = usage) => entries.reduce((total, u) => total + pick(u), 0);
  const counted = usage.filter((u) => countedCalls(u) > 0);
  const calls = sum((u) => u.calls);
  const covered = sum(countedCalls);
  const answered = `${formatCount(calls)} answered ${calls === 1 ? 'call' : 'calls'}`;
  const start = `All ${usage.length} models together (sum of the lines above): ${answered}`;
  if (counted.length === 0) return `${start}, no token counts.`;
  const tokens = `${formatCount(sum((u) => u.inputTokens, counted))} input tokens, ${formatCount(sum((u) => u.outputTokens, counted))} output tokens, ${formatCount(sum((u) => u.totalTokens, counted))} in total`;
  return `${start}, ${tokens}.${covered < calls ? ` The token sums cover only the ${formatCount(covered)} of ${formatCount(calls)} calls that came with token counts.` : ''}`;
}

/** What the numbers are and what they leave out. */
export function modelUsageNotes(run: ModelRun): string {
  return [
    'Token counts come from the model server with each reply, so a call that is still running is not in them. When a reply gives no total, its input plus its output is used. The context window is the size the lab is configured with, not something the model reported. Calls that failed or were cancelled are not counted.',
    ...(run.state === 'failed' ? ['The review did not finish, so these are the last counts the lab reported.'] : []),
    ...(run.attempt > 1 ? [`This is attempt ${run.attempt}: what earlier, interrupted attempts used is not included.`] : []),
  ].join(' ');
}
