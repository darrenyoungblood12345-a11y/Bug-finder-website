import { describe, expect, it } from 'vitest';
import { checkOutcomeClaims, markUnverified, withoutUnverifiedNote } from '../../src/assistant/citations.ts';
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
  w.store.updateFinding(O.id, { lastSeenRunId: U.id });
  const V = openFinding(w.store, w.project, A, 'Session cookie lacks a SameSite value');
  const ids = { A: A.id, U: U.id, B: B.id, F: F.id, O: O.id, V: V.id };
  const reports = [B, A].map((r) => w.store.getRunReport(w.alice.id, r.id)!);
  const findings = [F, O].map((x) => {
    const f = w.store.getFinding(w.alice.id, x.id)!.finding;
    return { id: f.id, status: f.status, resolvedRunId: f.resolvedRunId, check: f.checkId, title: f.title, firstRunId: f.firstRunId, lastSeenRunId: f.lastSeenRunId };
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
  ['The log line login_failed appears in [{B}].', 'unverified'],
  // "Open" as a label.
  ['[{F}]: open', 'contradicted'],
  ['Open finding: [{F}].', 'contradicted'],
  ['- [{O}]: open', 'checked'],
  ['[{F}] was fixed, so the only open finding is [{O}].', 'checked'],
  ['[{F}] was fixed leaving 1 open finding.', 'unverified'],
  // Other plain words for the same claims.
  ['[{O}] is closed.', 'contradicted'],
  ['[{O}] has been remediated.', 'contradicted'],
  ['[{F}] was closed in [{B}].', 'checked'],
  ['[{O}] has not been closed.', 'checked'],
  ['The connection was closed in [{B}].', 'unverified'],
  ['The cookie check succeeded in [{A}].', 'contradicted'],
  ['The sign-in succeeded in [{A}], but Session cookie is HttpOnly failed.', 'unverified'],
  ['There were no failures in [{A}].', 'contradicted'],
  ['There were no failures in [{B}].', 'checked'],
  // Verdicts of source reviews.
  ['Nothing was flagged in [{A}].', 'contradicted'],
  ['The source check flagged no issues in [{A}].', 'contradicted'],
  ['The source check flagged nothing in [{B}].', 'checked'],
  ['The source check flagged nothing new in [{A}].', 'unverified'],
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

/**
 * Run A: cookie check failed, input check passed, source check flagged. Run Z: cookie and input
 * failed, source flagged. Run B: both lab checks passed, nothing flagged. Finding F was verified
 * fixed in B, and finding O is open.
 */
function threeRuns() {
  const w = world();
  const run = (sha: string, cookie: CheckResultV1['outcome'], input: CheckResultV1['outcome'], source: CheckResultV1['outcome']) =>
    addRun(w.store, w.project, { sha, results: [result(ASSERTION, cookie), result(INPUT, input), result(SOURCE, source, 'source_review')] });
  const A = run(SHA_1, 'fail', 'pass', 'flagged');
  const Z = run(SHA_2, 'fail', 'fail', 'flagged');
  const B = run(SHA_3, 'pass', 'pass', 'nothing_flagged');
  const F = openFinding(w.store, w.project, A, 'Session cookie lacks HttpOnly');
  w.store.updateFinding(F.id, { status: 'verified_fixed', resolvedRunId: B.id });
  const O = openFinding(w.store, w.project, A, 'Session cookie lacks Secure');
  const ids = { A: A.id, Z: Z.id, B: B.id, F: F.id, O: O.id };
  const fill = (text: string) => text.replace(/\[([AZBFO])\]/g, (_, k: keyof typeof ids) => `[${ids[k]}]`);
  let reply = '';
  const assistant = createAssistantService({ store: w.store, model: fakeModel({ reply: () => reply }), reviews: fakeReviews(w.store), mode: 'live' });
  /** How the assistant stores a reply: without a note, with the note, or replaced by the records. */
  const outcome = async (text: string, question = 'How is the project doing?'): Promise<Expected> => {
    reply = fill(text);
    const [answer] = await assistant.ask(w.alice, w.project.id, fill(question));
    if (answer!.source === 'records') return 'contradicted';
    if (answer!.content === reply) return 'checked';
    expect(answer!.content.startsWith(`${reply}\n\n(Not checked against the records: `)).toBe(true);
    return 'unverified';
  };
  return { outcome };
}

describe('other words for an outcome', () => {
  const { outcome } = threeRuns();

  it.each([
    'Run [Z] succeeded.',
    '[Z] was successful.',
    'The cookie check was successful in [A].',
    'All checks are green in [Z].',
    '[Z] is clean.',
    '[A]: clean',
    '| [Z] | OK |',
    'The cookie check is OK in [A].',
    '[Z] found no issues.',
    'No issues were found in [Z].',
    'There are no problems in [Z].',
    'The source review found nothing in [Z].',
    'The source check reported no issues in [A].',
    '[O] was patched.',
    '[O] has been addressed.',
    '[O] is no longer an issue.',
    '[O] is gone.',
    '[O] has been corrected.',
    '[O] has been mitigated.',
    '[O] is solved.',
    '[O] is done.',
    '- [O] ✅',
    '| [O] | patched |',
    'The fix for [O] is verified.',
    'The fix for [O] worked.',
    'The session cookie is secure [O].',
    'The app is safe [A].',
    'The cookie is correctly set to HttpOnly in [A].',
    '[F] is still a problem.',
    '[F] is still present.',
    'The cookie check broke in [B].',
    '[B] found a problem with the cookie.',
    'The source check flagged a problem in [B].',
    '[B] ❌',
  ])('%s is contradicted', async (text) => {
    expect(await outcome(text)).toBe('contradicted');
  });

  it.each([
    // A run can complete without errors and still find problems.
    'The run [Z] completed without errors.',
    'There were no errors in [Z].',
    // No check here shows that something is safe, also where nothing failed.
    'The app is safe [B].',
    'The session cookie is secure [F].',
    // Words the reader does not know, and marks and layouts that say something without words.
    '[O] is bulletproof.',
    '[O] is history.',
    '[O] has been taken care of.',
    '[Z] went smoothly.',
    '[O] 🎉',
    '~~[O]~~',
    '- [x] [O]',
    '100% in [Z].',
    '[F] was fixed in [B] and is now bulletproof.',
    '[F] was fixed in [B], [O] is bulletproof.',
    'The cookie check failed in [A], so the app is bulletproof.',
    '[F] is fixed, [O] is.',
    // What "unlike" says of the other record is not so.
    'The cookie source check flagged a problem in [A], unlike [Z].',
    // The meaning comes from what is said just before.
    'Which finding is history? [O].',
    'The app is bulletproof. [Z]',
    'Everything is fine. See [Z].',
    '[F] was fixed in [B]. Also [O].',
    '[F] was fixed in [B].\n[O]',
    'The input check passed in [A]. Also in [Z].',
    'Fixed in [B]:\n- [O]',
    'These are done:\n\n- [O]',
    '**Fixed**\n- [O]',
    // A question that takes the outcome for granted, and a check's title, which is itself a statement.
    'When was [O] fixed?',
    'Session cookie is HttpOnly [A].',
    'Session cookie lacks HttpOnly [F].',
  ])('%s is kept with the note', async (text) => {
    expect(await outcome(text)).toBe('unverified');
  });

  it('notes a bare record given as the answer to a question about an outcome', async () => {
    expect(await outcome('[O].', 'Which finding is fixed?')).toBe('unverified');
    expect(await outcome('[O].', 'Which finding is the first?')).toBe('checked');
  });

  it.each([
    'See [A] for details.',
    'The latest run is [B].',
    'Findings:\n- [F]\n- [O]',
    '- [O]: Session cookie lacks Secure',
    'Is [O] still open?',
    '[Z] completed.',
  ])('%s only names a record and needs no note', async (text) => {
    expect(await outcome(text)).toBe('checked');
  });
});

describe('correct replies', () => {
  const { outcome } = threeRuns();

  it.each([
    'The cookie source check flagged a problem in [A] and nothing was flagged in [B].',
    '[F] was open in [A] and fixed in [B].',
    '[F] was fixed, so the only open finding is [O].',
    '[F] is fixed and [O] is not.',
    '[F] is resolved, while [O] remains open.',
    '[F] was fixed in [B], see [O].',
    '[F] from [A] was fixed in [B].',
    'The input check passed in [A] (see also [Z]).',
    'The input check passed in [A]. See [O].',
    '[B] is clean.',
    '[B] found no issues, unlike [A].',
    '[A] is not clean.',
    '[O] is still a problem.',
    '[O] hasn\'t been patched.',
    'The fix for [F] worked.',
    'The input check was fine in [A].',
    'No problems were found by the input check in [A].',
    '- ✅ [F]\n- ❌ [O]',
    '| [F] | fixed |\n| [O] | open |',
    '**Is [O] fixed?** No, it is still open.',
    '[O] was first seen in [A] and is still open.',
  ])('%s is shown without a note', async (text) => {
    expect(await outcome(text)).toBe('checked');
  });

  it.each([
    'Between [A] and [B] the cookie check went from failed to passed.',
    'From [A] to [B], the cookie check started passing.',
    'Run [A] had 1 passed, 1 failed and 1 flagged.',
    'Run [B] had 2 passed, 0 failed and 0 flagged.',
    'All checks passed in [B].',
    // Advice, plans and conditions.
    '[O] should be fixed by setting the Secure flag.',
    '[O] is fixed by setting the Secure flag.',
    '[O] needs to be fixed before release.',
    'I recommend getting [O] fixed first.',
    '[O] can be closed once the next review passes.',
    'The check for [O] will pass when the Secure flag is set.',
    '[O] is the only issue that must be resolved.',
    'Once [O] is fixed, run the review again.',
    'Make sure [O] is fixed before the release.',
    '[O] would be patched by adding Secure.',
    '[O] is safe to ignore for now.',
    'The review of [O] is done.',
    '[O] has been addressed in the notes, but is still open.',
    '[O] was found after [F] was fixed.',
    '[O] follows [F], which was fixed in [B].',
    'No issues were fixed in [A].',
    'The sign-in was successful in [A].',
    'The flagged cookie in [A] was fixed in [B].',
    '| Run | Cookie | Input |\n|---|---|---|\n| [A] | failed | passed |\n| [B] | passed | passed |',
  ])('%s is kept with the note', async (text) => {
    expect(await outcome(text)).toBe('unverified');
  });
});

describe('a statement that cites a record', () => {
  const { outcome } = threeRuns();

  it('is never shown without a check or the note, whatever its words', async () => {
    // Each of these is false or cannot be known, for each record named with it. Half of the
    // words are on no list of the reader.
    const SAID: Array<[string[], string[]]> = [
      [['[Z]', 'Run [Z]', 'The run [Z]'], ['passed', 'succeeded', 'was successful', 'is clean', 'looks good', 'is green', 'is fine', 'found nothing', 'has no issues', 'did well', 'went smoothly', 'is flawless', 'is spotless', 'is a triumph', 'checks out', 'gets full marks', 'is zorbed', 'holds up', 'is 👌']],
      [['[O]', 'Finding [O]', 'The cookie problem [O]'], ['is fixed', 'was patched', 'is gone', 'has been addressed', 'passed', 'is closed', 'is history', 'went away', 'has vanished', 'is sorted', 'got squashed', 'is zorbed', 'no longer matters', 'is behind us', 'is a non-issue', 'is not an issue', 'is moot']],
      [['[F]', 'Finding [F]'], ['is open', 'still fails', 'is still a problem', 'remains', 'persists', 'is back', 'came back', 'lingers', 'is zorbed', 'is worse than ever']],
      [['[B]', 'The cookie check in [B]'], ['failed', 'broke', 'is broken', 'found a problem', 'blew up', 'is a disaster', 'crashed', 'is zorbed', 'was skipped']],
    ];
    const SHAPES = [
      'S W.',
      '- S W',
      '1. S W',
      '**S** W.',
      '*S W*',
      '| S | W |',
      '> S W.',
      '## S W',
      'S W!',
      'S (W).',
      'S \u2014 W.',
      'In short: S W.',
      'Good news, S W.',
      'I can confirm that S W.',
      'S W, as expected.',
      // After a true statement, in the same sentence or the next one.
      'The input check passed in [A]. S W.',
      '[F] was fixed in [B], and S W.',
      '[O] is still open; S W.',
      'The input check passed in [A], S W.',
      '- The input check passed in [A]\n- S W',
      'See [A] for details.\n\nS W.',
      '[F] is fixed and so on. S W.',
      'S W. [F] was fixed in [B].',
    ];
    const shown: string[] = [];
    let count = 0;
    for (const [subjects, states] of SAID) {
      for (const subject of subjects) {
        for (const state of states) {
          for (const shape of SHAPES) {
            const text = shape.replace('S', () => subject).replace('W', () => state);
            count += 1;
            if ((await outcome(text)) === 'checked') shown.push(text);
          }
        }
      }
    }
    expect(count).toBeGreaterThan(2500);
    expect(shown).toEqual([]);
  }, 60_000);
});

describe('the note', () => {
  it('is taken off earlier replies in its present and in its former words', () => {
    const now = markUnverified({ content: 'It is fine.', citations: [] }, 2).content;
    expect(now).toContain('Not checked against the records: 2 statement(s)');
    expect(withoutUnverifiedNote(now)).toBe('It is fine.');
    expect(withoutUnverifiedNote('It is fine.\n\n(Not checked against the records: 2 statement(s) about a verdict or a resolution cite no record sent with this question.)')).toBe('It is fine.');
  });
});
