import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Services } from '../compose.ts';
import {
  AccessRevokedError,
  AppError,
  AuthRequiredError,
  GitHubAccessInconclusiveError,
  GitHubAuthRequiredError,
  InferenceUnavailableError,
  LabRejectedError,
  LabUnavailableError,
  NotFoundError,
  RepoNotApprovedError,
  ReviewLimitError,
  ValidationError,
} from '../core/errors.ts';
import { CsrfError, isApiRequest, pageContext, sendHtml } from './context.ts';
import { renderError, renderNotFound } from './views/basic.ts';

const NOT_FOUND_MESSAGE = 'Not found';
/** The code the GitHub adapter uses for an outage (see src/github/client.ts). */
export const GITHUB_UNAVAILABLE = 'github_unavailable';
export const GITHUB_UNAVAILABLE_MESSAGE = 'GitHub could not be reached, so nothing was started or changed. Try again shortly.';

interface Mapped {
  status: number;
  code: string;
  message: string;
}

function mapError(error: unknown): Mapped | null {
  if (error instanceof NotFoundError) return { status: 404, code: 'not_found', message: NOT_FOUND_MESSAGE };
  if (error instanceof ValidationError) return { status: 400, code: error.code, message: error.message };
  if (error instanceof CsrfError) return { status: 403, code: error.code, message: error.message };
  if (error instanceof GitHubAuthRequiredError) return { status: 401, code: error.code, message: 'Your GitHub sign-in has expired or was revoked. Sign in with GitHub again.' };
  if (error instanceof AccessRevokedError) return { status: 409, code: error.code, message: 'Access to this repository was revoked. Reconnect the repository through the GitHub App, then recheck access.' };
  if (error instanceof RepoNotApprovedError) return { status: 403, code: error.code, message: "This repository is not on the operator's approved list." };
  if (error instanceof ReviewLimitError) return { status: 429, code: error.code, message: error.message };
  if (error instanceof LabUnavailableError) return { status: 503, code: error.code, message: 'The lab is offline. Nothing was recorded as a run.' };
  if (error instanceof LabRejectedError) return { status: 502, code: error.code, message: `The lab refused the job (${error.labCode}), so the review did not run. It is recorded as incomplete.` };
  if (error instanceof InferenceUnavailableError) return { status: 503, code: error.code, message: 'The local model is unavailable. Reports are unaffected.' };
  // Same code as an outage (nothing is recorded), but retrying will not help, so its own reason is shown.
  if (error instanceof GitHubAccessInconclusiveError) return { status: 502, code: error.code, message: error.message };
  if (error instanceof AppError && error.code === GITHUB_UNAVAILABLE) return { status: 502, code: error.code, message: GITHUB_UNAVAILABLE_MESSAGE };
  if (error instanceof AppError) return null;
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return { status, code: status === 404 ? 'not_found' : 'bad_request', message: status === 404 ? NOT_FOUND_MESSAGE : 'The request could not be read.' };
  }
  return null;
}

export function sendNotFound(services: Services, request: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (isApiRequest(request)) return reply.code(404).send({ error: { code: 'not_found', message: NOT_FOUND_MESSAGE } });
  return sendHtml(reply, renderNotFound(pageContext(services, request)), 404);
}

export function handleError(services: Services, error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
  const api = isApiRequest(request);
  if (error instanceof AuthRequiredError) {
    if (api) return reply.code(401).send({ error: { code: 'auth_required', message: 'Sign in first.' } });
    return reply.redirect('/', 303);
  }
  const mapped = mapError(error);
  if (mapped?.status === 404) return sendNotFound(services, request, reply);
  if (mapped) {
    if (api) return reply.code(mapped.status).send({ error: { code: mapped.code, message: mapped.message } });
    return sendHtml(reply, renderError(pageContext(services, request), mapped.status, mapped.message), mapped.status);
  }
  const label = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
  services.logger.error(`web: ${request.method} ${request.routeOptions.url ?? 'unknown route'} failed: ${label}`);
  if (api) return reply.code(500).send({ error: { code: 'internal', message: 'Something went wrong.' } });
  return sendHtml(reply, renderError(pageContext(services, request), 500, 'Something went wrong on our side. Please try again later.'), 500);
}
