import { describe, expect, it } from 'vitest';
import { toUSVString } from 'node:util';
import { inputLoggingResult } from '../../src/lab/checks/input-logging.ts';
import type { InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { cleanWriting, MAX_WRITING_CHARS, submissionsFrom, writeTraffic, type TrafficWriter } from '../../src/lab/traffic.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const manifest: InputManifest = { signIn: null, inputs: [{ path: '/notes', label: 'Note', fields: ['body'], accepted: { status: 200, text: 'Saved' } }] };

async function setup(reply: string) {
  const outcome = await writeTraffic(fakeWriters(['unicode-model'], () => reply).writers, manifest.inputs, new AbortController().signal);
  if (!outcome.ok) throw new Error(outcome.reason);
  const submissions = submissionsFrom(outcome.writings, manifest.inputs);
  const probe = { reachable: true, signIn: null, submissions: submissions.map(() => ({ status: 200, accepted: true })), error: null };
  const run = (output: string, outputComplete = true) => {
    const result = inputLoggingResult({ manifest, writings: outcome.writings, submissions, probe, output, outputComplete, password: '', startupTimeoutMs: 1000, durationMs: 1 });
    expectValidResult(result);
    return result;
  };
  return { writings: outcome.writings, submissions, run };
}

describe('generated Unicode traffic', () => {
  it('does not split an emoji at the clipping boundary', async () => {
    const { writings, submissions, run } = await setup('a'.repeat(296) + '😀' + 'extra');
    const writing = writings[0]!;
    expect(writing.text).toBe('a'.repeat(296) + '...');
    expect(writing.text.length).toBeLessThanOrEqual(MAX_WRITING_CHARS);
    expect(toUSVString(writing.text)).toBe(writing.text);
    expect(new URLSearchParams(new URLSearchParams(submissions[0]!.fields).toString()).get('body')).toBe(writing.value);
    const leaked = run(`POST /notes ${new URLSearchParams(submissions[0]!.fields)}`);
    expect(leaked.outcome).toBe('fail');
    expect(leaked.observations[0]?.status).toBe('violated');
    expect(JSON.stringify(leaked)).not.toContain(writing.marker);
    expect(JSON.stringify(leaked)).not.toContain(writing.headMarker);
    expect(leaked.observations[0]?.evidence.filter((item) => item.type === 'note')).toHaveLength(writings.length);
    expect(run('saved note').outcome).toBe('pass');
  });

  it('repairs malformed model text before submission and searches the exact submitted text', async () => {
    const { writings, submissions, run } = await setup('Meeting notes for tomorrow \ud800 with coffee \udc00 and 😀');
    const w = writings[0]!;
    expect(w.text).toBe('Meeting notes for tomorrow � with coffee � and 😀');
    expect(toUSVString(w.value)).toBe(w.value);
    expect(new URLSearchParams(new URLSearchParams(submissions[0]!.fields).toString()).get('body')).toBe(w.value);
    expect(run(`body=${encodeURIComponent(w.value)}`).outcome).toBe('fail');
    expect(run('saved note').outcome).toBe('pass');
    expect(run(encodeURIComponent(Array.from(w.text).slice(0, 24).join(''))).outcome).toBe('error');
    expect(run('saved note', false).outcome).toBe('error');
  });

  it.each(['raw', 'form', 'percent', 'json'])('treats %s-encoded submitted words alone as ambiguous, not a pass', async (form) => {
    const { writings, run } = await setup('Note \ud800 for the team 😀 about our meeting tomorrow');
    const w = writings[0]!;
    const prefix = Array.from(w.text).slice(0, 24).join('');
    const variants: Record<string, string> = {
      raw: prefix,
      form: new URLSearchParams({ v: prefix }).toString().slice(2),
      percent: encodeURIComponent(prefix),
      json: JSON.stringify(prefix).slice(1, -1),
    };
    const result = run(variants[form]!);
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('Nothing ties those words to a submission');
  });

  it('keeps short and exact-limit text and clips long text within 300 UTF-16 units', () => {
    expect(cleanWriting('hello 😀')).toBe('hello 😀');
    expect(cleanWriting('a'.repeat(298) + '😀')).toBe('a'.repeat(298) + '😀');
    expect(cleanWriting('a'.repeat(295) + '😀' + 'extra')).toBe('a'.repeat(295) + '😀...');
    expect(cleanWriting('b'.repeat(301))).toBe('b'.repeat(297) + '...');
    expect(cleanWriting('short \ud800 broken \udc00')).toBe('short � broken �');
  });

  it('returns no usable traffic when a writer returns a non-string value', async () => {
    const writer = { model: 'broken', write: async () => null } as unknown as TrafficWriter;
    const outcome = await writeTraffic([writer], manifest.inputs, new AbortController().signal);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toContain('no usable text');
  });
});
