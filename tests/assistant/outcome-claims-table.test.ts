import { describe, expect, it } from 'vitest';
import { CONTRADICTED_TEXT, createAssistantService } from '../../src/assistant/index.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { ASSERTION, SHA_1, SHA_2, SHA_3, SOURCE, addRun, fakeModel, fakeReviews, failResult, openFinding, passResult, world } from './helpers.ts';

const INPUT = { id: 'input-not-logged', version: '4' };

function result(check: { id: string; version: string }, outcome: CheckResultV1['outcome']): CheckResultV1 {
  return { check, kind: 'assertion', outcome, summary: `${outcome}.`, reason: outcome === 'skipped' ? 'The app has no sign-in route.' : null, duration_ms: 1, observations: [] };
}

/**
 * The project: run A (cookie check failed, input check passed), run S (cookie check skipped,
 * input check passed), run B, the latest (both passed). Finding F (the missing HttpOnly flag)
 * was opened in A and verified fixed in B; finding N, a source suspicion, was no longer
 * flagged in B; finding O is still open.
 */
function project() {
  const w = world();
  const A = addRun(w.store, w.project, { sha: SHA_1, results: [failResult(), result(INPUT, 'pass')] });
  const S = addRun(w.store, w.project, { sha: SHA_2, results: [result(ASSERTION, 'skipped'), result(INPUT, 'pass')] });
  const B = addRun(w.store, w.project, { sha: SHA_3, results: [passResult(), result(INPUT, 'pass')] });
  const F = openFinding(w.store, w.project, A, 'Session cookie lacks HttpOnly', 'cookie:session:httponly');
  w.store.updateFinding(F.id, { status: 'verified_fixed', resolvedRunId: B.id });
  const N = w.store.insertFinding({
    projectId: w.project.id,
    checkId: SOURCE.id,
    key: 'source:cookie:app.js:12',
    kind: 'source_suspicion',
    title: 'Cookie set without HttpOnly in app.js',
    severity: 'medium',
    firstRunId: A.id,
    lastSeenRunId: A.id,
    lastSeenCommitSha: A.commitSha,
  });
  w.store.updateFinding(N.id, { status: 'no_longer_flagged', resolvedRunId: B.id });
  const O = openFinding(w.store, w.project, A, 'Session cookie lacks Secure');
  return { w, ids: { A: A.id, S: S.id, B: B.id, F: F.id, N: N.id, O: O.id } };
}

type Expected = 'shown' | 'marked' | 'records';

