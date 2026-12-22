import { describe, expect, it } from 'vitest';
import { checkOutcomeClaims } from '../../src/assistant/citations.ts';
import { CONTRADICTED_TEXT, createAssistantService } from '../../src/assistant/index.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { ASSERTION, SHA_1, addRun, failResult, fakeModel, fakeReviews, openFinding, world } from './helpers.ts';
import type { World } from './helpers.ts';

function skippedResult(): CheckResultV1 {
  return { check: ASSERTION, kind: 'assertion', outcome: 'skipped', summary: 'Not run.', reason: 'The app has no sign-in route.', duration_ms: 1, observations: [] };
}

function inputPass(): CheckResultV1 {
  return { check: { id: 'input-not-logged', version: '1' }, kind: 'assertion', outcome: 'pass', summary: 'Nothing was logged.', reason: null, duration_ms: 1, observations: [] };
}

async function answer(w: World, reply: string) {
  const model = fakeModel({ reply: () => reply });
  const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
  return assistant.ask(w.alice, w.project.id, 'How did it go?');
}

describe('claims about outcomes', () => {
  it('does not show a "passed" claim citing a run where the check was skipped', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [skippedResult()] });
    const replies = await answer(w, `The session cookie check passed [${run.id}].`);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.source).toBe('records');
    expect(replies[0]!.content.startsWith(CONTRADICTED_TEXT)).toBe(true);
    expect(replies[0]!.content).not.toContain('session cookie check passed');
  });

  it('keeps a claim that the cited run supports', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const text = `The session cookie check failed [${run.id}].`;
    const [reply] = await answer(w, text);
    expect(reply).toMatchObject({ source: 'model', content: text, citations: [{ type: 'run', id: run.id }] });
  });

  it('checks the outcome of the check the sentence names', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [skippedResult(), inputPass()] });
    expect((await answer(w, `Session cookie is HttpOnly passed in [${run.id}].`))[0]!.source).toBe('records');
    expect((await answer(w, `Generated input not in captured output passed in [${run.id}].`)).at(-1)!.source).toBe('model');
  });

  it('does not show a "fixed" claim citing a finding that is still open', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const finding = openFinding(w.store, w.project, run);
    expect((await answer(w, `The missing HttpOnly flag was fixed [${finding.id}].`))[0]!.source).toBe('records');
    expect((await answer(w, `The missing HttpOnly flag is still open [${finding.id}].`)).at(-1)!.source).toBe('model');
  });

  it('marks a claim that cites no record as not checked', async () => {
    const w = world();
    addRun(w.store, w.project, { sha: SHA_1, results: [skippedResult()] });
    const [reply] = await answer(w, 'Everything passed.');
    expect(reply!.source).toBe('model');
    expect(reply!.content).toMatch(/^Everything passed\.\n\n\(Not checked against the records: 1 statement\(s\)/);
  });

  it('leaves negated and outcome-free sentences alone', async () => {
    const w = world();
    const run = addRun(w.store, w.project, { sha: SHA_1, results: [skippedResult()] });
    const text = `The session cookie check did not pass in [${run.id}]; it was not run. See [${run.id}] for details.`;
    const [reply] = await answer(w, text);
    expect(reply).toMatchObject({ source: 'model', content: text });
  });

  it('counts a citation of a record that was not sent with the question as no citation', () => {
    const w = world();
    const sent = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const notSent = addRun(w.store, w.project, { sha: SHA_1, results: [skippedResult()] });
    const reports = [w.store.getRunReport(w.alice.id, sent.id)!];
    expect(checkOutcomeClaims(`It passed [${notSent.id}].`, { reports, findings: [] })).toEqual({ contradicted: 0, unverified: 1 });
    expect(checkOutcomeClaims(`It passed [${sent.id}].`, { reports, findings: [] })).toEqual({ contradicted: 1, unverified: 0 });
    expect(checkOutcomeClaims(`It failed [${sent.id}].`, { reports, findings: [] })).toEqual({ contradicted: 0, unverified: 0 });
  });
});
