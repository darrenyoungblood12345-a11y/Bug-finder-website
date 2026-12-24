import { describe, expect, it } from 'vitest';
import { runRecord } from '../../src/assistant/prompt.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { entryNotFoundWords } from '../../src/checks/input-evidence.ts';
import type { CheckResultV1, JsonValue } from '../../src/lab/contract.ts';
import { collectRunExport, runExportMarkdown } from '../../src/reviews/export.ts';
import { renderCompare } from '../../src/web/views/compare.ts';
import { renderRun } from '../../src/web/views/run.ts';
import { C1, C2, scriptedLab, service, testEntry, token, world } from './helpers.ts';

// Results keep the words of the lab version that ran the check. Some said more than it had looked
// for: that an input was "kept out of the logs", or that no text was found when the search was for
// the start of it, or for the markers alone.

const SHORT = 'my card pin is 4711';
const LONG = 'my card pin is 4711, please do not tell anybody about it';
const NOTE = 'This is evidence about these test entries, not proof about all user input: content the app logs shortened, changed or outside this output is not detected.';
const REWORDED = 'This sentence was written from the stored evidence: the one of the lab version that ran the check said more than it shows.';
const CLAIM = /kept out of the logs|appeared in the (?:app output|\d+ characters)|nor their text/;

type Words = Pick<CheckResultV1['observations'][number], 'title' | 'observed'> & { summary: string };

/** The words of a pass of the first lab versions, and of those before the present one, for `n` entries in one field. */
const oldest = (n: number): Words => ({
  summary: `None of the ${n} entries written by 1 local model for 1 declared field, nor the sign-in password, appeared in the app output.`,
  title: 'Input "Note \u203a body" kept out of the logs',
  observed: `None of the ${n} test entries submitted in this field appeared in the 900 characters the app printed.`,
});
const older = (n: number): Words => ({
  summary: `The lab submitted ${n} test entries written by 1 local model for 1 declared field. Neither their markers nor their text, nor the sign-in password, were found in the captured app output. ${NOTE}`,
  title: 'Input "Note \u203a body": test entries not found in the app output',
  observed: `${n} generated test entries were submitted in this field. Neither their markers nor their text were found in the 900 characters of captured output. ${NOTE}`,
});

function pass(words: Words, entries: Array<Record<string, JsonValue>>, version = '2'): CheckResultV1 {
  const place = { status: 'satisfied', severity: 'medium', expected: 'Not printed.', remediation: null } as const;
  return {
    check: { ...CHECK_INPUT_NOT_LOGGED, version },
    kind: 'assertion',
    outcome: 'pass',
    summary: words.summary,
    reason: null,
    observations: [
      { ...place, key: 'input:/notes:body', title: words.title, observed: words.observed, location: { type: 'scenario', scenario: 'declared-input', step: 'POST /notes field body' }, evidence: entries.map(testEntry) },
      {
        ...place,
        key: 'sign-in-password',
        title: 'Sign-in password kept out of the logs',
        observed: 'The synthetic password sent to POST /login did not appear in the 900 characters the app printed.',
        location: { type: 'scenario', scenario: 'declared-input', step: 'POST /login' },
        evidence: [],
      },
    ],
    duration_ms: 1,
  };
}

function stored(result: CheckResultV1) {
  const w = world();
  const run = (sha: string) => {
    const r = w.store.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [result.check], idempotencyKey: token(), snapshotId: 'e'.repeat(64), commitRelations: {} });
    w.store.saveRunResults(r.id, [result]);
    return w.store.updateRun(r.id, { state: 'complete', reconciled: true });
  };
  const base = run(C1);
  const head = run(C2);
  const report = w.store.getRunReport(w.alex.id, head.id)!;
  const { summary, observations } = report.checks[0]!;
  return { w, base, head, report, summary, title: observations[0]!.title, observed: observations[0]!.observed, password: observations[1]! };
}

/** An entry of a version that did not record what it looked for. */
const unrecorded = (text: string) => ({ text, text_searched: null });

type Case = [name: string, words: Words, entries: Array<Record<string, JsonValue>>, missing: string, sentence: string | null];

