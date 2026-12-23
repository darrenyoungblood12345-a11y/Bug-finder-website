import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Services } from '../compose.ts';
import { AppError, AuthRequiredError, NotFoundError, ValidationError } from '../core/errors.ts';
import { isId } from '../core/ids.ts';
import type { IdPrefix } from '../core/ids.ts';
import type { AuthenticatedRequest } from '../core/ports.ts';
import type { PageContext } from './layout.ts';

export class CsrfError extends AppError {
  constructor() {
    super('csrf_failed', 'The form has expired or did not come from this site. Reload the page and try again.');
  }
}

const authCache = new WeakMap<FastifyRequest, AuthenticatedRequest | null>();

export function isApiRequest(request: FastifyRequest): boolean {
  return request.url === '/api' || request.url.startsWith('/api/');
}

export function getAuth(services: Services, request: FastifyRequest): AuthenticatedRequest | null {
  if (authCache.has(request)) return authCache.get(request) ?? null;
  const cookies = (request.cookies ?? {}) as Record<string, string | undefined>;
  const auth = services.auth.authenticate(cookies[services.auth.cookieName]);
  authCache.set(request, auth);
  return auth;
}

/**
 * The signed-in user of a request. Every page and every API answer about their records starts here,
 * so this is where findings that are not in line with the evidence on record yet are brought
 * there: none is shown with a status nothing on record supports. There is hardly ever one.
 */
export function requireAuth(services: Services, request: FastifyRequest): AuthenticatedRequest {
  const auth = getAuth(services, request);
  if (!auth) throw new AuthRequiredError();
  services.reviews.settleFindings?.({ userId: auth.user.id });
  return auth;
}

function submittedCsrf(request: FastifyRequest): unknown {
  const header = request.headers['x-csrf-token'];
  if (typeof header === 'string' && header) return header;
  const body = request.body;
  if (body && typeof body === 'object' && !Array.isArray(body)) return (body as Record<string, unknown>)['_csrf'];
  return undefined;
}

/** Every state-changing request carries the session's CSRF token. */
export function requireCsrf(services: Services, request: FastifyRequest, auth: AuthenticatedRequest): void {
  if (!services.auth.verifyCsrf(auth.session, submittedCsrf(request))) throw new CsrfError();
}

/** Signed in and carrying the session's CSRF token. */
export function requirePost(services: Services, request: FastifyRequest): AuthenticatedRequest {
  const auth = requireAuth(services, request);
  requireCsrf(services, request, auth);
  return auth;
}

export function pageContext(services: Services, request: FastifyRequest): PageContext {
  const auth = getAuth(services, request);
  return { mode: services.config.mode, user: auth?.user ?? null, csrfToken: auth?.session.csrfToken ?? null };
}

export function sendHtml(reply: FastifyReply, markup: string, status = 200): FastifyReply {
  return reply.code(status).type('text/html; charset=utf-8').send(markup);
}

/** A malformed id behaves like an id that does not exist. */
export function idParam(value: unknown, prefix: IdPrefix): string {
  if (!isId(value, prefix)) throw new NotFoundError();
  return value;
}

export function formField(body: unknown, name: string): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  return (body as Record<string, unknown>)[name];
}

export function textField(body: unknown, name: string, what: string): string {
  const value = formField(body, name);
  if (typeof value !== 'string') throw new ValidationError(`${what} is missing`);
  return value;
}

export function newRequestToken(): string {
  return randomBytes(32).toString('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function cookieSecure(services: Services): boolean {
  return services.auth.cookieOptions().secure;
}
