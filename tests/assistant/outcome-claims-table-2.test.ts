import { describe, expect, it } from 'vitest';
import { checkOutcomeClaims } from '../../src/assistant/citations.ts';
import { CONTRADICTED_TEXT, createAssistantService } from '../../src/assistant/index.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { ASSERTION, SHA_1, SHA_2, SHA_3, SOURCE, addRun, fakeModel, fakeReviews, failResult, openFinding, passResult, world } from './helpers.ts';

const INPUT = { id: 'input-not-logged', version: '4' };

function result(check: { id: string; version: string }, outcome: CheckResultV1['outcome']): CheckResultV1 {
  return { check, kind: 'assertion', outcome, summary: `${outcome}.`, reason: null, duration_ms: 1, observations: [] };
}

/**
 * Run P1: cookie check failed, input check passed. P2: both failed. P3, the latest: cookie
 * check passed, input check failed. Finding Fc (cookie) was verified fixed in P3; finding Fi
 * (input logging) is open; Ns, a source suspicion, was no longer flagged in P3.
 */
function project() {
  const w = world();
  const P1 = addRun(w.store, w.project, { sha: SHA_1, results: [failResult(), result(INPUT, 'pass')] });
  const P2 = addRun(w.store, w.project, { sha: SHA_2, results: [failResult(), result(INPUT, 'fail')] });
  const P3 = addRun(w.store, w.project, { sha: SHA_3, results: [passResult(), result(INPUT, 'fail')] });
  const Fc = openFinding(w.store, w.project, P1, 'Session cookie lacks HttpOnly', 'cookie:session:httponly');
  w.store.updateFinding(Fc.id, { status: 'verified_fixed', resolvedRunId: P3.id });
  const Fi = w.store.insertFinding({
    projectId: w.project.id,
    checkId: INPUT.id,
    key: 'input:/signup:email',
    kind: 'failed_assertion',
    title: 'Form input written to the app log',
    severity: 'high',
    firstRunId: P2.id,
    lastSeenRunId: P3.id,
    lastSeenCommitSha: P3.commitSha,
  });
  w.store.addFindingEvent({ findingId: Fi.id, projectId: w.project.id, runId: P2.id, observationId: null, type: 'opened', detail: 'First seen.' });
  const Ns = w.store.insertFinding({
    projectId: w.project.id,
    checkId: SOURCE.id,
    key: 'source:cookie:app.js:12',
    kind: 'source_suspicion',
    title: 'Cookie set without HttpOnly in app.js',
    severity: 'medium',
    firstRunId: P1.id,
    lastSeenRunId: P2.id,
    lastSeenCommitSha: P2.commitSha,
  });
  w.store.updateFinding(Ns.id, { status: 'no_longer_flagged', resolvedRunId: P3.id });
  return { w, ids: { P1: P1.id, P2: P2.id, P3: P3.id, Fc: Fc.id, Fi: Fi.id, Ns: Ns.id } };
}

type Expected = 'shown' | 'marked' | 'records';

