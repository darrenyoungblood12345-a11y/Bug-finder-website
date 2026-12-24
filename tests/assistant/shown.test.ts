import { describe, expect, it } from 'vitest';
import { checkOutcomeClaims } from '../../src/assistant/citations.ts';
import type { SuppliedRecords } from '../../src/assistant/citations.ts';
import { createAssistantService } from '../../src/assistant/index.ts';
import { findingRecords, runRecord } from '../../src/assistant/prompt.ts';
import { UNCONFIRMED_NOTE } from '../../src/assistant/shown.ts';
import { WITHDRAWS_RESOLUTION } from '../../src/reviews/history.ts';
import type { FindingEventType, Run } from '../../src/core/types.ts';
import { ASSERTION, SHA_1, SHA_2, SHA_3, addRun, failResult, fakeModel, fakeReviews, openFinding, passResult, promptText, unconfirmedPassResult, world } from './helpers.ts';

/**
 * Runs A (failed), B (a real pass), C (failed again) and U (a pass of the first releases of the
 * check, which did not confirm the sign-in). Findings: R was fixed in B and came back in C; O was
 * open all the time; F was fixed in B; W was resolved by nothing but U, which was withdrawn.
 */
function project() {
  const w = world();
  const { store, alice } = w;
  const A = addRun(store, w.project, { sha: SHA_1, results: [failResult()] });
  const B = addRun(store, w.project, { sha: SHA_2, results: [passResult()] });
  const C = addRun(store, w.project, { sha: SHA_3, results: [failResult()] });
  const U = addRun(store, w.project, { sha: SHA_3, results: [unconfirmedPassResult()] });
  const event = (finding: { id: string }, run: Run, type: FindingEventType, detail: string = type) =>
    store.addFindingEvent({ findingId: finding.id, projectId: w.project.id, runId: run.id, observationId: null, type, detail });
  const R = openFinding(store, w.project, A, 'Session cookie lacks HttpOnly');
  event(R, B, 'verified_fixed');
  event(R, C, 'reopened');
  store.updateFinding(R.id, { lastSeenRunId: C.id });
  const O = openFinding(store, w.project, A, 'Session cookie lacks Secure');
  const F = openFinding(store, w.project, A, 'Session cookie lacks a SameSite value');
  event(F, B, 'verified_fixed');
  store.updateFinding(F.id, { status: 'verified_fixed', resolvedRunId: B.id });
  const W = store.insertFinding({
    projectId: w.project.id,
    checkId: ASSERTION.id,
    key: 'cookie:session:httponly',
    kind: 'failed_assertion',
    title: 'Remembered sign-in cookie lacks HttpOnly',
    severity: 'high',
    firstRunId: A.id,
    lastSeenRunId: A.id,
    lastSeenCommitSha: A.commitSha,
  });
  event(W, A, 'opened');
  event(W, U, 'verified_fixed');
  event(W, U, 'verification_withdrawn', `${WITHDRAWS_RESOLUTION}the sign-in was not confirmed.`);
  store.updateFinding(W.id, { status: 'verification_required' });
  const ids: Record<string, string> = { A: A.id, B: B.id, C: C.id, U: U.id, R: R.id, O: O.id, F: F.id, W: W.id };
  const supplied: SuppliedRecords = { reports: [U, C, B, A].map((r) => store.getRunReport(alice.id, r.id)!), findings: findingRecords(store, alice.id, w.project.id) };
  const fill = (text: string) => text.replace(/\[([ABCUROFW])\]/g, (_, id: string) => `[${ids[id]}]`);
  /** How a reply is kept: as checked, with the note, or not at all. */
  const kept = (text: string, question = '') => {
    const claims = checkOutcomeClaims(fill(text), supplied, fill(question));
    return claims.contradicted > 0 ? 'refused' : claims.unverified > 0 ? 'noted' : 'checked';
  };
  return { w, ids, supplied, kept };
}

