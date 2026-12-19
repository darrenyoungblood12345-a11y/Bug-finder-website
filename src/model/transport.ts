import http from 'node:http';
import https from 'node:https';

/**
 * The HTTP transport for requests to the local model.
 *
 * Node's built-in `fetch` gives up when the response headers have not arrived within 300 seconds,
 * and again when the body pauses for 300 seconds, whatever signal the caller passes. A model
 * server sends nothing while it reads a long prompt and, without streaming, nothing until the
 * whole reply is written, so a large review can take longer than that. This transport has no
 * deadline of its own: only the caller's signal ends a request early.
 *
 * It covers what the model client uses: an absolute http(s) URL, a method, headers, a string
 * body and a signal. The reply is read to its end before the promise resolves. A redirect is
 * never followed, so a prompt is only ever sent to the address it was meant for.
 */

const KEEP_ALIVE_PROBE_MS = 30_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NO_BODY_STATUSES = new Set([204, 205, 304]);

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

function toHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) headers.append(name, item);
    }
  }
  return headers;
}

function toResponse(res: http.IncomingMessage, body: Buffer): Response {
  const status = res.statusCode ?? 0;
  return new Response(NO_BODY_STATUSES.has(status) ? null : body, {
    status,
    statusText: res.statusMessage ?? '',
    headers: toHeaders(res.headers),
  });
}

export const modelFetch: typeof fetch = (input, init = {}) =>
  new Promise<Response>((resolve, reject) => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) return reject(abortReason(signal));

    let url: URL;
    try {
      url = new URL(String(input));
    } catch {
      return reject(new TypeError('The model address is not a valid URL'));
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return reject(new TypeError('The model address must be http or https'));
    if (init.body != null && typeof init.body !== 'string') return reject(new TypeError('The request body must be a string'));

    // A failure is reported as the signal's own reason when the signal caused it, as fetch does.
    const fail = (error: unknown) => reject(signal?.aborted ? abortReason(signal) : error);

    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers)),
      // One connection per request, with no idle limit taken from a shared agent.
      agent: false,
      signal,
    });
    // The connection is silent while the model works: probes keep it from being dropped as dead.
    request.on('socket', (socket) => socket.setKeepAlive(true, KEEP_ALIVE_PROBE_MS));
    request.on('error', fail);
    request.on('response', (res) => {
      const status = res.statusCode ?? 0;
      if (init.redirect === 'error' && REDIRECT_STATUSES.has(status)) {
        res.destroy();
        return reject(new TypeError('The model address answered with a redirect, which is not followed'));
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', fail);
      res.on('end', () => {
        try {
          resolve(toResponse(res, Buffer.concat(chunks)));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.end(init.body ?? undefined);
  });