/** [reply with {P1} {P2} {P3} {Fc} {Fi} {Ns} for ids, true or false, expected handling]. */
const CASES: Array<[string, 'true' | 'false', Expected]> = [
  // One record that supports a claim does not cancel others that contradict it.
  ['Both {Fc} and {Fi} have been fixed.', 'false', 'records'],
  ['Both findings, {Fi} and {Fc}, were resolved in {P3}.', 'false', 'records'],
  ['Compared with {P1}, the input check now passes in {P3}.', 'false', 'records'],
  ['[{Fi}] and [{Fc}] were both verified fixed.', 'false', 'records'],
  ['The findings [{Fc}], [{Ns}] and [{Fi}] are resolved.', 'false', 'records'],
  ['Unlike [{P2}], [{P3}] passed the input logging check.', 'false', 'records'],
  ['The cookie check passed in [{P1}] and [{P3}].', 'false', 'records'],
  ['Both checks passed in [{P3}].', 'false', 'records'],
  ['[{P3}] passed and [{P2}] passed.', 'false', 'records'],
  ['The input check passed in [{P3}] and so did the cookie check.', 'false', 'records'],
  // A check named by its id, which contains "not".
  ['input-not-logged passed in {P3}.', 'false', 'records'],
  ['The input-not-logged check passed in both {P2} and {P3}.', 'false', 'records'],
  ['`input-not-logged` passed in [{P3}].', 'false', 'records'],
  ['In [{P2}], input-not-logged passed.', 'false', 'records'],
  // Negated claims, read as the opposite claim.
  ['The cookie check did not fail in {P2}.', 'false', 'records'],
  ['{Fi} is not open anymore.', 'false', 'records'],
  ['The logging check no longer fails in {P3}.', 'false', 'records'],
  ['[{Fc}] has not been fixed.', 'false', 'records'],
  ['[{Fi}] is no longer open.', 'false', 'records'],
  ["The input logging check didn't fail in [{P3}].", 'false', 'records'],
  ['The session cookie check did not pass in [{P3}].', 'false', 'records'],
  ['Nothing failed in [{P3}].', 'false', 'records'],
  ['[{Ns}] was not resolved.', 'false', 'records'],
  ["The cookie check hasn't passed since [{P2}].", 'false', 'records'],
  // The run a fix or a resolution is tied to.
  ['{Fc} was fixed in {P2}.', 'false', 'records'],
  ['[{Fc}] was verified fixed in [{P1}].', 'false', 'records'],
  ['Run [{P2}] fixed the session cookie problem.', 'false', 'records'],
  ['{P3} resolved the input logging problem.', 'false', 'marked'],
  ['[{P3}] fixed the input logging finding.', 'false', 'marked'],
  // A claim carried onto an elided clause.
  ['The cookie finding {Fc} was fixed in {P3}; the logging finding {Fi} was too.', 'false', 'records'],
  ['The cookie check passed in [{P3}], and the input check did as well.', 'false', 'records'],
  ['[{Fc}] is resolved. [{Fi}] is too.', 'false', 'records'],
  // Plural claims about checks named together: not settled, so not shown as checked.
  ['The cookie and input checks passed in [{P3}].', 'false', 'marked'],
  ['Every finding was fixed in [{P3}].', 'false', 'records'],
  ['[{Fi}] is fixed, as [{P3}] shows.', 'false', 'records'],
  ['Neither check failed in [{P3}].', 'false', 'records'],

  // True replies.
  ['[{Fi}] is not fixed yet; it still fails in [{P3}].', 'true', 'marked'],
  ['Did {P3} pass? Partly: the cookie check passed and the input check failed.', 'true', 'marked'],
  ['Since {P2}, the cookie check has started passing, although the logging check keeps failing.', 'true', 'marked'],
  ['[{Fc}] was fixed in [{P3}].', 'true', 'shown'],
  ['Both [{Fc}] and [{Ns}] were resolved in [{P3}].', 'true', 'shown'],
  ['The input-not-logged check failed in [{P2}] and [{P3}].', 'true', 'shown'],
  ['input-not-logged passed in [{P1}].', 'true', 'shown'],
  ['The cookie check did not pass in [{P2}].', 'true', 'shown'],
  ['[{Fi}] is still open; it has not been fixed.', 'true', 'shown'],
  ['[{Fc}] is no longer open.', 'true', 'shown'],
  ['The logging check no longer passes: it failed in [{P3}].', 'true', 'marked'],
  ['Compared with [{P1}], the input check now fails in [{P3}].', 'true', 'marked'],
  ['The cookie check failed in [{P2}] and passed in [{P3}].', 'true', 'shown'],
  ['[{P3}] fixed the missing HttpOnly flag on the session cookie.', 'true', 'marked'],
  ['The cookie finding [{Fc}] was resolved in [{P3}], and the source suspicion [{Ns}] was too.', 'true', 'marked'],
  ['Both checks failed in [{P2}].', 'true', 'shown'],
  ['In [{P3}], **the cookie check passed** but **the input check failed**.', 'true', 'shown'],
  ['- [{Fc}]: verified fixed in [{P3}]\n- [{Fi}]: still open', 'true', 'shown'],
  ['The input check has failed in every run since [{P2}].', 'true', 'marked'],
  ['None of the checks passed in [{P2}].', 'true', 'shown'],
  ['The source suspicion [{Ns}] is no longer flagged as of [{P3}].', 'true', 'marked'],
  ["[{Fi}] hasn't been resolved.", 'true', 'shown'],
  ['The cookie check failed in [{P1}], while the input check passed.', 'true', 'shown'],
  ['Is [{Fi}] fixed? No, it is still open.', 'true', 'marked'],
  ['Is the cookie problem fixed in [{P2}]? No: [{Fc}] was fixed later, in [{P3}].', 'true', 'marked'],
  ['The input logging check failed in [{P3}], though the cookie check passed.', 'true', 'shown'],
  ['Run [{P3}]: the cookie check passed; however, the input check failed.', 'true', 'marked'],
  ['In [{P3}], the cookie check passed, the input check failed.', 'true', 'shown'],
  ['[{Fc}] was opened in [{P1}]; it was fixed in [{P3}].', 'true', 'shown'],
  ['The cookie finding [{Fc}] was fixed in [{P3}], after failing in [{P1}] and [{P2}].', 'true', 'marked'],
  ['[{P3}] resolved [{Fc}] and [{Ns}].', 'true', 'shown'],
  ['Since [{P1}], the input check has stopped passing.', 'true', 'marked'],
  ['Neither check passed in [{P2}].', 'true', 'shown'],
  ['Your latest run, [{P3}], passed the cookie check but failed the input check.', 'true', 'marked'],
  // True, but a negation this reading would get backwards: kept, with the note.
  ["[{Fc}] wasn't fixed until [{P3}].", 'true', 'marked'],
];

