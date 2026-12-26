import { LAB_ROUTES, READABLE_ADDED_FIELDS, RESULT_FIELDS_HEADER, jobAcceptedSchema, jobStatusSchema, labErrorSchema, labHealthSchema, labModelsSchema } from './contract.ts';
import type { JobAcceptedV1, JobRequestV1, JobStatusV1, LabHealthV1, LabModelsV1 } from './contract.ts';
import { LabContractError } from './ports.ts';
import type { LabEngine } from './ports.ts';
import type { LabAdapter } from '../core/ports.ts';
import { LabRejectedError, LabUnavailableError } from '../core/errors.ts';

type HealthResult = { online: true; health: LabHealthV1 } | { online: false; detail: string };

/** Largest response body the website will read from the lab. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Same shape the lab gives job ids; anything else is never sent. */
const JOB_ID_PATTERN = /^job_[0-9a-z]{8,40}$/;

class ResponseTooLarge extends Error {}

/** Reads the body as bytes, stopping as soon as it passes `max`. */
async function readCapped(response: Response, max: number): Promise<string> {
  const body = response.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new ResponseTooLarge();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

function invalidResponse(what: string): LabRejectedError {
  return new LabRejectedError('invalid_response', `The lab returned an invalid ${what}.`);
}

export function createInProcessLabAdapter(engine: LabEngine): LabAdapter {
  function call<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof LabContractError) {
        // Not started or stopping: the HTTP path sees this as a 500, i.e. the lab is offline.
        if (err.code === 'internal') throw new LabUnavailableError(err.message);
        throw new LabRejectedError(err.code, err.message);
      }
      throw new LabUnavailableError('The in-process lab failed', { cause: err });
    }
  }

  return {
    async health(): Promise<HealthResult> {
      try {
        const parsed = labHealthSchema.safeParse(engine.health());
        if (!parsed.success) return { online: false, detail: 'The lab returned an invalid health report.' };
        return { online: true, health: parsed.data };
      } catch {
        return { online: false, detail: 'The in-process lab failed.' };
      }
    },

    async models(): Promise<LabModelsV1 | null> {
      try {
        return labModelsSchema.safeParse(await engine.models()).data ?? null;
      } catch {
        return null;
      }
    },

    async submit(request: JobRequestV1): Promise<JobAcceptedV1> {
      const accepted = call(() => engine.submit(structuredClone(request)));
      const parsed = jobAcceptedSchema.safeParse(accepted);
      if (!parsed.success) throw invalidResponse('job acceptance');
      return parsed.data;
    },

    status: async (jobId) => read(jobId, call(() => engine.status(jobId))),
    cancel: async (jobId) => read(jobId, call(() => engine.cancel(jobId))),
  };

  function read(jobId: string, status: JobStatusV1 | null): JobStatusV1 | null {
    if (status === null) return null;
    const parsed = jobStatusSchema.safeParse(status);
    if (!parsed.success || parsed.data.job_id !== jobId) throw invalidResponse('job status');
    return parsed.data;
  }
}

export interface HttpLabAdapterOptions {
  baseUrl: string;
  sharedSecret: string;
  timeoutMs: number;
  fetch?: typeof fetch;
}

interface LabResponse {
  status: number;
  /** undefined when the body was not JSON. */
  body: unknown;
}

