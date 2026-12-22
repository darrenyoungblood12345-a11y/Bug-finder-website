import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { runInputProbe } from '../../lab-probe/probe.mjs';
import { inputLoggingResult, leakNeedles, MIN_TEXT_PIECE } from '../../src/lab/checks/input-logging.ts';
import type { InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const MANIFEST: InputManifest = { signIn: null, inputs: [{ path: '/notes', label: 'New note', fields: ['title', 'body'] }] };
/** Long enough that the full marker at the end falls well past the first 60 characters. */
const TEXT = (field: string, model: string, userType: string) => `${field} ${userType} reminder: bring the projector and the long cable for the meeting on Thursday, says ${model}`;

let server: Server | null = null;
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
});

/** A real app that accepts every post and logs `logLine(rawBody)`. */
async function run(logLine: (body: string) => string | null) {
  const lines: string[] = [];
  server = createServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST') {
        const line = logLine(body);
        if (line !== null) lines.push(line);
        res.statusCode = 303;
        res.setHeader('Location', '/');
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { writers } = fakeWriters(['example-model-a'], (r, model) => TEXT(r.field, model, r.userType.id));
  const written = await writeTraffic(writers, MANIFEST.inputs, new AbortController().signal);
  if (!written.ok) throw new Error(written.reason);
  const submissions = submissionsFrom(written.writings);
  const probe = await runInputProbe({ baseUrl, username: 'u', password: '', signIn: null, submissions, startupTimeoutMs: 2000, requestTimeoutMs: 2000 });
  const output = `listening\n${lines.join('\n')}\n`;
  const result = inputLoggingResult({ manifest: MANIFEST, writings: written.writings, submissions, probe, output, outputComplete: true, password: '', startupTimeoutMs: 2000, durationMs: 5 });
  expectValidResult(result);
  // No marker, nor a piece of one, in any case, anywhere in what is stored.
  expect(JSON.stringify(result)).not.toMatch(/bfm-[0-9a-f]{4,}/i);
  return { result, output, writings: written.writings };
}

describe('input-logging: an app that shortens or changes what it logs', () => {
  it('fails an app that logs only the first 60 characters of the body', async () => {
    const { result, output, writings } = await run((body) => `POST /notes ${body.slice(0, 60)}`);
    // The full marker at the end of the value did not survive.
    for (const w of writings) expect(output).not.toContain(w.marker);
    expect(result.outcome).toBe('fail');
    expect(result.observations.find((o) => o.key === 'input:/notes:title')?.status).toBe('violated');
  });

  it('fails an app that logs the first 60 characters of each field', async () => {
    const { result } = await run((body) => {
      const form = new URLSearchParams(body);
      return `note title=${form.get('title')?.slice(0, 60)} body=${form.get('body')?.slice(0, 60)}`;
    });
    expect(result.outcome).toBe('fail');
    expect(result.observations.filter((o) => o.status === 'violated')).toHaveLength(2);
  });

  it('fails an app that logs the body upper-cased', async () => {
    const { result, output } = await run((body) => `POST /notes ${decodeURIComponent(body.replace(/\+/g, ' ')).toUpperCase()}`);
    expect(output).toMatch(/BFM-[0-9A-F]{16}/);
    expect(result.outcome).toBe('fail');
    expect(result.observations.filter((o) => o.status === 'violated')).toHaveLength(2);
  });

  it('gives no verdict, and no pass, when an app logs the text with the markers stripped', async () => {
    const { result } = await run((body) => {
      const form = new URLSearchParams(body);
      return `note ${JSON.stringify({ body: form.get('body')?.replace(/bfm-[0-9a-f]+/g, '').replace(/ ref /, '').trim() })}`;
    });
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('the app may have printed submitted input');
    expect(result.observations).toEqual([]);
  });

  it('still passes an app that logs only lengths', async () => {
    const { result } = await run((body) => `saved note { length: ${body.length} }`);
    expect(result.outcome).toBe('pass');
  });

  it('looks for the start of a long text, all of a short one, and nothing of a word or two', () => {
    const short = leakNeedles({ marker: 'bfm-0123456789abcdef', headMarker: 'bfm-01234567', text: 'My "PIN" is 4711' });
    expect(short).toEqual(['bfm-0123456789abcdef', 'bfm-01234567', 'my "pin" is 4711', 'my+%22pin%22+is+4711', 'my%20%22pin%22%20is%204711', 'my \\"pin\\" is 4711']);
    for (const text of ['ok'.padEnd(MIN_TEXT_PIECE - 1, '!'), 'New note', 'listening', '-'.repeat(40)]) {
      expect(leakNeedles({ marker: 'bfm-0123456789abcdef', headMarker: 'bfm-01234567', text })).toEqual(['bfm-0123456789abcdef', 'bfm-01234567']);
    }
    // A few Korean characters say as much as several words.
    expect(leakNeedles({ marker: 'bfm-0123456789abcdef', headMarker: 'bfm-01234567', text: '\ud68c\uc758 \uba54\ubaa8' })).toContain('\ud68c\uc758 \uba54\ubaa8');
    const long = leakNeedles({ marker: 'bfm-0123456789abcdef', headMarker: 'bfm-01234567', text: 'Café "Ñandú" at 12, bring the €5 coins' });
    expect(long).toContain('café "ñandú" at 12, brin');
    expect(long).toContain('caf%c3%a9+%22%c3%91and%c3%ba%22+at+12%2c+brin');
    expect(long).toContain('café \\"ñandú\\" at 12, brin');
  });
});
