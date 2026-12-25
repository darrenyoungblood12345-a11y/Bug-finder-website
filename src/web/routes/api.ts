import type { FastifyInstance, FastifyRequest } from 'fastify';
import { observationReliability, resultReliability } from '../../reviews/reliability.ts';
import { shownEvidence } from '../../reviews/shown-evidence.ts';
import type { Services } from '../../compose.ts';
import { NotFoundError, ValidationError } from '../../core/errors.ts';
import { isId } from '../../core/ids.ts';
import type { StartReviewInput } from '../../core/ports.ts';
import type { EvidenceRecord } from '../../core/types.ts';
import { CsrfError, idParam, requireAuth } from '../context.ts';
import { findingEventWarnings, ownedProject, runsCursor } from './pages.ts';
import { AMBIGUOUS_RESULT_NOTE, dispositionOf, resolverOf, weakResultForEvent, WEAK_RESULT_NOTE } from '../../reviews/disposition.ts';
import { UNCONFIRMED_SESSION_WARNING } from '../../reviews/reliability.ts';
import { eventInvalidated } from '../labels.ts';

function params(request: FastifyRequest): Record<string, string | undefined> {
  return (request.params ?? {}) as Record<string, string | undefined>;
}

function withShownEvidence<T extends { evidence: EvidenceRecord[] }>(observation: T): T {
  return { ...observation, evidence: observation.evidence.map(shownEvidence) };
}

export function registerApiRoutes(app: FastifyInstance, services: Services): void {
  const { store } = services;

  app.get('/healthz', async () => ({ ok: true, mode: services.config.mode }));

  app.get('/api/v1/projects', async (request) => {
    const { user } = requireAuth(services, request);
    return { projects: store.listProjects(user.id, services.config.mode) };
  });

  app.get('/api/v1/projects/:projectId', async (request) => {
    const { user } = requireAuth(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const query = (request.query ?? {}) as Record<string, unknown>;
    const rawLimit = query['runs_limit'];
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      if (typeof rawLimit !== 'string' || !/^[0-9]{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 200) {
        throw new ValidationError('runs_limit must be a number from 1 to 200');
      }
      limit = Number(rawLimit);
    }
    // `runs` is one page, newest first; `nextRunsBefore` (when not null) is the `runs_before` of the next page.
    const page = store.listRunsPage(user.id, project.id, { limit, before: runsCursor(request.query) });
    return { project, runs: page.runs, nextRunsBefore: page.nextBefore, findings: store.listFindings(user.id, project.id) };
  });

  app.get('/api/v1/runs/:runId', async (request) => {
    const { user } = requireAuth(services, request);
    const report = store.getRunReport(user.id, idParam(params(request)['runId'], 'run'));
    if (!report || report.run.mode !== services.config.mode) throw new NotFoundError();
    return { ...report, checks: report.checks.map((result) => ({ ...result, ...resultReliability(result), observations: result.observations.map((observation) => withShownEvidence(observationReliability(result, observation))) })) };
  });

  app.post('/api/v1/runs/:runId/cancel', async (request) => {
    const auth = requireAuth(services, request);
    if (!services.auth.verifyCsrf(auth.session, request.headers['x-csrf-token'])) throw new CsrfError();
    const run = await services.reviews.cancelReview(auth.user.id, idParam(params(request)['runId'], 'run'));
    if (!run) throw new NotFoundError();
    // `state` says whether it is over: the lab may still be stopping it.
    return { run };
  });

  app.get('/api/v1/findings/:findingId', async (request) => {
    const { user } = requireAuth(services, request);
    const finding = store.getFinding(user.id, idParam(params(request)['findingId'], 'fnd'));
    if (!finding) throw new NotFoundError();
    ownedProject(services, user.id, finding.finding.projectId);
    const warnings = findingEventWarnings(store, user.id, finding);
    const resolver = resolverOf(finding);
    const weak = resolver ? weakResultForEvent(finding, store.getRunReport(user.id, resolver), dispositionOf(finding, resolver)?.event ?? null) : null;
    const reliabilityWarning = weak === 'session' ? `${WEAK_RESULT_NOTE} ${UNCONFIRMED_SESSION_WARNING}` : weak === 'ambiguous' ? AMBIGUOUS_RESULT_NOTE : weak ? WEAK_RESULT_NOTE : null;
    return { ...finding, reliabilityWarning, events: finding.events.map((event) => ({ ...event, invalidated: eventInvalidated(event, finding.events), reliabilityWarning: warnings.get(event.id) ?? null })) };
  });

  app.get('/api/v1/evidence/:evidenceId', async (request) => {
    const { user } = requireAuth(services, request);
    const evidence = store.getEvidence(user.id, idParam(params(request)['evidenceId'], 'evd'));
    if (!evidence) throw new NotFoundError();
    return { evidence: shownEvidence(evidence) };
  });

  app.get('/api/v1/projects/:projectId/compare', async (request) => {
    const { user } = requireAuth(services, request);
    const project = ownedProject(services, user.id, params(request)['projectId']);
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (!isId(query['base'], 'run') || !isId(query['head'], 'run')) throw new ValidationError('base and head must be run ids');
    const comparison = services.reviews.compareRuns(user.id, query['base'], query['head']);
    if (!comparison || comparison.base.projectId !== project.id) throw new NotFoundError();
    return { ...comparison, checks: comparison.checks.map((check) => ({ ...check, observations: check.observations.map((o) => ({ ...o, base: o.base && withShownEvidence(o.base), head: o.head && withShownEvidence(o.head) })) })) };
  });

  app.post('/api/v1/projects/:projectId/reviews', async (request, reply) => {
    const auth = requireAuth(services, request);
    if (!services.auth.verifyCsrf(auth.session, request.headers['x-csrf-token'])) throw new CsrfError();
    const project = ownedProject(services, auth.user.id, params(request)['projectId']);
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('The body must be a JSON object');
    const input = body as Partial<StartReviewInput>;
    // 201 only for the request that created the run; a replay, also one racing it, gets 200.
    const { run, created } = await services.reviews.startReview(auth.user, project.id, {
      commitSha: input.commitSha as string,
      checks: input.checks as StartReviewInput['checks'],
      requestToken: input.requestToken as string,
    });
    return reply.code(created ? 201 : 200).send({ run });
  });
}
