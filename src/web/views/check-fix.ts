import { catalogTitle } from '../../checks/catalog.ts';
import type { Finding, Project } from '../../core/types.ts';
import { isUnresolved } from '../../reviews/dismissal.ts';
import { html } from '../html.ts';
import type { SafeHtml } from '../html.ts';
import { csrfField, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';

export interface CheckFixView {
  project: Project;
  requestToken: string;
  /** Why the last press of the button started nothing. */
  problem: string | null;
}

/** The button that runs a finding's check again on the newest commit. Nothing for a finding that is resolved, or marked as not a problem. */
export function checkFixSection(ctx: PageContext, finding: Finding, view: CheckFixView): SafeHtml {
  const problem = view.problem === null ? '' : notice('error', view.problem);
  if (!isUnresolved(finding) || finding.dismissal) return html`${problem}`;
  const { project } = view;
  const body =
    project.accessState === 'revoked'
      ? html`<p>Access to this repository was revoked or could not be confirmed, so the fix cannot be checked. <a href="/projects/${project.id}">Recheck access on the project page</a>.</p>`
      : html`<p>Pushed a fix to ${project.defaultBranch}? This runs "${catalogTitle(finding.checkId)}" again on the newest commit there, and closes the finding if the result shows that the problem is gone.</p>
        <form method="post" action="/findings/${finding.id}/check-fix" data-waiting="Starting the check">
          ${csrfField(ctx)}
          <input type="hidden" name="requestToken" value="${view.requestToken}">
          <button type="submit" class="button button--primary">Check the fix</button>
        </form>`;
  return html`<section class="card">
        <h2>Check the fix</h2>
        ${problem}
        ${body}
      </section>`;
}
