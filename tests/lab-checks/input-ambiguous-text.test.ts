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
  const submissions = submissionsFrom(written.writings);
  const probe = { reachable: true, signIn: null, submissions: submissions.map(() => ({ status: 200 })), error: null };
  const run = (output: string, outputComplete = true) => {
    const result = inputLoggingResult({ manifest: inputManifest, writings: written.writings, submissions, probe, output, outputComplete, password: 'synthetic-secret', startupTimeoutMs: 1000, durationMs: 1 });
    expectValidResult(result);
    return result;
  };
  return { writings: written.writings, run };
}

describe('ambiguous generated text', () => {
  it('attributes text shared only within one field without identifying an entry', async () => {
    const { run } = await setup((field, userType) => field === 'title' ? text : `Different body content for ${userType} and our meeting`);
    const result = run(text.slice(0, MIN_TEXT_PIECE));
    expect(result.outcome).toBe('fail');
    const title = result.observations.find((o) => o.key === 'input:/notes:title')!;
    expect(title.status).toBe('violated');
    expect(title.evidence.filter((e) => e.type === 'note').every((e) => e.data?.in_logs === null)).toBe(true);
    expect(title.evidence.some((e) => e.type === 'process_log')).toBe(true);
    expect(result.observations.find((o) => o.key === 'input:/notes:body')?.status).toBe('satisfied');
  });

  it.each(['raw', 'form', 'percent', 'json'])('attributes same-field %s-encoded text with incomplete output', async (encoding) => {
    const shared = 'Café "meeting" tomorrow with the entire team';
    const { run } = await setup((field) => field === 'title' ? shared : 'A completely different body message for this test');
    const prefix = Array.from(shared).slice(0, MIN_TEXT_PIECE).join('');
    const variants: Record<string, string> = { raw: prefix, form: new URLSearchParams({ v: prefix }).toString().slice(2), percent: encodeURIComponent(prefix), json: JSON.stringify(prefix).slice(1, -1) };
    const result = run(variants[encoding]!.toUpperCase(), false);
    expect(result.outcome).toBe('fail');
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([['input:/notes:title', 'violated']]);
    expect(result.observations[0]!.evidence.filter((e) => e.type === 'note').every((e) => e.data?.in_logs === null)).toBe(true);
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

  it('attributes a field-specific match without clearing a separate cross-field overlap', async () => {
    const local = 'Title-only generated prefix about the meeting';
    const shared = 'Cross-field generated prefix about the weather';
    const { run } = await setup((field, userType) => field === 'title' && userType !== 'other-language' ? local : shared);
    const result = run(`${local.slice(0, MIN_TEXT_PIECE)} ${shared.slice(0, MIN_TEXT_PIECE)}`);
    expect(result.outcome).toBe('fail');
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([['input:/notes:title', 'violated']]);
    expect(result.observations[0]!.evidence.filter((e) => e.type === 'note').every((e) => e.data?.in_logs === null)).toBe(true);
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

  it('still attributes a distinctive text prefix and passes clean output', async () => {
    const { run, writings } = await setup((field, userType) => `${field} ${userType} uniquely generated message about our meeting`);
    const target = writings.find((w) => w.field === 'title')!;
    const result = run(target.text.slice(0, MIN_TEXT_PIECE));
    expect(result.outcome).toBe('fail');
    expect(result.observations.find((o) => o.key === 'input:/notes:title')?.status).toBe('violated');
    expect(result.observations.find((o) => o.key === 'input:/notes:body')?.status).toBe('satisfied');
    expect(run('saved lengths only').outcome).toBe('pass');
  });
});
