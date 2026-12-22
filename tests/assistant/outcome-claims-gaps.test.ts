import { describe, expect, it } from 'vitest';
import { checkOutcomeClaims } from '../../src/assistant/citations.ts';
import { CONTRADICTED_TEXT, createAssistantService } from '../../src/assistant/index.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { ASSERTION, SHA_1, SHA_2, SHA_3, SOURCE, addRun, fakeModel, fakeReviews, openFinding, world } from './helpers.ts';

const INPUT = { id: 'input-not-logged', version: '1' };

function result(check: { id: string; version: string }, outcome: CheckResultV1['outcome'], kind: CheckResultV1['kind'] = 'assertion'): CheckResultV1 {
  return { check, kind, outcome, summary: `${outcome}.`, reason: null, duration_ms: 1, observations: [] };
}

/**
 * Sent with the question: run A (cookie check failed, input check passed, source check flagged),
 * run B (all passed, nothing flagged), finding F (cookie, verified fixed in B), finding O
 * (cookie, open). Not sent: run U (cookie check failed) and finding V (open).
 */
function project() {
  const w = world();
  const A = addRun(w.store, w.project, { sha: SHA_1, results: [result(ASSERTION, 'fail'), result(INPUT, 'pass'), result(SOURCE, 'flagged', 'source_review')] });
  const U = addRun(w.store, w.project, { sha: SHA_2, results: [result(ASSERTION, 'fail')] });
  const B = addRun(w.store, w.project, { sha: SHA_3, results: [result(ASSERTION, 'pass'), result(INPUT, 'pass'), result(SOURCE, 'nothing_flagged', 'source_review')] });
  const F = openFinding(w.store, w.project, A, 'Session cookie lacks HttpOnly');
  w.store.updateFinding(F.id, { status: 'verified_fixed', resolvedRunId: B.id });
  const O = openFinding(w.store, w.project, A, 'Session cookie lacks Secure');
  const V = openFinding(w.store, w.project, A, 'Session cookie lacks a SameSite value');
  const ids = { A: A.id, U: U.id, B: B.id, F: F.id, O: O.id, V: V.id };
  const reports = [B, A].map((r) => w.store.getRunReport(w.alice.id, r.id)!);
  const findings = [F, O].map((x) => {
    const f = w.store.getFinding(w.alice.id, x.id)!.finding;
    return { id: f.id, status: f.status, resolvedRunId: f.resolvedRunId, check: f.checkId, title: f.title };
  });
  return { w, ids, supplied: { reports, findings } };
}

type Expected = 'checked' | 'unverified' | 'contradicted';

const CASES: Array<[string, Expected]> = [
  // A record that was not sent settles nothing, also beside one that was.
  ['Session cookie is HttpOnly passed in [{B}] and [{U}].', 'unverified'],
  ['[{F}] and [{V}] are fixed.', 'unverified'],
  ['[{V}] was fixed in [{B}].', 'unverified'],
  ['[{F}] was fixed in [{U}].', 'unverified'],
  ['[{O}], last seen in [{U}], is still open.', 'checked'],
  // A finding of another check than the one named.
  ['The input check passed [{F}].', 'unverified'],
  ['The input check failed [{O}].', 'unverified'],
  ['The input logging problem was fixed [{F}].', 'unverified'],
  ['The missing HttpOnly flag was fixed [{F}].', 'checked'],
  // Statuses as the records spell them, and emphasis with underscores.
  ['[{O}] is verified_fixed.', 'contradicted'],
  ['Status of [{O}]: no_longer_flagged', 'contradicted'],
  ['[{F}] is verified_fixed.', 'checked'],
  ['The cookie check _passed_ in [{A}].', 'contradicted'],
  ['The log line login_failed appears in [{B}].', 'checked'],
  // "Open" as a label.
  ['[{F}]: open', 'contradicted'],
  ['Open finding: [{F}].', 'contradicted'],
  ['- [{O}]: open', 'checked'],
  ['[{F}] was fixed, so the only open finding is [{O}].', 'checked'],
  ['[{F}] was fixed leaving 1 open finding.', 'checked'],
  // Other plain words for the same claims.
  ['[{O}] is closed.', 'contradicted'],
  ['[{O}] has been remediated.', 'contradicted'],
  ['[{F}] was closed in [{B}].', 'checked'],
  ['[{O}] has not been closed.', 'checked'],
  ['The connection was closed in [{B}].', 'checked'],
  ['The cookie check succeeded in [{A}].', 'contradicted'],
  ['The sign-in succeeded in [{A}], but Session cookie is HttpOnly failed.', 'checked'],
  ['There were no failures in [{A}].', 'contradicted'],
  ['There were no failures in [{B}].', 'checked'],
  // Verdicts of source reviews.
  ['Nothing was flagged in [{A}].', 'contradicted'],
  ['The source check flagged no issues in [{A}].', 'contradicted'],
  ['The source check flagged nothing in [{B}].', 'checked'],
  ['The source check flagged nothing new in [{A}].', 'checked'],
  // "The cookie check" can be the lab check or the source check: neither passed.
  ['The cookie check passed in [{A}].', 'contradicted'],
  // A bare answer states what was asked.
  ['Is [{O}] fixed? Yes.', 'contradicted'],
  ['Is [{O}] fixed?\n\nYes, it is.', 'contradicted'],
  ['Is [{F}] fixed? No.', 'contradicted'],
  ['Is [{F}] fixed? Yes.', 'checked'],
  ['Is [{O}] fixed? No.', 'checked'],
  ['Did the cookie check pass in [{A}]? Yes.', 'contradicted'],
  ['Can [{O}] be fixed? Yes, by setting httpOnly.', 'checked'],
];

describe('claims that a cited record does not show', () => {
  const { w, ids, supplied } = project();
  const fill = (text: string) => text.replace(/\{([A-Z])\}/g, (_, k: keyof typeof ids) => ids[k]);
  const outcome = (text: string, question?: string): Expected => {
    const c = checkOutcomeClaims(fill(text), supplied, question === undefined ? undefined : fill(question));
    return c.contradicted > 0 ? 'contradicted' : c.unverified > 0 ? 'unverified' : 'checked';
  };

  it.each(CASES)('%s is %s', (text, expected) => {
    expect(outcome(text)).toBe(expected);
  });

  it.each<[string, string, Expected]>([
    ['Is [{O}] fixed?', 'Yes.', 'contradicted'],
    ['Is [{F}] fixed?', 'Yes.', 'checked'],
    ['Is the cookie problem fixed?', 'Yes.', 'unverified'],
    ['Is the cookie problem fixed?', 'Yes.\n\n[{F}] was verified fixed.', 'checked'],
    ['How can [{O}] be fixed?', 'Yes, set the Secure flag.', 'checked'],
    ['Tell me about [{O}].', 'Yes.', 'checked'],
  ])('asked "%s", the answer "%s" is %s', (question, text, expected) => {
    expect(outcome(text, question)).toBe(expected);
  });

  it('gives the records answer when a bare "yes" to the user is contradicted', async () => {
    const model = fakeModel({ reply: () => 'Yes.' });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const [answer] = await assistant.ask(w.alice, w.project.id, `Is [${ids.O}] fixed?`);
    expect(answer!.source).toBe('records');
    expect(answer!.content.startsWith(CONTRADICTED_TEXT)).toBe(true);
  });
});
