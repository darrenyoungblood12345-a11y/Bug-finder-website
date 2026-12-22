import { html } from '../html.ts';
import { formatTime } from '../labels.ts';
import { layout, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';

export interface ExportView {
  heading: string;
  markdown: string;
  downloadUrl: string;
  back: { href: string; label: string };
  /** True when the lab could not be asked, so the text is made from an older stored state. */
  syncFailed?: boolean;
  /** Set while the lab cannot be reached for this run, as on the run page. */
  labUnreachableSince?: string | null;
}

/**
 * The whole report in one box. Copying by hand and downloading need no script; public/copy.js
 * shows the Copy button, which would do nothing without it.
 */
export function renderExport(ctx: PageContext, view: ExportView): string {
  return layout(ctx, {
    section: 'projects',
    title: view.heading,
    scripts: ['copy.js'],
    body: html`<h1>${view.heading}</h1>
      ${view.syncFailed ? notice('warning', 'The latest status could not be fetched from the lab. This export is made from the stored run.') : ''}
      ${view.labUnreachableSince ? notice('warning', `The lab has been unreachable since ${formatTime(view.labUnreachableSince)}. This export shows the stored state as of that time.`) : ''}
      <p>The whole report as one block of Markdown, to paste into a chat, an issue or a document. It quotes text from the reviewed repository: check it before you share it outside your team.</p>
      <p class="export__actions">
        <button type="button" class="button button--primary" data-copy="export-text" hidden>Copy</button>
        <a class="button" href="${view.downloadUrl}" download>Download .md</a>
        <span class="muted" role="status" data-copy-status></span>
      </p>
      <label for="export-text">Report as Markdown</label>
      <textarea id="export-text" class="export__text" readonly rows="32" spellcheck="false" wrap="soft">${view.markdown}</textarea>
      <p class="links"><a href="${view.back.href}">${view.back.label}</a></p>`,
  });
}
