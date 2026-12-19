import type { Mode, User } from '../core/types.ts';
import { html } from './html.ts';
import type { HtmlValue, SafeHtml } from './html.ts';

export const FIXTURE_BANNER = 'Fixture mode: built-in demo users, repositories and lab. Nothing here is a live result.';

export interface PageContext {
  mode: Mode;
  user: User | null;
  csrfToken: string | null;
}

export interface PageOptions {
  title: string;
  body: HtmlValue;
  /** Seconds; adds a meta refresh while a run is active. */
  refreshSeconds?: number;
}

export function csrfField(ctx: PageContext): SafeHtml {
  return html`<input type="hidden" name="_csrf" value="${ctx.csrfToken ?? ''}">`;
}

export function notice(kind: 'info' | 'warning' | 'error', message: HtmlValue): SafeHtml {
  return html`<div class="notice notice--${kind}" role="${kind === 'info' ? 'status' : 'alert'}">${message}</div>`;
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
</head>
<body>
<header class="site-header">
  <a class="site-header__brand" href="/">Bug Finder</a>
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
