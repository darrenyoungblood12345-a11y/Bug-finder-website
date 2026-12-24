import { describe, expect, it } from 'vitest';
import { MAX_TRAFFIC_MODELS } from '../../src/config.ts';
import type { DeclaredInput } from '../../src/lab/checks/input-manifest.ts';
import { USER_TYPES, submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import { fakeWriters } from './traffic-helpers.ts';

const models = (count: number) => Array.from({ length: count }, (_, i) => `example-model-${i + 1}`);
const signal = () => new AbortController().signal;

async function write(modelCount: number, inputs: DeclaredInput[]) {
  const { writers, calls } = fakeWriters(models(modelCount));
  const outcome = await writeTraffic(writers, inputs, signal());
  if (!outcome.ok) throw new Error(outcome.reason);
  return { writings: outcome.writings, calls };
}

describe('every configured traffic model writes some of the entries', () => {
  it(`uses all ${MAX_TRAFFIC_MODELS} models, for one field and for many`, async () => {
    const shapes: DeclaredInput[][] = [
      [{ path: '/feedback', label: 'Feedback', fields: ['message'] }],
      [{ path: '/notes', label: 'Notes', fields: ['title', 'body'] }],
      [
        { path: '/notes', label: 'Notes', fields: ['title', 'body', 'tags'] },
        { path: '/profile', label: 'Profile', fields: ['bio', 'city'] },
        { path: '/feedback', label: 'Feedback', fields: ['message', 'subject', 'mood'] },
      ],
    ];
    for (const inputs of shapes) {
      for (let count = 1; count <= MAX_TRAFFIC_MODELS; count++) {
        const { writings, calls } = await write(count, inputs);
        expect(new Set(calls.map((c) => c.model)), `${count} models, ${inputs.length} inputs`).toEqual(new Set(models(count)));
        // Never fewer than one entry per user type and field.
        const fields = inputs.reduce((sum, input) => sum + input.fields.length, 0);
        expect(writings.length).toBeGreaterThanOrEqual(USER_TYPES.length * fields);
      }
    }
  });

  it('adds rounds when there are fewer entries than models, each a form post of its own', async () => {
    const inputs: DeclaredInput[] = [{ path: '/feedback', label: 'Feedback', fields: ['message'] }];
    const { writings } = await write(6, inputs);
    expect(writings).toHaveLength(6);
    expect(writings.map((w) => w.model)).toEqual(models(6));
    expect(writings.map((w) => w.userType.id)).toEqual(['new-user', 'power-user', 'messy-paste', 'other-language', 'new-user', 'power-user']);
    const submissions = submissionsFrom(writings, []);
    expect(submissions).toHaveLength(6);
    expect(submissions.map((s) => s.fields.message)).toEqual(writings.map((w) => w.value));
  });

  it('gives each field text from several models when there are several', async () => {
    const inputs: DeclaredInput[] = [{ path: '/notes', label: 'Notes', fields: ['title', 'body'] }];
    const { writings } = await write(2, inputs);
    for (const field of ['title', 'body']) {
      expect(new Set(writings.filter((w) => w.field === field).map((w) => w.model)).size).toBe(2);
    }
  });
});
