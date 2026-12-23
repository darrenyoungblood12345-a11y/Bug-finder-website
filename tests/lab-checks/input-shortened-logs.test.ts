import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runInputProbe } from '../../lab-probe/probe.mjs';
import { inputLoggingResult, MIN_TEXT_PIECE, planInputLogging, searchableWritings, textPieces } from '../../src/lab/checks/input-logging.ts';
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

  it('looks for every part of a long text, all of a short one, and nothing of a word or two', () => {
    expect(textPieces('My "PIN" is 4711')).toEqual({ pieces: ['my "pin" is 4711'], chars: 16, of: 16 });
    for (const text of ['ok'.padEnd(MIN_TEXT_PIECE - 1, '!'), 'New note', 'listening', '-'.repeat(40)]) expect(textPieces(text)).toEqual({ pieces: [], chars: 0, of: text.length });
    // A few Korean characters say as much as several words.
    expect(textPieces('\ud68c\uc758 \uba54\ubaa8').pieces).toEqual(['\ud68c\uc758 \uba54\ubaa8']);
    const long = textPieces('Café "Ñandú" at 12, bring the €5 coins');
    expect(long).toMatchObject({ chars: 38, of: 38 });
    expect(long.pieces).toHaveLength(38 - MIN_TEXT_PIECE + 1);
    expect(long.pieces[0]).toBe('café "ñandú" at 12, brin');
    expect(long.pieces.at(-1)).toBe('t 12, bring the €5 coins');
    // A rule of dashes in the middle is not looked for, and is counted as such.
    const ruled = textPieces(`${'word '.repeat(8)}${'-'.repeat(50)}${' word'.repeat(8)}`);
    expect(ruled.of).toBe(130);
    expect(ruled.chars).toBeLessThan(110);
    expect(ruled.chars).toBeGreaterThan(80);
  });

  // Regression: only the first 24 characters were looked for, so an app that logged any other part
  // passed, and the report said that the text was not in its logs.
  it.each([
    ['the end of the text', (text: string) => text.slice(-40)],
    ['the middle of the text', (text: string) => text.slice(30, 60)],
    ['the end, form-encoded', (text: string) => new URLSearchParams({ body: text.slice(-40) }).toString()],
    ['the end, percent-encoded', (text: string) => encodeURIComponent(text.slice(-40))],
    ['the end, in JSON', (text: string) => JSON.stringify({ body: text.slice(-40) })],
    ['the end, in JSON as code points', (text: string) => JSON.stringify(text.slice(-40)).replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)],
  ])('regression: gives no pass when an app logs only %s', async (_, part) => {
    const written = await writeTraffic(fakeWriters(['m'], (r) => `${r.userType.id} asks for a "table" at the café by the river + 4 chairs, 50% off`).writers, MANIFEST.inputs, new AbortController().signal);
    if (!written.ok) throw new Error(written.reason);
    const submissions = submissionsFrom(written.writings);
    const probe = { reachable: true, signIn: null, submissions: submissions.map(() => ({ status: 303 })), error: null };
    const judge = (output: string) => inputLoggingResult({ manifest: MANIFEST, writings: written.writings, submissions, probe, output, outputComplete: true, password: '', startupTimeoutMs: 1, durationMs: 1 });
    const result = judge(`listening\nsaved ${part(written.writings[0]!.text)}\n`);
    expect(result).toMatchObject({ outcome: 'error', observations: [] });
    expect(result.reason).toContain('the app may have printed submitted input');
    const clean = judge('listening\n');
    expect(clean.outcome).toBe('pass');
    for (const [i, entry] of clean.observations[0]!.evidence.entries()) {
      const { text } = written.writings.filter((w) => w.field === 'title')[i]!;
      expect(entry.data).toMatchObject({ in_logs: false, text_searched: true, text_searched_chars: text.length, text_chars: text.length });
    }
  });
});

describe('regression: an entry of which only the markers can be looked for', () => {
  const writings = async (reply: (userType: string) => string) => {
    const written = await writeTraffic(fakeWriters(['m'], (r) => reply(r.userType.id)).writers, MANIFEST.inputs, new AbortController().signal);
    if (!written.ok) throw new Error(written.reason);
    return written.writings;
  };
  const judge = (entries: Awaited<ReturnType<typeof writings>>, output: string) => {
    const submissions = submissionsFrom(entries);
    const probe = { reachable: true, signIn: null, submissions: submissions.map(() => ({ status: 303 })), error: null };
    const result = inputLoggingResult({ manifest: MANIFEST, writings: entries, submissions, probe, output, outputComplete: true, password: '', startupTimeoutMs: 1, durationMs: 1 });
    expectValidResult(result);
    return result;
  };
  const oneShort = (userType: string) => (userType === 'new-user' ? 'hi there' : 'my card pin is 4711');

  it('is not cleared by the other entries of its field', async () => {
    const result = judge(await writings(oneShort), 'listening\nnote saved: hi there\n');
    expect(result).toMatchObject({ outcome: 'error', observations: [], summary: 'The text written for a field was too short to look for, so the check has no verdict.' });
    expect(result.reason).toContain('At least one test entry for 2 fields (New note \u203a title, New note \u203a body) was a word or two');
  });

  it('gets words from the lab before it is submitted, so it can be looked for', async () => {
    const entries = searchableWritings(await writings(oneShort));
    expect(entries[0]).toMatchObject({ text: 'hi there test entry written as a new user', addedText: 'test entry written as a new user' });
    expect(entries[0]!.value).toBe(`${entries[0]!.headMarker} ${entries[0]!.text} ref ${entries[0]!.marker}`);
    expect(entries.slice(2).every((w) => w.addedText === undefined && w.text === 'my card pin is 4711')).toBe(true);
    expect(judge(entries, `saved ${entries[0]!.text}`).outcome).toBe('error');
    const clean = judge(entries, 'saved');
    expect(clean.outcome).toBe('pass');
    const data = clean.observations[0]!.evidence.map((e) => e.data);
    expect(data.map((d) => d.text_searched)).toEqual([true, true, true, true]);
    expect(data.map((d) => d.text_added_by_lab)).toEqual(['test entry written as a new user', undefined, undefined, undefined]);
  });

  it('is what the check plans to submit', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-short-'));
    try {
      writeFileSync(path.join(dir, 'server.js'), '');
      writeFileSync(path.join(dir, 'bugfinder.json'), JSON.stringify({ version: 1, ...MANIFEST }));
      const planned = await planInputLogging(dir, fakeWriters(['m'], () => 'ok').writers, new AbortController().signal, 0);
      if (!('plan' in planned)) throw new Error(planned.result.reason ?? '');
      expect(planned.plan.submissions[0]!.fields.title).toMatch(/^bfm-[0-9a-f]{8} ok test entry written as a new user ref bfm-[0-9a-f]{16}$/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
