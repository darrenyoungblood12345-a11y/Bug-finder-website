import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Services } from '../../compose.ts';
import { AccountNotConfirmedError, AppError, NotInvitedError, ValidationError } from '../../core/errors.ts';
import { CsrfError, cookieSecure, formField, getAuth, newRequestToken, pageContext, requirePost, safeEqual, sendHtml } from '../context.ts';
import { renderSignIn } from '../views/basic.ts';

const SIGNIN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function signInCookieName(services: Services): string {
  return cookieSecure(services) ? '__Host-bf_signin_csrf' : 'bf_signin_csrf';
}

function cookieOf(request: FastifyRequest, name: string): string | undefined {
  return (request.cookies as Record<string, string | undefined> | undefined)?.[name];
}

/** The pre-sign-in form token: double-submit, kept in an HttpOnly SameSite=Strict cookie. */
function ensureSignInToken(services: Services, request: FastifyRequest, reply: FastifyReply): string {
  const name = signInCookieName(services);
  const existing = cookieOf(request, name);
  if (existing && SIGNIN_TOKEN_PATTERN.test(existing)) return existing;
  const token = newRequestToken();
  reply.setCookie(name, token, { httpOnly: true, sameSite: 'strict', secure: cookieSecure(services), path: '/', maxAge: 60 * 60 * 2 });
  return token;
}

export function renderSignInPage(services: Services, request: FastifyRequest, reply: FastifyReply, message: string | null, status = 200): FastifyReply {
  const fixture = services.config.mode === 'fixture';
  const signInToken = fixture ? ensureSignInToken(services, request, reply) : null;
  const ctx = { ...pageContext(services, request), user: null, csrfToken: null };
  return sendHtml(reply, renderSignIn(ctx, { fixtureUsers: services.auth.listFixtureUsers(), signInToken, message }), status);
}

function stateCookieName(services: Services): string | null {
  try {
    return services.auth.beginGitHubLogin().stateCookie.name;
  } catch {
    return null;
  }
}

export function registerAuthRoutes(app: FastifyInstance, services: Services): void {
  app.get('/', async (request, reply) => {
    if (getAuth(services, request)) return reply.redirect('/projects', 303);
    return renderSignInPage(services, request, reply, null);
  });

  app.post('/auth/fixture', async (request, reply) => {
    const cookie = cookieOf(request, signInCookieName(services));
    const submitted = formField(request.body, '_csrf');
    if (typeof cookie !== 'string' || typeof submitted !== 'string' || !SIGNIN_TOKEN_PATTERN.test(cookie) || !safeEqual(cookie, submitted)) {
      throw new CsrfError();
    }
    const login = formField(request.body, 'login');
    if (typeof login !== 'string') throw new ValidationError('Choose a demo user');
    const user = services.auth.loginFixtureUser(login);
    services.auth.destroySession(cookieOf(request, services.auth.cookieName));
    const { cookieValue } = services.auth.createSession(user.id);
    reply.setCookie(services.auth.cookieName, cookieValue, services.auth.cookieOptions());
    return reply.redirect('/projects', 303);
  });

  app.get('/auth/github', async (request, reply) => {
    if (services.config.mode !== 'live') return reply.redirect('/', 303);
    const { redirectUrl, stateCookie } = services.auth.beginGitHubLogin();
    reply.setCookie(stateCookie.name, stateCookie.value, { httpOnly: true, sameSite: 'lax', secure: cookieSecure(services), path: '/', maxAge: stateCookie.maxAge });
    return reply.redirect(redirectUrl, 302);
  });

  app.get('/auth/github/callback', async (request, reply) => {
    if (services.config.mode !== 'live') return reply.redirect('/', 303);
    const name = stateCookieName(services);
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (name) reply.clearCookie(name, { path: '/', secure: cookieSecure(services), httpOnly: true, sameSite: 'lax' });
    try {
      const user = await services.auth.completeGitHubLogin({ code: query['code'], state: query['state'], stateCookieValue: name ? cookieOf(request, name) : undefined });
      services.auth.destroySession(cookieOf(request, services.auth.cookieName));
      const { cookieValue } = services.auth.createSession(user.id);
      reply.setCookie(services.auth.cookieName, cookieValue, services.auth.cookieOptions());
      return reply.redirect('/projects', 303);
    } catch (err) {
      const message = err instanceof AppError ? err.message : 'Sign-in with GitHub failed. Please try again.';
      if (!(err instanceof AppError)) services.logger.warn(`web: GitHub sign-in failed: ${err instanceof Error ? err.name : 'unknown error'}`);
      return renderSignInPage(services, request, reply, message, err instanceof NotInvitedError || err instanceof AccountNotConfirmedError ? 403 : 400);
    }
  });

  app.post('/auth/logout', async (request, reply) => {
    if (!getAuth(services, request)) return reply.redirect('/', 303);
    requirePost(services, request);
    services.auth.destroySession(cookieOf(request, services.auth.cookieName));
    reply.clearCookie(services.auth.cookieName, { path: '/', secure: cookieSecure(services), httpOnly: true, sameSite: 'lax' });
    return reply.redirect('/', 303);
  });
}
