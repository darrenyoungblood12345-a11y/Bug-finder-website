import type { CatalogEntry, CheckForecast, ReviewPreview } from '../../core/ports.ts';
import { checkRefKey } from '../../lab/contract.ts';
import type { CheckRef } from '../../lab/contract.ts';
import { canRun } from '../../reviews/preview.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { shortSha } from '../labels.ts';
import { notice } from '../layout.ts';

/** The part of the review form that says what to expect before a review starts. */

export function forecastOf(preview: ReviewPreview | null, ref: CheckRef): CheckForecast | null {
  return preview?.checks.find((f) => checkRefKey(f.check) === checkRefKey(ref)) ?? null;
}

/** A check that would end without a verdict is left for the person to tick. One about which nothing is known is not. */
export function startsTicked(forecast: CheckForecast | null): boolean {
  return forecast === null || canRun(forecast) !== 'no';
}

export function forecastBadge(forecast: CheckForecast | null): SafeHtml {
  if (forecast === null) return html``;
  const { commit, model } = forecast;
  if (commit.state === 'blocked') return html`<span class="badge badge--flagged">Cannot run on this commit</span>`;
  if (model === 'not_configured') return html`<span class="badge badge--flagged">No model set up</span>`;
  if (model === 'unavailable') return html`<span class="badge badge--flagged">Model not answering</span>`;
  return canRun(forecast) === 'yes' ? html`<span class="badge badge--active">Can run</span>` : html`<span class="badge badge--neutral">Not known if it can run</span>`;
}

const MODEL_TEXT: Partial<Record<CheckForecast['model'], string>> = {
  not_configured: 'The lab has no local model set up for this check, so it would end without a verdict.',
  unavailable: 'The local model did not answer just now. While it is down, this check ends without a verdict.',
  busy: 'The local model is working on another review and did not answer just now.',
  unknown: 'The lab did not say whether its local model is there.',
};

export function checkWarning(forecast: CheckForecast | null): SafeHtml {
  if (forecast === null) return html``;
  const { commit, model } = forecast;
  const lines = [commit.note ?? (commit.state === 'unknown' ? 'The files of this commit could not be looked at.' : null), MODEL_TEXT[model] ?? null].filter((line) => line !== null);
  return html`${lines.map((line) => html`<p class="check-option__warning">${line}</p>`)}`;
}

/** What stands above the checks: how many of them can run on the chosen commit. */
export function reviewWarning(preview: ReviewPreview | null, checks: readonly CatalogEntry[], offered: readonly string[] | null): SafeHtml {
  if (preview === null || checks.length === 0) return html``;
  const answers = checks.map(({ ref }) => {
    const forecast = forecastOf(preview, ref);
    if (offered !== null && !offered.includes(checkRefKey(ref))) return 'no';
    return forecast ? canRun(forecast) : 'unknown';
  });
  const count = (answer: string) => answers.filter((a) => a === answer).length;
  const [yes, no, unknown] = [count('yes'), count('no'), count('unknown')];
  const where = html`commit <code>${shortSha(preview.commitSha)}</code>`;
  const promise = 'A check that can run may still end without a verdict, for example when the app does not start.';
  const open = unknown === 0 ? '' : ` For ${unknown === 1 ? 'one' : unknown} it is not known.`;
  if (yes + no === 0) return html`<p class="check-summary">It could not be told which checks can run on ${where}.</p>`;
  if (no === 0) return html`<p class="check-summary"><strong>${yes} of ${answers.length} checks can run on ${where}.</strong>${open} <span class="muted">${promise}</span></p>`;
  const headline = yes + unknown === 0 ? html`None of the checks can run on ${where}, so a review would give no verdict.` : html`${yes} of ${answers.length} checks can run on ${where}.`;
  return notice('warning', html`<strong>${headline}</strong>${open} Each one that cannot run says why below.${yes > 0 ? ` ${promise}` : ''}`);
}