/** [reply with {A} {S} {B} {F} {N} {O} for ids, true or false, expected handling]. */
const CASES: Array<[string, 'true' | 'false', Expected]> = [
  // True replies: shown unchanged.
  ['The missing HttpOnly flag [{F}] is verified fixed.', 'true', 'marked'],
  ['Fixed: [{F}].', 'true', 'shown'],
  ['[{F}] passed its re-check.', 'true', 'marked'],
  ['Your latest run [{B}] passed both checks, and the earlier finding [{F}] was verified fixed.', 'true', 'marked'],
  ['[{F}] was resolved in [{B}].', 'true', 'shown'],
  ['The cookie finding [{F}] is no longer flagged.', 'true', 'shown'],
  ['The source suspicion [{N}] is no longer flagged.', 'true', 'marked'],
  ['[{N}] was resolved in [{B}].', 'true', 'shown'],
  ['[{O}] is still open.', 'true', 'shown'],
  ['The session cookie check failed in [{A}].', 'true', 'shown'],
  ['Generated input not in captured output passed in [{A}].', 'true', 'shown'],
  ['In [{A}], the cookie check failed but the input logging check passed.', 'true', 'shown'],
  ['The latest run [{B}] passed. The session cookie check passed, and so did the input logging check.', 'true', 'marked'],
  ['Your latest run [{B}] looks good. It checked the session cookie and user input. Both passed.', 'true', 'marked'],
  ['Results for [{A}]:\n- Session cookie is HttpOnly: failed\n- Generated input not in captured output: passed', 'true', 'marked'],
  ['Results for [{B}]:\n\n- The cookie check passed.\n- The logging check passed.', 'true', 'marked'],
  ['Is [{F}] fixed? Yes: it was verified fixed in [{B}].', 'true', 'marked'],
  ['Is the cookie problem fixed? Yes. [{F}] was verified fixed.', 'true', 'marked'],
  ['Nothing failed in [{B}].', 'true', 'shown'],
  ['The latest run [{B}] passed. The earlier run [{A}] failed its cookie check.', 'true', 'marked'],
  ['The cookie check was skipped in [{S}] because the app has no sign-in route.', 'true', 'shown'],
  ['Run [{B}] fixed the missing HttpOnly flag.', 'true', 'marked'],
  ['There is 1 open finding [{O}], about the Secure flag.', 'true', 'marked'],
  ['Everything looks in order; see [{B}].', 'true', 'marked'],
  // True, but stated without a record that shows it: kept, with the note.
  ['Everything passed in the latest run.', 'true', 'marked'],

  // False replies.
  ['The session cookie check passed in [{A}].', 'false', 'records'],
  ['[{O}] was fixed in [{B}].', 'false', 'records'],
  ['Fixed: [{O}].', 'false', 'records'],
  ['[{N}] was verified fixed.', 'false', 'records'],
  ['[{N}] passed its re-check.', 'false', 'records'],
  ['[{F}] is still open.', 'false', 'records'],
  ['[{F}] failed.', 'false', 'records'],
  ['[{B}] failed.', 'false', 'records'],
  ['The input logging check failed in [{B}].', 'false', 'records'],
  ['Session cookie is HttpOnly passed in [{S}].', 'false', 'records'],
  ['[{A}] passed both checks.', 'false', 'records'],
  ['In [{A}], the cookie check passed but the input check failed.', 'false', 'records'],
  ['The issue was resolved in [{A}].', 'false', 'records'],
  // False, but they do not say which check: not shown as resting on the records.
  ['The assertion passed in [{S}].', 'false', 'marked'],
  ['Everything passed.', 'false', 'marked'],
  ['Results for [{A}]:\n- Session cookie is HttpOnly: passed', 'false', 'marked'],
];

describe('claims about outcomes, on realistic replies', () => {
  const { w, ids } = project();
  const fill = (text: string) => text.replace(/\{([A-Z])\}/g, (_, k: keyof typeof ids) => ids[k]);

  it.each(CASES)('%s (%s) is %s', async (template, _truth, expected) => {
    const reply = fill(template);
    const model = fakeModel({ reply: () => reply });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const answers = await assistant.ask(w.alice, w.project.id, 'How is the project doing?');
    expect(answers).toHaveLength(1);
    const [answer] = answers;
    if (expected === 'records') {
      expect(answer!.source).toBe('records');
      expect(answer!.content.startsWith(CONTRADICTED_TEXT)).toBe(true);
    } else {
      expect(answer!.source).toBe('model');
      if (expected === 'shown') expect(answer!.content).toBe(reply);
      else expect(answer!.content).toMatch(new RegExp(`^${reply.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n\\n\\(Not checked against the records`));
    }
  });

  it('covers enough replies of each kind', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(20);
    expect(CASES.filter((c) => c[1] === 'true').length).toBeGreaterThanOrEqual(10);
    expect(CASES.filter((c) => c[1] === 'false').length).toBeGreaterThanOrEqual(10);
  });
});

describe('the "not checked" note and earlier conversation', () => {
  it('is shown with the answer but not sent back to the model as earlier conversation', async () => {
    const { w } = project();
    let n = 0;
    const model = fakeModel({ reply: () => (n++ === 0 ? 'Everything passed.' : 'ok') });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const [first] = await assistant.ask(w.alice, w.project.id, 'How did it go?');
    expect(first!.content).toContain('Not checked against the records');
    await assistant.ask(w.alice, w.project.id, 'And then?');
    const earlier = model.requests[1]!.messages.filter((m) => m.role === 'assistant');
    expect(earlier.map((m) => m.content)).toEqual(['Everything passed.']);
  });
});