describe('claims about outcomes, a second table', () => {
  const { w, ids } = project();
  const fill = (text: string) => text.replace(/\{([A-Za-z0-9]+)\}/g, (_, k: keyof typeof ids) => ids[k]);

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

  it('covers at least 40 new replies of each kind', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(40);
    expect(CASES.filter((c) => c[1] === 'true').length).toBeGreaterThanOrEqual(20);
    expect(CASES.filter((c) => c[1] === 'false').length).toBeGreaterThanOrEqual(20);
  });
});

describe('a "not checked" note the model wrote itself', () => {
  it('is removed, so the stored reply carries the note only when the checker added it', async () => {
    const { w, ids } = project();
    const note = '(Not checked against the records: 1 statement(s) about a verdict or a resolution cite no record sent with this question.)';
    const model = fakeModel({ reply: () => `[${ids.Fc}] was fixed in [${ids.P3}].\n\n${note}` });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const [answer] = await assistant.ask(w.alice, w.project.id, 'Is it fixed?');
    expect(answer).toMatchObject({ source: 'model', content: `[${ids.Fc}] was fixed in [${ids.P3}].` });
  });

  it('is replaced by the checker\'s own when a statement really is unchecked', async () => {
    const { w } = project();
    const note = '(Not checked against the records: 7 statement(s) about a verdict or a resolution cite no record sent with this question.)';
    const model = fakeModel({ reply: () => `Everything passed.\n\n${note}` });
    const assistant = createAssistantService({ store: w.store, model, reviews: fakeReviews(w.store), mode: 'live' });
    const [answer] = await assistant.ask(w.alice, w.project.id, 'How did it go?');
    expect(answer!.content).toBe(
      'Everything passed.\n\n(Not checked against the records: this reply says things this check could not confirm from records it cites. Open any record it links to see what that record shows.)',
    );
  });
});

describe('checking a very large reply', () => {
  const supplied = () => {
    const { w, ids } = project();
    const reports = [ids.P3, ids.P2, ids.P1].map((id) => w.store.getRunReport(w.alice.id, id)!);
    const findings = [ids.Fc, ids.Fi, ids.Ns].map((id) => {
      const f = w.store.getFinding(w.alice.id, id)!.finding;
      return { id: f.id, status: f.status, resolvedRunId: f.resolvedRunId, check: f.checkId, title: f.title };
    });
    return { records: { reports, findings }, ids };
  };

  it('takes linear time on 200 KB of hostile, whitespace-heavy text', () => {
    const { records, ids } = supplied();
    const inputs = [
      ' '.repeat(200_000),
      `${'a'.repeat(10)}${' '.repeat(199_000)};`,
      `${' \t'.repeat(50_000)}, but ${' '.repeat(99_000)}x`,
      `x${'\n \n'.repeat(66_000)}y`,
      `[${ids.P3}] passed ${' '.repeat(100_000)} and ${'not '.repeat(25_000)} failed.`,
      `${`[${ids.Fi}] was fixed, and `.repeat(6_000)}`,
      `${'no longer '.repeat(20_000)}fails`,
    ];
    for (const input of inputs) {
      expect(input.length).toBeGreaterThan(150_000);
      const started = Date.now();
      checkOutcomeClaims(input, records);
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });

  it('counts claims past the part it reads as not checked', () => {
    const { records, ids } = supplied();
    const text = `${'Fine. '.repeat(10_000)}[${ids.Fi}] was fixed.`;
    const claims = checkOutcomeClaims(text, records);
    expect(claims.contradicted).toBe(0);
    expect(claims.unverified).toBeGreaterThan(0);
  });
});
