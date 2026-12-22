import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyFormbody from '@fastify/formbody';
import fastifyStatic from '@fastify/static';
import type { Services } from '../compose.ts';
import { handleError, sendNotFound } from './errors.ts';
import { registerApiRoutes } from './routes/api.ts';
import { registerAuthRoutes } from './routes/auth.ts';
import { registerPageRoutes } from './routes/pages.ts';

export const PUBLIC_DIR = fileURLToPath(new URL('../../public/', import.meta.url));

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

export function buildApp(services: Services, options: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: false,
    // Requests the router itself refuses (a malformed URL, an over-long path parameter) never
    // reach the hooks or the error handler below, so they get the same headers here and a
    // fixed body that does not repeat the URL.
    frameworkErrors: (error, _request, reply) => {
      const status = typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 400;
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) reply.header(name, value);
      reply.header('cache-control', 'no-store');
      return (reply as FastifyReply).code(status).type('text/plain; charset=utf-8').send('The request could not be read.');
    },
  });

  app.register(fastifyCookie);
  app.register(fastifyFormbody);
  app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: '/static/', index: false, list: false, dotfiles: 'deny' });

  app.addHook('onSend', async (request, reply, payload) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) reply.header(name, value);
    if (!request.url.startsWith('/static/') || reply.statusCode >= 400) reply.header('cache-control', 'no-store');
    return payload;
  });

  app.setErrorHandler((error, request, reply) => handleError(services, error, request, reply));
  app.setNotFoundHandler((request, reply) => sendNotFound(services, request, reply));

  app.after(() => {
    registerAuthRoutes(app, services);
    registerPageRoutes(app, services);
    registerApiRoutes(app, services);
  });

  return app;
}