export function createHttpLabAdapter(options: HttpLabAdapterOptions): LabAdapter {
  const doFetch = options.fetch ?? fetch;
  const base = new URL(options.baseUrl);
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('lab base URL must be http or https');
  const basePath = base.pathname.replace(/\/+$/, '');

  function urlFor(route: string): string {
    const url = new URL(base.toString());
    url.pathname = `${basePath}${route}`;
    url.search = '';
    url.hash = '';
    return url.toString();
  }

  async function request(method: 'GET' | 'POST', route: string, body?: unknown): Promise<LabResponse> {
    let response: Response;
    try {
      response = await doFetch(urlFor(route), {
        method,
        headers: {
          authorization: `Bearer ${options.sharedSecret}`,
          accept: 'application/json',
          // The worker leaves out added fields a website has not said it can read.
          [RESULT_FIELDS_HEADER]: READABLE_ADDED_FIELDS,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new LabUnavailableError(timedOut ? 'The lab did not answer in time.' : 'The lab could not be reached.');
    }

    if (response.status >= 500) {
      await response.body?.cancel().catch(() => {});
      throw new LabUnavailableError(`The lab answered with status ${response.status}.`);
    }

    let text: string;
    try {
      const length = Number(response.headers.get('content-length') ?? '0');
      if (length > MAX_RESPONSE_BYTES) {
        await response.body?.cancel().catch(() => {});
        throw invalidResponse('response (too large)');
      }
      text = await readCapped(response, MAX_RESPONSE_BYTES);
    } catch (err) {
      if (err instanceof LabRejectedError) throw err;
      if (err instanceof ResponseTooLarge) throw invalidResponse('response (too large)');
      throw new LabUnavailableError('The lab connection failed while reading its answer.');
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(text);
    } catch {
      parsedBody = undefined;
    }
    return { status: response.status, body: parsedBody };
  }

  function rejectionFor(res: LabResponse): LabRejectedError {
    const parsed = labErrorSchema.safeParse(res.body);
    if (parsed.success) return new LabRejectedError(parsed.data.error.code, parsed.data.error.message);
    return new LabRejectedError('invalid_response', `The lab answered with status ${res.status} and no valid error body.`);
  }

  /** Null when the worker does not know the job, or (for a cancellation) not the route. */
  async function jobStatus(method: 'GET' | 'POST', route: string, jobId: string): Promise<JobStatusV1 | null> {
    const res = await request(method, route);
    if (res.status === 404) {
      const parsed = labErrorSchema.safeParse(res.body);
      if (parsed.success && parsed.data.error.code === 'not_found') return null;
      throw rejectionFor(res);
    }
    if (res.status !== 200) throw rejectionFor(res);
    const parsed = jobStatusSchema.safeParse(res.body);
    if (!parsed.success || parsed.data.job_id !== jobId) throw invalidResponse('job status');
    return parsed.data;
  }

  return {
    async health(): Promise<HealthResult> {
      try {
        const res = await request('GET', LAB_ROUTES.health);
        if (res.status !== 200) {
          const err = rejectionFor(res);
          return { online: false, detail: `The lab refused the health check (${err.labCode}).` };
        }
        const parsed = labHealthSchema.safeParse(res.body);
        if (!parsed.success) return { online: false, detail: 'The lab returned an invalid health report.' };
        return { online: true, health: parsed.data };
      } catch (err) {
        if (err instanceof LabUnavailableError) return { online: false, detail: err.message };
        if (err instanceof LabRejectedError) return { online: false, detail: err.message };
        return { online: false, detail: 'The lab health check failed.' };
      }
    },

    async models(): Promise<LabModelsV1 | null> {
      try {
        const res = await request('GET', LAB_ROUTES.models);
        return res.status === 200 ? (labModelsSchema.safeParse(res.body).data ?? null) : null;
      } catch {
        return null;
      }
    },

    async submit(job: JobRequestV1): Promise<JobAcceptedV1> {
      const res = await request('POST', LAB_ROUTES.jobs, job);
      if (res.status !== 200 && res.status !== 202) throw rejectionFor(res);
      const parsed = jobAcceptedSchema.safeParse(res.body);
      if (!parsed.success) throw invalidResponse('job acceptance');
      if (parsed.data.duplicate !== (res.status === 200)) throw invalidResponse('job acceptance');
      return parsed.data;
    },

    async status(jobId: string): Promise<JobStatusV1 | null> {
      return JOB_ID_PATTERN.test(jobId) ? jobStatus('GET', LAB_ROUTES.job(jobId), jobId) : null;
    },

    async cancel(jobId: string): Promise<JobStatusV1 | null> {
      return JOB_ID_PATTERN.test(jobId) ? jobStatus('POST', LAB_ROUTES.cancel(jobId), jobId) : null;
    },
  };
}
