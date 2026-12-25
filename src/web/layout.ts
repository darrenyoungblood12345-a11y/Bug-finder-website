import type { Mode, User } from '../core/types.ts';
import { html } from './html.ts';
import type { HtmlValue, SafeHtml } from './html.ts';

export const FIXTURE_BANNER = 'Fixture mode: built-in demo users, repositories and lab. Nothing here is a live result.';

export interface PageContext {
  mode: Mode;
  user: User | null;
  csrfToken: string | null;
}

/** The parts of the site the header links to. */
export type Section = 'projects' | 'agent' | 'stats';

export interface PageOptions {
  title: string;
  /** The section this page belongs to, marked in the navigation. Left out on pages that belong to none, such as errors. */
  section?: Section;
  body: HtmlValue;
  /** Seconds; adds a meta refresh while a run is active. */
  refreshSeconds?: number;
  /** Files in public/ that only this page needs. */
  scripts?: string[];
}

export function csrfField(ctx: PageContext): SafeHtml {
  return html`<input type="hidden" name="_csrf" value="${ctx.csrfToken ?? ''}">`;
}

/** `what` names the review where a page lists several, for people who hear the button and do not see its row. */
export function cancelReviewForm(ctx: PageContext, runId: string, what?: string): SafeHtml {
  return html`<form method="post" action="/runs/${runId}/cancel" class="inline-form" data-waiting="Cancelling">${csrfField(ctx)}<button type="submit" class="button"${what === undefined ? '' : html` aria-label="Cancel the review of ${what}"`}>Cancel review</button></form>`;
}

export function notice(kind: 'info' | 'warning' | 'error', message: HtmlValue): SafeHtml {
  return html`<div class="notice notice--${kind}" role="${kind === 'info' ? 'status' : 'alert'}">${message}</div>`;
}

const SECTIONS: Array<{ id: Section; href: string; label: string }> = [
  { id: 'projects', href: '/projects', label: 'Projects' },
  { id: 'agent', href: '/agent', label: 'Personal agent' },
  { id: 'stats', href: '/stats', label: 'Stats' },
];

function navigation(current: Section | undefined): SafeHtml {
  return html`<nav class="site-nav" aria-label="Main">
    ${SECTIONS.map((s) =>
      s.id === current
        ? html`<a class="site-nav__link site-nav__link--current" href="${s.href}" aria-current="page">${s.label}</a>`
        : html`<a class="site-nav__link" href="${s.href}">${s.label}</a>`,
    )}
  </nav>`;
}

export function layout(ctx: PageContext, page: PageOptions): string {
  const account = ctx.user
    ? html`<div class="site-header__account">
        <span class="site-header__user">Signed in as ${ctx.user.displayName} (${ctx.user.login})</span>
        <form method="post" action="/auth/logout" class="inline-form">${csrfField(ctx)}<button type="submit" class="button button--link">Sign out</button></form>
      </div>`
    : '';
  const banner = ctx.mode === 'fixture' ? html`<div class="banner banner--fixture" role="note">${FIXTURE_BANNER}</div>` : '';
  const refresh = page.refreshSeconds ? html`<meta http-equiv="refresh" content="${page.refreshSeconds}">` : '';
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh}
<title>${page.title} - Bug Finder</title>
<link rel="stylesheet" href="/static/style.css">
<script src="/static/waiting.js" defer></script>${(page.scripts ?? []).map((name) => html`
<script src="/static/${name}" defer></script>`)}
</head>
<body>
<header class="site-header">
  <a class="site-header__brand" href="/">Bug Finder</a>
  ${ctx.user ? navigation(page.section) : ''}
  ${account}
</header>
${banner}
<main class="site-main">
${page.body}
</main>
<footer class="site-footer">Bug Finder shows what a check observed on a commit, and whether a fix changed it.</footer>
</body>
</html>
`.value;
}
