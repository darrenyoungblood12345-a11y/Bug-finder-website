import { html } from '../html.ts';
import { layout, notice } from '../layout.ts';
import type { PageContext } from '../layout.ts';

export interface SignInView {
  fixtureUsers: Array<{ login: string; displayName: string }>;
  /** Double-submit token for the fixture sign-in form. */
  signInToken: string | null;
  message: string | null;
}

export function renderSignIn(ctx: PageContext, view: SignInView): string {
  const intro = html`<p class="lead">Collide runs approved security checks against a chosen commit of your repository, shows what each check expected and observed, and tells you whether a later commit really fixed it.</p>`;
  let action;
  if (ctx.mode === 'fixture') {
    action = html`<h2>Choose a demo user</h2>
      <ul class="plain-list">
        ${view.fixtureUsers.map(
          (u) => html`<li><form method="post" action="/auth/fixture" class="inline-form">
            <input type="hidden" name="_csrf" value="${view.signInToken ?? ''}">
            <input type="hidden" name="login" value="${u.login}">
            <button type="submit" class="button">Sign in as ${u.displayName}</button>
          </form></li>`,
        )}
      </ul>`;
  } else {
    action = html`<p><a class="button" href="/auth/github">Sign in with GitHub</a></p>
      <p class="muted">Signing in only identifies you. Repository access is granted separately, by installing the GitHub App on the repositories you choose.</p>`;
  }
  return layout(ctx, {
    title: 'Sign in',
    body: html`<section class="card sign-in">
      <p class="sign-in__eyebrow">Change trace</p>
      <h1>Sign in to Collide</h1>
      ${intro}
      ${view.message ? notice('error', view.message) : ''}
      ${action}
    </section>`,
  });
}

export function renderNotFound(ctx: PageContext): string {
  return layout(ctx, {
    title: 'Not found',
    body: html`<section class="card"><h1>Not found</h1><p>There is nothing here, or it is not yours to see.</p><p><a href="/">Back to the start</a></p></section>`,
  });
}

export function renderError(ctx: PageContext, status: number, message: string): string {
  const heading = status >= 500 ? 'Something went wrong' : 'That did not work';
  return layout(ctx, {
    title: heading,
    body: html`<section class="card"><h1>${heading}</h1><p>${message}</p><p><a href="/">Back to the start</a></p></section>`,
  });
}
