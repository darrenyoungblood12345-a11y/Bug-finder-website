import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { LAB_ROUTES } from './contract.ts';
import type { LabErrorBody, LabErrorCode } from './contract.ts';
import { LabContractError } from './ports.ts';
import type { LabEngine } from './ports.ts';

export interface WorkerServerOptions {
  engine: LabEngine;
  sharedSecret: string;
  logger?: boolean;
}

const BODY_LIMIT = 64 * 1024;

const CONTRACT_ERROR_STATUS: Record<LabErrorCode, number> = {
  invalid_request: 400,
  unsupported_contract_version: 400,
  check_not_allowed: 400,
  mode_not_supported: 400,
  idempotency_conflict: 409,
  unauthorized: 401,
  not_found: 404,
  internal: 500,
};

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function errorBody(code: LabErrorCode, message: string): LabErrorBody {
  return { error: { code, message: message.slice(0, 1000) } };
}

function sendError(reply: FastifyReply, status: number, code: LabErrorCode, message: string): FastifyReply {
  return reply.code(status).type('application/json').send(errorBody(code, message));
}

export function createWorkerServer(options: WorkerServerOptions): FastifyInstance {
  const { engine } = options;
  const expected = digest(`Bearer ${options.sharedSecret}`);

  const app = Fastify({
    bodyLimit: BODY_LIMIT,
    logger: options.logger ? { redact: ['req.headers.authorization', 'req.headers.cookie'] } : false,
    return503OnClosing: true,
  });

  app.addHook('onRequest', async (request, reply) => {
    const header = request.headers.authorization;
    const given = digest(typeof header === 'string' ? header : '');
    if (!timingSafeEqual(given, expected)) {
      return sendError(reply, 401, 'unauthorized', 'A valid bearer token is required.');
    }
  });

  app.setNotFoundHandler((_request, reply) => sendError(reply, 404, 'not_found', 'No such route.'));

  app.setErrorHandler((error: { statusCode?: number; code?: string }, request, reply) => {
    const status = typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (status === 413) return sendError(reply, 413, 'invalid_request', `Request body is larger than ${BODY_LIMIT} bytes.`);
    if (status >= 400 && status < 500) return sendError(reply, status, 'invalid_request', 'Request could not be read as JSON.');
    request.log.error({ code: error.code }, 'lab worker request failed');
    return sendError(reply, 500, 'internal', 'Internal error.');
  });

  app.get(LAB_ROUTES.health, async () => engine.health());

  app.post(LAB_ROUTES.jobs, async (request, reply) => {
    try {
      const accepted = engine.submit(request.body);
      return reply.code(accepted.duplicate ? 200 : 202).send(accepted);
    } catch (err) {
      if (err instanceof LabContractError) {
        return sendError(reply, CONTRACT_ERROR_STATUS[err.code] ?? 500, err.code, err.message);
      }
      request.log.error('lab worker could not accept a job');
      return sendError(reply, 500, 'internal', 'Internal error.');
    }
  });

  app.get<{ Params: { job_id: string } }>(`${LAB_ROUTES.jobs}/:job_id`, async (request, reply) => {
    const status = engine.status(request.params.job_id);
    if (!status) return sendError(reply, 404, 'not_found', 'No such job.');
    return status;
  });

  return app;
}