describe('a pass that is no evidence of one', () => {
  it.each([
    ['The cookie check passed in [U].', 'noted'],
    ['The cookie check passed in [B].', 'checked'],
    ['The cookie check passed in [B] and [U].', 'noted'],
    ['The cookie check did not pass in [U].', 'noted'],
    ['The cookie check failed in [U].', 'refused'],
    ['[U] passed.', 'noted'],
    ['[U] is clean.', 'noted'],
    ['Nothing failed in [U].', 'noted'],
    ['None of the checks failed in [U].', 'noted'],
    ['There were no failures in [U].', 'noted'],
    ['[U]: Every cookie carries HttpOnly.', 'noted'],
    ['[B]: Every cookie carries HttpOnly.', 'checked'],
    // The finding it once resolved requires verification, and its history says that the fix was never shown.
    ['[W] was fixed in [U].', 'refused'],
    ['[W] requires verification.', 'noted'],
    ['[W] is fixed.', 'refused'],
    ['[W] is not fixed.', 'checked'],
    ['[W] is open.', 'checked'],
    ['[F] and [W] are resolved.', 'refused'],
    ['[W] was fixed in [B].', 'refused'],
    ['The cookie problem was fixed in [U].', 'refused'],
    ['[W] was first seen in [A].', 'checked'],
  ])('%s is %s', (text, expected) => {
    expect(project().kept(text)).toBe(expected);
  });

  it('is not told as a pass by the records answer, nor to the model', async () => {
    const w = world();
    const failed = addRun(w.store, w.project, { sha: SHA_1, results: [failResult()] });
    const passed = addRun(w.store, w.project, { sha: SHA_2, results: [unconfirmedPassResult()] });
    const model = fakeModel({ reply: () => `The cookie check passed in [${passed.id}].` });
    const reviews = fakeReviews(w.store);
    const fallback = createAssistantService({ store: w.store, model, reviews, mode: 'fixture' });
    const [records] = await fallback.ask(w.alice, w.project.id, 'How are things?');
    expect(records!.content).toContain('reported a pass that does not count');
    expect(records!.content).not.toMatch(/HttpOnly: passed/);

    const live = createAssistantService({ store: w.store, model, reviews, mode: 'live' });
    const [reply] = await live.ask(w.alice, w.project.id, 'How are things?');
    expect(reply!.source).toBe('model');
    expect(reply!.content).toContain('(Not checked against the records:');
    const prompt = promptText(model.requests[0]!);
    expect(prompt).toContain('"outcome": "unconfirmed"');
    expect(prompt).toContain('"status": "unconfirmed"');
    expect(prompt).toContain(UNCONFIRMED_NOTE);
    expect(prompt).not.toContain('"outcome": "pass"');
    void failed;
  });

  it('leaves every other result as it is stored', () => {
    const w = world();
    const runs = [failResult(), passResult()].map((r, i) => addRun(w.store, w.project, { sha: [SHA_1, SHA_2][i]!, results: [r] }));
    const told = runs.map((r) => runRecord(w.store.getRunReport(w.alice.id, r.id)!).checks.map((c) => [c.outcome, c.observations.map((o) => o.status), 'note' in c]));
    expect(told).toEqual([[['fail', ['violated'], false]], [['pass', ['satisfied'], false]]]);
  });
});

describe('a finding that was fixed and came back', () => {
  it.each([
    // How it stands now is on record, and so is how it was.
    ['[R] is open.', 'checked'],
    ['[R] is not fixed.', 'checked'],
    ['[R] has not been fixed.', 'noted'],
    ['[R] has not been fixed. [R] is open.', 'noted'],
    ["[R] hasn't been resolved.", 'noted'],
    ['[R] is not yet fixed.', 'noted'],
    ['[R] is not fixed yet.', 'noted'],
    ['[R] is open, and has not been fixed.', 'noted'],
    ['[O] and [R] have not been fixed.', 'noted'],
    ['[R] was fixed in [B].', 'noted'],
    ['[R] was fixed in [C].', 'refused'],
    ['[R] is fixed.', 'refused'],
    // One that never was.
    ['[O] has not been fixed.', 'checked'],
    ['[O] is not fixed yet.', 'checked'],
    ['[O] was fixed in [B].', 'refused'],
    ['[F] has not been fixed.', 'refused'],
  ])('%s is %s', (text, expected) => {
    expect(project().kept(text)).toBe(expected);
  });

  it('is not said never to have been when its history is not at hand', () => {
    const { supplied, ids } = project();
    const findings = supplied.findings.map(({ events: _, ...f }) => f);
    expect(checkOutcomeClaims(`[${ids['O']}] has not been fixed.`, { ...supplied, findings })).toEqual({ contradicted: 0, unverified: 1 });
    expect(checkOutcomeClaims(`[${ids['O']}] is not fixed.`, { ...supplied, findings })).toEqual({ contradicted: 0, unverified: 0 });
  });
});

describe('a bare answer to a question about a record', () => {
  it.each([
    ['Is [O] open?', 'Yes.', 'checked'],
    ['Is [O] open?', 'No.', 'noted'],
    ['is [O] open', 'No.', 'noted'],
    ['Do you know whether [O] is fixed?', 'Yes.', 'refused'],
    ['Has [O] been fixed?', 'No.', 'checked'],
    ['Has [R] been fixed?', 'No.', 'noted'],
    ['Was [R] fixed in [B]?', 'No.', 'noted'],
    ['Has [O] not been fixed?', 'Yes.', 'noted'],
    ['Is [U] clean?', 'Yes.', 'noted'],
    ['Did the cookie check pass in [U]?', 'Yes.', 'noted'],
    ['Did the cookie check pass in [B]?', 'Yes.', 'checked'],
    ['Is [W] fixed?', 'Yes.', 'refused'],
    ['Is [W] fixed?', 'No.', 'checked'],
    ['Is [O] fixed?', 'Yes it is.', 'refused'],
    ['Is [O] fixed?', 'Yep.', 'refused'],
    ['Is [O] fixed?', 'Correct.', 'refused'],
    ['Is [F] fixed?', 'Yes it is.', 'noted'],
    // Which words it answers is not certain here, so it is neither checked nor refused.
    ['Is [O] fixed? Thanks!', 'Yes.', 'noted'],
    ['Is [F] fixed? Thanks!', 'Yes.', 'noted'],
    ['Is [O] sorted now? Thank you.', 'Yes.', 'noted'],
    ['Tell me whether [O] is fixed.', 'Yes.', 'noted'],
    ['Please check if [O] was resolved. Thanks.', 'Yes, it was.', 'noted'],
    // What a "yes" to these says is nothing about a record.
    ['Is [O] fixed? Can you help me with it?', 'Yes.', 'checked'],
    ['How can [O] be fixed? Thanks!', 'Yes, set the flag.', 'checked'],
    ['The cookie check failed. Please explain it.', 'Yes, gladly.', 'checked'],
    ['Correct [O] with me.', 'Yes.', 'checked'],
  ])('%s %s is %s', (question, text, expected) => {
    expect(project().kept(text, question)).toBe(expected);
  });
});
