import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inputPlanProblem, runInputProbe } from '../../lab-probe/probe.mjs';
import { inputLoggingResult, parseInputProbeOutput } from '../../src/lab/checks/input-logging.ts';
import { readInputManifest, type InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repoWithFields(fields: string[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-reserved-'));
  temps.push(dir);
  writeFileSync(path.join(dir, 'bugfinder.json'), JSON.stringify({ version: 1, signIn: null, inputs: [{ path: '/notes', fields }] }));
  return dir;
}

describe('input-logging: reserved form field names', () => {
  it('refuses __proto__, constructor and prototype when bugfinder.json is read, with a clear message', async () => {
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      const reading = await readInputManifest(repoWithFields(['body', name]));
      expect(reading.ok, name).toBe(false);
      if (reading.ok) continue;
      expect(reading.reason).toContain('is a reserved name');
      expect(reading.reason).toContain('inputs.0.fields.1');
    }
    expect((await readInputManifest(repoWithFields(['body', 'proto', 'constructor_id']))).ok).toBe(true);
  });

  it('builds field maps without a prototype, so every field is posted', async () => {
    const manifest: InputManifest = { signIn: null, inputs: [{ path: '/notes', label: 'Notes', fields: ['__proto__', 'body'] }] };
    const { writers } = fakeWriters(['example-model-a']);
    const written = await writeTraffic(writers, manifest.inputs, new AbortController().signal);
    if (!written.ok) throw new Error(written.reason);
    const [first] = submissionsFrom(written.writings, manifest.inputs);
    expect(Object.keys(first!.fields)).toEqual(['__proto__', 'body']);
    expect(JSON.stringify(first)).toContain('"__proto__":');
  });

  it('has the probe refuse such a plan, and the result says the plan was the problem, not the app', async () => {
    const plan = JSON.parse('{"signIn":null,"submissions":[{"path":"/notes","fields":{"__proto__":"x"}}]}') as { signIn: null; submissions: Array<{ path: string; fields: Record<string, string> }> };
    expect(inputPlanProblem(plan)).toBe('a submission has an invalid field');

    const probe = await runInputProbe({ baseUrl: 'http://127.0.0.1:9', username: 'u', password: '', signIn: null, submissions: plan.submissions, startupTimeoutMs: 200 });
    expect(probe).toEqual({ reachable: false, signIn: null, submissions: [], error: 'a submission has an invalid field', invalidPlan: true });
    expect(parseInputProbeOutput(JSON.stringify(probe))).toEqual(probe);

    const manifest: InputManifest = { signIn: null, inputs: [{ path: '/notes', label: 'Notes', fields: ['body'] }] };
    const { writers } = fakeWriters(['example-model-a']);
    const written = await writeTraffic(writers, manifest.inputs, new AbortController().signal);
    if (!written.ok) throw new Error(written.reason);
    const result = inputLoggingResult({
      manifest,
      writings: written.writings,
      submissions: submissionsFrom(written.writings, manifest.inputs),
      probe,
      output: '',
      outputComplete: true,
      password: '',
      startupTimeoutMs: 5000,
      durationMs: 3,
    });
    expectValidResult(result);
    expect(result.outcome).toBe('error');
    expect(result.summary).toBe('The lab could not use its own input plan, so the check did not run.');
    expect(result.reason).toContain('a submission has an invalid field');
    expect(result.reason).not.toContain('did not start');
  });
});