describe('the words stored with a result that found nothing', () => {
  it.each<Case>([
    ['the start of long texts', oldest(2), [unrecorded(LONG), unrecorded(LONG)], 'test markers and the start of the texts', 'Neither their markers nor the first 24 characters of their texts%s were found in %w; the rest of each text was not looked for.'],
    ['the start of long texts, by a later version', older(2), [{ text: LONG }, { text: LONG }], 'test markers and the start of the texts', 'Neither their markers nor the first 24 characters of their texts%s were found in %w; the rest of each text was not looked for.'],
    ['nothing of short texts', oldest(2), [unrecorded(SHORT), unrecorded(SHORT)], 'test markers', null],
    ['short texts whole', older(1), [{ text: SHORT }], 'test entries', 'Neither their markers nor their text%s were found in %w.'],
    ['one entry in three', older(3), [{ text: SHORT }, { text: LONG }, { text: 'hi there', text_searched: false }], 'test markers', 'Neither their markers nor the text of 1 of them nor the first 24 characters of the text of 1 of them%s were found in %w; the rest of that text was not looked for; the text of the other 1 was not looked for (too short, or mostly symbols).'],
    ['more entries than have a note', oldest(5), [unrecorded(LONG), unrecorded(LONG), unrecorded(LONG), unrecorded(LONG)], 'test markers and the start of the texts', 'Neither their markers nor the first 24 characters of the text of 4 of them%s were found in %w; the rest of those texts was not looked for; what was looked for of the text of the other 1 is not on record.'],
  ])('say what was looked for: %s', (_name, words, entries, missing, sentence) => {
    const out = stored(pass(words, entries));
    const n = Number(/\d+/.exec(words.observed)![0]);
    expect(out.title).toBe(`Input "Note \u203a body": ${missing} not found in the app output`);
    const plain = sentence ?? 'Their markers were not found in %w; the text of the entries was not looked for (too short, or mostly symbols).';
    const nor = sentence ?? 'Neither their markers, nor the sign-in password, were found in %w; the text of the entries was not looked for (too short, or mostly symbols).';
    expect(out.observed).toBe(`${n} generated test entries were submitted in this field. ${plain.replace('%s', '').replace('%w', 'the 900 characters of captured output')} ${NOTE}`);
    const summary = `The lab submitted ${n} test entries written by 1 local model for 1 declared field. ${nor.replace('%s', ', nor the sign-in password,').replace('%w', 'the captured app output')} ${NOTE}`;
    expect(out.summary).toBe(summary === words.summary ? summary : `${summary} ${REWORDED}`);
    expect(out.password).toMatchObject({ title: 'Sign-in password not found in the app output', observed: 'The synthetic password sent to POST /login was not found in the 900 characters of captured output.' });
  });

  it('say that version 1 may not have read all of the output', () => {
    const out = stored(pass(oldest(1), [unrecorded(LONG)], '1'));
    expect(out.observed).toContain('were not found in the 900 characters of output that was read, which could be cut off;');
    expect(out.summary).toContain('were found in the output that was read, which could be cut off;');
  });

  // Regression: the first lab versions looked for the markers alone, and a result of version 1 does
  // not say whether its lab was one of them. It was shown as if the start of the text was not found.
  it('do not say of version 1 that a text was looked for', () => {
    const { w, base, head, report, title, observed, summary } = stored(pass(oldest(3), [unrecorded(LONG), unrecorded(LONG), unrecorded(SHORT)], '1'));
    expect(title).toBe('Input "Note \u203a body": test markers not found in the app output');
    const rest = 'the text of the other 1 was not looked for (too short, or mostly symbols); what was looked for of the text of the other 2 is not on record.';
    expect(observed).toBe(`3 generated test entries were submitted in this field. Their markers were not found in the 900 characters of output that was read, which could be cut off; ${rest} ${NOTE}`);
    expect(summary).toBe(`The lab submitted 3 test entries written by 1 local model for 1 declared field. Neither their markers, nor the sign-in password, were found in the output that was read, which could be cut off; ${rest} ${NOTE} ${REWORDED}`);
    const page = { mode: 'fixture', user: null, csrfToken: null } as const;
    const texts = [
      renderRun(page, { report, syncFailed: false, events: [], previousRunId: null }).toString(),
      runExportMarkdown(collectRunExport(w.store, w.alex.id, head.id, '2026-01-01T00:00:00Z')!, { baseUrl: 'https://bugs.example', syncFailed: false }),
      renderCompare(page, w.shop.id, w.shop.repoFullName, service(w, scriptedLab()).compareRuns(w.alex.id, base.id, head.id)!).toString(),
      JSON.stringify(runRecord(report)),
    ];
    for (const text of texts) expect(text).not.toMatch(/24 characters|start of the text/);
    expect(texts[0]).toContain('Marker not found in the captured output (whether the text was looked for is not on record)');
  });

  // Regression: a text of a word or two was looked for with words of the lab after it, and an app
  // that logged the model's own words alone was reported as if they had been looked for.
  it('do not say that a text was looked for that the lab had added words to', () => {
    const entries: Array<Record<string, JsonValue>> = [
      { text: 'hi there test entry written as a new user', text_searched: true, text_searched_chars: 41, text_chars: 41, text_added_by_lab: 'test entry written as a new user' },
      { text: LONG, text_searched: true, text_searched_chars: 56, text_chars: 56 },
    ];
    const { title, observed, summary } = stored(pass(older(2), entries, '3'));
    expect(title).toBe('Input "Note \u203a body": test markers not found in the app output');
    expect(observed).toContain('Neither their markers nor the text of 1 of them were found in the 900 characters of captured output; the text of the other 1 was not looked for (too short, or mostly symbols).');
    expect(summary).toContain('Neither their markers nor the text of 1 of them, nor the sign-in password, were found');
    expect(summary).toContain(REWORDED);
  });

  it('are the same on the page, in the export, in a comparison and for the assistant', () => {
    const { w, base, head, report } = stored(pass(oldest(2), [unrecorded(LONG), unrecorded(LONG)]));
    const page = { mode: 'fixture', user: null, csrfToken: null } as const;
    const comparison = service(w, scriptedLab()).compareRuns(w.alex.id, base.id, head.id)!;
    const texts = [
      renderRun(page, { report, syncFailed: false, events: [], previousRunId: null }).toString(),
      runExportMarkdown(collectRunExport(w.store, w.alex.id, head.id, '2026-01-01T00:00:00Z')!, { baseUrl: 'https://bugs.example', syncFailed: false }),
      renderCompare(page, w.shop.id, w.shop.repoFullName, comparison).toString(),
      JSON.stringify(runRecord(report)),
    ];
    for (const text of texts) {
      expect(text).toContain('the start of the texts not found in the app output');
      expect(text).toContain('nor the first 24 characters of their texts');
      expect(text).not.toMatch(CLAIM);
    }
    expect(texts[0]).toContain('Marker and the first 24 characters of the text not found in the captured output (the rest was not looked for)');
  });

  it('stay as they are when the lab counted what it looked for, and for results of other kinds', () => {
    const words = { ...older(1), summary: 'The words of the lab.', observed: `1 generated test entry was submitted. Neither their markers nor their text were found in the 9 characters of it. ${NOTE}` };
    expect(stored(pass(words, [{ text: LONG, text_searched_chars: 56, text_chars: 56 }]))).toMatchObject(words);
    const counted = { ...older(1) };
    expect(stored(pass(counted, [{ text: LONG, text_searched_chars: 56, text_chars: 56 }]))).toMatchObject(counted);
    // An old "no marker was found" claims nothing about texts.
    const markers = { summary: 'No test marker from the 1 entry was found.', title: 'Input "Note \u203a body": test marker not found in the app output', observed: 'No marker of the 1 test entries was found.' };
    expect(stored(pass(markers, [unrecorded(LONG)]))).toMatchObject(markers);
  });
});

