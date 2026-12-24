import { describe, expect, it } from 'vitest';
import type { ModelConfig } from '../../src/config.ts';
import { InferenceUnavailableError } from '../../src/core/errors.ts';
import type { DeclaredInput } from '../../src/lab/checks/input-manifest.ts';
import {
  USER_TYPES,
  WRITER_SYSTEM_PROMPT,
  cleanWriting,
  createTrafficWriters,
  newMarker,
  submissionsFrom,
  writeTraffic,
} from '../../src/lab/traffic.ts';
import { fakeWriters } from './traffic-helpers.ts';

const INPUTS: DeclaredInput[] = [
  { path: '/notes', label: 'New note', fields: ['title', 'body'] },
  { path: '/feedback', label: 'Feedback', fields: ['message'] },
];
const signal = () => new AbortController().signal;

describe('writing traffic with local models', () => {
  it('deals the entries to the models field by field and writes every declared field once per user type', async () => {
    const { writers, calls } = fakeWriters(['example-model-a', 'example-model-b', 'example-model-c']);
    const outcome = await writeTraffic(writers, INPUTS, signal());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.writings).toHaveLength(USER_TYPES.length * 3);
    expect(USER_TYPES.map((t) => t.id)).toEqual(['new-user', 'power-user', 'messy-paste', 'other-language']);
    // Field by field over the rounds: title a b c a, body b c a b, message c a b c.
    expect(calls.filter((c) => c.field === 'title').map((c) => c.model.slice(-1))).toEqual(['a', 'b', 'c', 'a']);
    expect(calls.filter((c) => c.field === 'message').map((c) => c.model.slice(-1))).toEqual(['c', 'a', 'b', 'c']);
    expect(calls.filter((c) => c.userType === 'new-user').map((c) => `${c.inputLabel}/${c.field}`)).toEqual(['New note/title', 'New note/body', 'Feedback/message']);

    const markers = outcome.writings.map((w) => w.marker);
    expect(new Set(markers).size).toBe(markers.length);
    for (const w of outcome.writings) {
      expect(w.marker).toMatch(/^bfm-[0-9a-f]{16}$/);
      expect(w.headMarker).toMatch(/^bfm-[0-9a-f]{8}$/);
      expect(w.value).toBe(`${w.headMarker} ${w.text} ref ${w.marker}`);
      expect(w.text).not.toContain('bfm-');
    }
  });

  it('builds one form post per user type and input', async () => {
    const { writers } = fakeWriters(['example-model-a']);
    const outcome = await writeTraffic(writers, INPUTS, signal());
    if (!outcome.ok) throw new Error(outcome.reason);
    const submissions = submissionsFrom(outcome.writings, INPUTS);
    expect(submissions).toHaveLength(USER_TYPES.length * INPUTS.length);
    expect(submissions[0]).toEqual({ path: '/notes', fields: { title: outcome.writings[0]!.value, body: outcome.writings[1]!.value } });
    expect(submissions[1]).toEqual({ path: '/feedback', fields: { message: outcome.writings[2]!.value } });
  });

  it('gives each post the fixed fields and the accepted answer that its input declares, and writes no text for a fixed field', async () => {
    const own = { fixed: { email: 'lab@example.com' }, accepted: { status: 303, location: '/notes' } };
    const inputs = [{ ...INPUTS[0]!, ...own }, INPUTS[1]!];
    const { writers, calls } = fakeWriters(['example-model-a']);
    const outcome = await writeTraffic(writers, inputs, signal());
    if (!outcome.ok) throw new Error(outcome.reason);
    const submissions = submissionsFrom(outcome.writings, inputs);
    expect(submissions.filter((s) => s.path === '/notes').map(({ fixed, accepted }) => ({ fixed, accepted }))).toEqual(USER_TYPES.map(() => own));
    expect(submissions.filter((s) => s.path === '/feedback').every((s) => !('fixed' in s) && !('accepted' in s))).toBe(true);
    expect(calls.map((c) => c.field)).not.toContain('email');
  });

  it('stops with a reason naming the model when one fails, instead of testing with less traffic', async () => {
    const { writers, calls } = fakeWriters(['example-model-a', 'example-model-b'], (r, model) => {
      if (model === 'example-model-b') throw new InferenceUnavailableError('The local model did not answer in time');
      return 'fine';
    });
    const outcome = await writeTraffic(writers, INPUTS, signal());
    expect(outcome).toEqual({
      ok: false,
      reason: 'The local model "example-model-b" did not write field "title" of /notes as Power user: The local model did not answer in time',
    });
    expect(calls.at(-1)?.model).toBe('example-model-b');
  });

  it('treats an empty reply as a failure', async () => {
    const { writers } = fakeWriters(['example-model-a'], () => '  \n bfm-00ff \n ');
    const outcome = await writeTraffic(writers, INPUTS, signal());
    expect(outcome).toEqual({ ok: false, reason: 'The local model "example-model-a" returned no usable text for field "title" of /notes as New user.' });
  });

  it('rethrows when the job is aborted', async () => {
    const controller = new AbortController();
    const { writers } = fakeWriters(['example-model-a'], () => {
      controller.abort(new Error('stopped'));
      throw new Error('request aborted');
    });
    await expect(writeTraffic(writers, INPUTS, controller.signal)).rejects.toThrow('request aborted');
  });

  it('has no writers to ask when none are configured', async () => {
    expect(await writeTraffic([], INPUTS, signal())).toEqual({ ok: false, reason: 'No local models are configured.' });
  });

  it('cleans what a model writes into one plain line without markers', () => {
    expect(cleanWriting('"Groceries for Friday:\n- eggs\n- bread"')).toBe('Groceries for Friday: - eggs - bread');
    expect(cleanWriting('copy bfm-0123456789abcdef this')).toBe('copy this');
    expect(cleanWriting('Reunión del lunes\u202e a las 9')).toBe('Reunión del lunes\ufffd a las 9');
    expect(cleanWriting('x'.repeat(400)).length).toBeLessThanOrEqual(300);
    expect(newMarker()).not.toBe(newMarker());
  });
});

describe('traffic writers on the model server', () => {
  const MODEL: ModelConfig = { baseUrl: 'http://models.example.com/v1', apiKey: null, name: 'example-default', contextTokens: 8192, maxOutputTokens: null, timeoutMs: 5000 };

  it('asks each named model on the one server, with the form and field quoted as names', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFake = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: `written by ${String(body.model)}` }, finish_reason: 'stop' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const writers = createTrafficWriters(MODEL, ['example-small', 'example-large'], { fetch: fetchFake });
    expect(writers.map((w) => w.model)).toEqual(['example-small', 'example-large']);

    const reply = await writers[1]!.write({ userType: USER_TYPES[3]!, inputLabel: 'New "note"', field: 'body', signal: signal() });
    expect(reply).toBe('written by example-large');
    const body = bodies[0]!;
    expect(body.model).toBe('example-large');
    expect(body.temperature).toBe(0.9);
    const messages = body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: 'system', content: WRITER_SYSTEM_PROMPT });
    expect(messages[1]?.content).toContain('Form: "New \\"note\\""');
    expect(messages[1]?.content).toContain('Field: "body"');
    expect(messages[1]?.content).toContain('language other than English');
  });
});
