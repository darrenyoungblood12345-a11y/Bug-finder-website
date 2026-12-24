import { describe, expect, it } from 'vitest';
import { inputLoggingResult, MIN_TEXT_PIECE } from '../../src/lab/checks/input-logging.ts';
import type { InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const manifest: InputManifest = { signIn: null, inputs: [{ path: '/notes', label: 'Note', fields: ['title', 'body'] }] };
const text = 'The same generated text appears in both fields and every round.';

async function setup(reply: (field: string, userType: string) => string = () => text, inputManifest = manifest) {
  const written = await writeTraffic(fakeWriters(['fake'], (r) => reply(r.field, r.userType.id)).writers, inputManifest.inputs, new AbortController().signal);
  if (!written.ok) throw new Error(written.reason);
  const submissions = submissionsFrom(written.writings, inputManifest.inputs);
  const probe = { reachable: true, signIn: null, submissions: submissions.map(() => ({ status: 200, accepted: true })), error: null };
  const run = (output: string, outputComplete = true) => {
    const result = inputLoggingResult({ manifest: inputManifest, writings: written.writings, submissions, probe, output, outputComplete, password: 'synthetic-secret', startupTimeoutMs: 1000, durationMs: 1 });
    expectValidResult(result);
    return result;
  };
  return { writings: written.writings, run };
}

describe('ambiguous generated text', () => {
  it('gives no verdict on text shared only within one field', async () => {
    const { run } = await setup((field, userType) => field === 'title' ? text : `Different body content for ${userType} and our meeting`);
    const result = run(text.slice(0, MIN_TEXT_PIECE));
    expect(result.outcome).toBe('error');
    expect(result.observations).toEqual([]);
    expect(result.reason).toContain('Nothing ties those words to a submission');
  });

  it.each(['raw', 'form', 'percent', 'json'])('gives no verdict on same-field %s-encoded text with incomplete output', async (encoding) => {
    const shared = 'Café "meeting" tomorrow with the entire team';
    const { run } = await setup((field) => field === 'title' ? shared : 'A completely different body message for this test');
    const prefix = Array.from(shared).slice(0, MIN_TEXT_PIECE).join('');
    const variants: Record<string, string> = { raw: prefix, form: new URLSearchParams({ v: prefix }).toString().slice(2), percent: encodeURIComponent(prefix), json: JSON.stringify(prefix).slice(1, -1) };
    const result = run(variants[encoding]!.toUpperCase(), false);
    expect(result.outcome).toBe('error');
    expect(result.observations).toEqual([]);
  });

  it('preserves entry confirmation alongside same-field shared text', async () => {
    const { run, writings } = await setup((field) => field === 'title' ? text : 'A different body message for the meeting');
    const title = writings.find((w) => w.field === 'title')!;
    const result = run(`${title.marker} ${text.slice(0, MIN_TEXT_PIECE)}`);
    const notes = result.observations.find((o) => o.key === 'input:/notes:title')!.evidence.filter((e) => e.type === 'note');
    expect(notes.filter((e) => e.data?.in_logs === true)).toHaveLength(1);
    expect(notes.filter((e) => e.data?.in_logs === null)).toHaveLength(notes.length - 1);
    expect(JSON.stringify(result)).not.toContain(title.marker);
  });

  it('does not attribute same-named fields on different paths', async () => {
    const separatePaths: InputManifest = { signIn: null, inputs: [
      { path: '/notes', label: 'Note', fields: ['title'] },
      { path: '/posts', label: 'Post', fields: ['title'] },
    ] };
    const { run } = await setup(() => text, separatePaths);
    const result = run(text.slice(0, MIN_TEXT_PIECE));
    expect(result.outcome).toBe('error');
    expect(result.observations).toHaveLength(0);
  });

  it('confirms neither a field-specific match nor a cross-field overlap', async () => {
    const local = 'Title-only generated prefix about the meeting';
    const shared = 'Cross-field generated prefix about the weather';
    const { run } = await setup((field, userType) => field === 'title' && userType !== 'other-language' ? local : shared);
    const result = run(`${local.slice(0, MIN_TEXT_PIECE)} ${shared.slice(0, MIN_TEXT_PIECE)}`);
    expect(result.outcome).toBe('error');
    expect(result.observations).toEqual([]);
  });

  it('does not attribute a shared prefix to either field or pass', async () => {
    const { run } = await setup();
    const result = run(text.slice(0, MIN_TEXT_PIECE));
    expect(result.outcome).not.toBe('pass');
    expect(result.observations.filter((o) => o.status === 'violated')).toHaveLength(0);
    expect(result.observations.filter((o) => o.status === 'satisfied')).toHaveLength(0);
  });

  it('treats different texts with the same prefix as ambiguous', async () => {
    const { run } = await setup((field, userType) => `This beginning is the same for everyone: ${field} ${userType}`);
    const result = run('THIS BEGINNING IS THE SAME');
    expect(result.outcome).toBe('error');
    expect(result.observations).toHaveLength(0);
  });

  it.each(['raw', 'form', 'percent', 'json'])('treats a shared %s-encoded prefix as ambiguous even with incomplete output', async (encoding) => {
    const { run } = await setup(() => 'Café "meeting" tomorrow with the entire team');
    const prefix = Array.from('Café "meeting" tomorrow with the entire team').slice(0, MIN_TEXT_PIECE).join('');
    const variants: Record<string, string> = { raw: prefix, form: new URLSearchParams({ v: prefix }).toString().slice(2), percent: encodeURIComponent(prefix), json: JSON.stringify(prefix).slice(1, -1) };
    const result = run(variants[encoding]!.toUpperCase(), false);
    expect(result.outcome).not.toBe('pass');
    expect(result.observations).toHaveLength(0);
  });

  it('preserves a marker leak without attributing shared text to another field or exposing secrets', async () => {
    const { run, writings } = await setup();
    const title = writings.find((w) => w.field === 'title')!;
    const result = run(`${title.headMarker} ${text.slice(0, MIN_TEXT_PIECE)} synthetic-secret cookie=very-secret`);
    expect(result.outcome).toBe('fail');
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([['input:/notes:title', 'violated']]);
    const notes = result.observations[0]!.evidence.filter((e) => e.type === 'note');
    expect(notes.some((e) => e.data?.in_logs === null)).toBe(true);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(title.headMarker);
    expect(serialized).not.toContain('synthetic-secret');
    expect(serialized).not.toContain('very-secret');
  });

  it('does not clear a field whose text contains another entry prefix in the middle', async () => {
    const prefix = 'A distinctive prefix of twenty four characters';
    const { run, writings } = await setup((field) => field === 'title' ? prefix : `Different beginning of the body followed by ${prefix}`);
    const marker = writings.find((w) => w.field === 'title')!.marker;
    const result = run(`${marker} ${prefix.slice(0, MIN_TEXT_PIECE)}`);
    expect(result.outcome).toBe('fail');
    expect(result.observations.some((o) => o.key === 'input:/notes:body')).toBe(false);
  });

  it('gives no verdict on words only one entry has, and passes clean output', async () => {
    const { run, writings } = await setup((field, userType) => `${field} ${userType} uniquely generated message about our meeting`);
    const target = writings.find((w) => w.field === 'title')!;
    // The app may print the same words by itself, for example a sample text at start-up.
    const result = run(`sample note: ${target.text.slice(0, MIN_TEXT_PIECE)}\nlistening`);
    expect(result.outcome).toBe('error');
    expect(result.summary).toContain('no test marker');
    expect(result.observations).toEqual([]);
    expect(run('saved lengths only').outcome).toBe('pass');
  });

  it('leaves a field out when only its words were seen, next to a leak confirmed by its marker', async () => {
    const { run, writings } = await setup((field, userType) => `${field} ${userType} uniquely generated message about our meeting`);
    const title = writings.find((w) => w.field === 'title')!;
    const body = writings.find((w) => w.field === 'body')!;
    const result = run(`sample: ${body.text.slice(0, MIN_TEXT_PIECE)}\nsample: ${title.text.slice(0, MIN_TEXT_PIECE)}\nsaved ${title.value}`);
    expect(result.outcome).toBe('fail');
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([['input:/notes:title', 'violated']]);
    expect(result.summary).toContain('Words of 1 other test entry were there without a marker');
    // The evidence is the line with the marker, not the app's own lines with the same words.
    const lines = result.observations[0]!.evidence.find((e) => e.type === 'process_log')!.data.lines as string[];
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('saved [marker]');
  });
});