describe('what is said of one entry that was not found', () => {
  it.each([
    ['all of its text', { text: SHORT, text_searched: true }, 'Marker and text not found in the captured output'],
    ['a text of exactly the length of the start', { text: LONG.slice(0, 24), text_searched: true }, 'Marker and text not found in the captured output'],
    ['the start of its text', { text: LONG, text_searched: true }, 'Marker and the first 24 characters of the text not found in the captured output (the rest was not looked for)'],
    ['the start of its text, not recorded', { text: LONG }, 'Marker and the first 24 characters of the text not found in the captured output (the rest was not looked for)'],
    ['its markers alone', { text: SHORT, text_searched: false }, 'Marker not found in the captured output (the text was not looked for)'],
    ['its markers alone, not recorded', { text: SHORT }, 'Marker not found in the captured output (the text was not looked for)'],
    ['its markers alone, since a start of symbols is not looked for', { text: `${'-'.repeat(24)} ${LONG}` }, 'Marker not found in the captured output (the text was not looked for)'],
    ['every part of its text', { text: LONG, text_searched: true, text_searched_chars: 56, text_chars: 56 }, 'Marker and text not found in the captured output'],
    ['every part but symbols', { text: LONG, text_searched: true, text_searched_chars: 50, text_chars: 56 }, 'Marker and text not found in the captured output (runs of symbols in the text were not looked for)'],
  ])('%s', (_name, data, words) => {
    expect(entryNotFoundWords(data, '2')).toBe(words);
  });

  it.each([
    ['a long text of version 1, not recorded', { text: LONG }, 'Marker not found in the captured output (whether the text was looked for is not on record)'],
    ['a short text of version 1, not recorded', { text: SHORT }, 'Marker not found in the captured output (the text was not looked for)'],
    ['a text with words of the lab in it', { text: `${SHORT} test entry`, text_searched: true, text_searched_chars: 30, text_chars: 30, text_added_by_lab: 'test entry' }, 'Marker not found in the captured output (what the model wrote was not looked for by itself)'],
  ])('%s', (_name, data, words) => {
    expect(entryNotFoundWords(data, '1')).toBe(words);
  });
});
