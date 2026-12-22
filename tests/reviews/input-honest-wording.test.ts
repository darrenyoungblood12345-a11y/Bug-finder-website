import { describe, expect, it } from 'vitest';
import { buildChangeSummary } from '../../src/assistant/summary.ts';
import { CHECK_CATALOG, CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { inputLoggingResult } from '../../src/lab/checks/input-logging.ts';
import { submissionsFrom, writeTraffic, type TrafficWriter } from '../../src/lab/traffic.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import type { PageContext } from '../../src/web/layout.ts';
import { renderCompare } from '../../src/web/views/compare.ts';
import { renderFinding } from '../../src/web/views/finding.ts';
import { renderRun } from '../../src/web/views/run.ts';
import { fakeWriters } from '../lab-checks/traffic-helpers.ts';
import { C1, C2, C3, scriptedLab, service, token, world } from './helpers.ts';

// Regression: an app that still logged every user text, only without the lab's marker, passed the
// check when the text was short; its finding became verified fixed, and the pages said that user
// input stays out of the logs.

const KEY = 'input:/notes:body';
const PAGE: PageContext = { mode: 'fixture', user: null, csrfToken: null };
/** What no page may say: the check looks for what the lab submitted, not for user input in general. */
const NEVER = /stays? out of (?:the )?logs|not in the logs|was not logged|never logged|input not logged/i;

async function setup(
  text: string | ((userType: string) => string),
  writers: TrafficWriter[] = fakeWriters(['m'], (r) => (typeof text === 'string' ? text : text(r.userType.id))).writers,
) {
  const manifest = { signIn: null, inputs: [{ path: '/notes', label: 'Note', fields: ['body'] }] };
  const written = await writeTraffic(writers, manifest.inputs, new AbortController().signal);
  if (!written.ok) throw new Error(written.reason);
  const { writings } = written;
  const submissions = submissionsFrom(writings);
  const result = (output: string) =>
    inputLoggingResult({
      manifest,
      writings,
      submissions,
      probe: { reachable: true, signIn: null, submissions: submissions.map(() => ({ status: 303 })), error: null },
      output,
      outputComplete: true,
      password: '',
      startupTimeoutMs: 1,
      durationMs: 1,
    });
  const w = world();
  const lab = scriptedLab();
  const reviews = service(w, lab);
  async function run(sha: string, r: CheckResultV1) {
    lab.nextResults = [r];
    const started = await reviews.startReview(w.alex, w.shop.id, { commitSha: sha, checks: [r.check], requestToken: token() });
    w.clock.advance(1000);
    return (await reviews.syncRun(w.alex.id, started.run.id))!;
  }
  const finding = () => w.store.findFinding(w.shop.id, 'input-not-logged', KEY)!;
  return { w, reviews, writings, result, run, finding };
}

describe('content still logged, marker stripped', () => {
  it.each([
    ['as typed', (text: string) => `saved ${text}`],
    ['form-encoded', (text: string) => `POST /notes ${new URLSearchParams({ body: text })}`],
    ['in upper case, in JSON', (text: string) => JSON.stringify({ body: text.toUpperCase() })],
  ])('a short text logged %s gives no pass and the finding stays open', async (_name, line) => {
    const { writings, result, run, finding } = await setup('my card pin is 4711');
    await run(C1, result(writings.map((x) => `saved ${x.value}`).join('\n')));
    const second = result(writings.map((x) => line(x.text)).join('\n'));
    await run(C2, second);
    expect(second.outcome).toBe('error');
    expect(second.observations).toEqual([]);
    expect(finding().status).toBe('open');
  });

  it('gives no pass when every text of a field is too short to look for', async () => {
    const { writings, result, run, finding } = await setup('pin 4711');
    await run(C1, result(writings.map((x) => `saved ${x.value}`).join('\n')));
    const second = result('listening');
    await run(C2, second);
    expect(second.outcome).toBe('error');
    expect(second.summary).toBe('The text written for a field was too short to look for, so the check has no verdict.');
    expect(finding().status).toBe('open');
  });

  it('says so when only some texts of a field were too short', async () => {
    const { result } = await setup((userType) => (userType === 'new-user' ? 'hi there' : 'my card pin is 4711'));
    const { outcome, observations } = result('listening');
    expect(outcome).toBe('pass');
    expect(observations[0]!.title).toBe('Input "Note \u203a body": test markers not found in the app output');
    expect(observations[0]!.observed).toBe(
      '4 generated test entries were submitted in this field. Neither their markers nor the text of 3 of them were found in the 9 characters of captured output; the text of the other 1 was not looked for (too short, or mostly symbols). ' +
        'This is evidence about these test entries, not proof about all user input: content the app logs shortened, changed or outside this output is not detected.',
    );
    expect(observations[0]!.evidence.map((e) => e.data.text_searched)).toEqual([false, true, true, true]);
  });
});

describe('a real pass says what was done and no more', () => {
  async function fixed() {
    const ctx = await setup('my card pin is 4711');
    const { w, reviews, writings, result, run, finding } = ctx;
    const a = await run(C1, result(writings.map((x) => `saved ${x.value}`).join('\n')));
    const b = await run(C2, result('listening\nsaved note 1\n'));
    expect(finding().status).toBe('verified_fixed');
    const found = w.store.getFinding(w.alex.id, finding().id)!;
    const comparison = reviews.compareRuns(w.alex.id, a.id, b.id)!;
    const runPage = renderRun(PAGE, {
      report: w.store.getRunReport(w.alex.id, b.id)!,
      syncFailed: false,
      events: found.events.filter((e) => e.runId === b.id).map((event) => ({ event, findingTitle: found.finding.title })),
      previousRunId: a.id,
    }).toString();
    const summary = buildChangeSummary(w.store, reviews, w.alex.id, w.shop.id).lines.map((l) => l.text);
    return { ...ctx, found, comparison, runPage, summary, short: C2.slice(0, 7) };
  }

  it('on the run page', async () => {
    const { runPage } = await fixed();
    expect(runPage).toContain('<h3>Generated input not in captured output</h3>');
    expect(runPage).toContain(
      'The lab submitted 4 test entries written by 1 local model for 1 declared field. Neither their markers nor their text were found in the captured app output. ' +
        'This is evidence about these test entries, not proof about all user input: content the app logs shortened, changed or outside this output is not detected.',
    );
    expect(runPage).toContain('Marker and text not found in the captured output');
    expect(runPage).toContain('test entries not found in the app output</h4>');
  });

  it('in the finding, the comparison and the assistant summary', async () => {
    const { found, comparison, summary, short } = await fixed();
    const evidence = `the test entry for this field was not found in the complete captured output on commit ${short}. This is evidence about the test entries, not proof about all user input. Content that the app logs shortened or changed is not detected by this check.`;
    expect(found.events.at(-1)!.detail).toBe(
      `The check "Generated input not in captured output" reported this item satisfied on commit ${short}, a descendant of every commit where this item failed (${C1.slice(0, 7)}), so this is verified fixed. The evidence: ${evidence}`,
    );
    expect(comparison.checks[0]!.observations[0]!.explanation).toContain(`The evidence: ${evidence}`);
    expect(summary.find((line) => line.includes('is verified fixed'))).toContain(evidence);
  });

  it('no page or summary claims that user input is not logged', async () => {
    const { w, found, comparison, runPage, summary } = await fixed();
    const texts = [runPage, renderFinding(PAGE, found), renderCompare(PAGE, w.shop.id, w.shop.repoFullName, comparison), ...summary].map(String);
    for (const text of texts) expect(text).not.toMatch(NEVER);
    const entry = CHECK_CATALOG.find((e) => e.ref.id === CHECK_INPUT_NOT_LOGGED.id)!;
    expect(`${entry.title} ${entry.description} ${entry.notTested}`).not.toMatch(NEVER);
    expect(entry.notTested).toContain('It is evidence about these entries, not proof about all user input');
    expect(entry.notTested).toContain('Texts that are too short to search for, or mostly symbols, are not looked for, only their markers, and the result lists them as such.');
  });
});

describe('an entry whose text was never looked for is not called not found', () => {
  const LIMIT = 'This is evidence about the test entries, not proof about all user input. Content that the app logs shortened or changed is not detected by this check.';
  const TEXT = 'my card pin is 4711';
  type Ctx = Awaited<ReturnType<typeof setup>>;

  /** The evidence sentence in the three places that write it, after a failure on C1 and `second` on C2. */
  async function sentences(ctx: Ctx, second: CheckResultV1, evidence: string) {
    const { w, reviews, writings, result, run, finding } = ctx;
    const a = await run(C1, result(writings.map((x) => `saved ${x.value}`).join('\n')));
    const b = await run(C2, second);
    expect(finding().status).toBe('verified_fixed');
    const detail = w.store.getFinding(w.alex.id, finding().id)!.events.at(-1)!.detail;
    expect(detail.split('The evidence: ')[1]).toBe(evidence);
    const row = reviews.compareRuns(w.alex.id, a.id, b.id)!.checks[0]!.observations[0]!;
    expect(row.change).toBe('fixed');
    expect(row.explanation.split('The evidence: ')[1]).toBe(evidence);
    const line = buildChangeSummary(w.store, reviews, w.alex.id, w.shop.id).lines.find((l) => l.text.includes('is verified fixed'))!;
    expect(line.text).toContain(`on a newer commit, ${evidence} Finding `);
    for (const text of [detail, row.explanation, line.text]) expect(text).not.toContain('test entry for this field was not found');
    return b;
  }

  /** A pass as a version 2 worker stored it before entries recorded whether their text was looked for. */
  function olderPass(ctx: Ctx, output: string): CheckResultV1 {
    return {
      check: { ...CHECK_INPUT_NOT_LOGGED },
      kind: 'assertion',
      outcome: 'pass',
      summary: 'None of the 4 entries written by 1 local model for 1 declared field appeared in the app output.',
      reason: null,
      observations: [
        {
          key: KEY,
          title: 'Input "Note \u203a body" kept out of the logs',
          status: 'satisfied',
          severity: 'medium',
          expected: 'Text a user submits in this field does not appear in what the app prints (stdout and stderr).',
          observed: `None of the 4 test entries submitted in this field appeared in the ${output.length} characters the app printed.`,
          location: { type: 'scenario', scenario: 'declared-input', step: 'POST /notes field body' },
          remediation: null,
          evidence: ctx.writings.map((x) => ({
            type: 'note' as const,
            summary: `Written by ${x.model} as ${x.userType.title}`,
            data: { model: x.model, user_type: x.userType.title, input: 'Note', field: 'body', text: x.text, in_logs: false },
            redactions: [],
          })),
        },
      ],
      duration_ms: 1,
    };
  }

  it('does not say an entry was not found when its text was too short to look for', async () => {
    const ctx = await setup((u) => (u === 'new-user' ? 'hi there' : TEXT));
    const second = ctx.result('listening\nnote saved: hi there\n');
    expect(second.summary).toBe(
      'The lab submitted 4 test entries written by 1 local model for 1 declared field. Neither their markers nor the text of 3 of them were found in the captured app output; the text of the other 1 was not looked for (too short, or mostly symbols). ' +
        'This is evidence about these test entries, not proof about all user input: content the app logs shortened, changed or outside this output is not detected.',
    );
    await sentences(
      ctx,
      second,
      `the markers of the test entries for this field were not found in the complete captured output on commit ${C2.slice(0, 7)}, and neither was the text of 3 of the 4 entries; the text of the other 1 was not looked for (too short, or mostly symbols). ${LIMIT}`,
    );
  });

  it('says what a result of an older lab version rests on', async () => {
    const ctx = await setup(TEXT);
    const evidence = (sha: string) =>
      `the markers of the test entries for this field were not found in the complete captured output on commit ${sha.slice(0, 7)}; this result comes from a lab version that did not look for short texts and did not record which texts it looked for, so a text printed without its marker may have been missed. ${LIMIT}`;
    const b = await sentences(ctx, olderPass(ctx, `saved ${TEXT}`), evidence(C2));
    // The row of an item that was satisfied before as well.
    const c = await ctx.run(C3, olderPass(ctx, `saved ${TEXT}`));
    const row = ctx.reviews.compareRuns(ctx.w.alex.id, b.id, c.id)!.checks[0]!.observations[0]!;
    expect(row.explanation.split('The evidence in the head run: ')[1]).toBe(evidence(C3));
  });

  it('counts every entry when more models than kinds of users wrote for one field', async () => {
    const { writers } = fakeWriters(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'], (_r, model) => (model === 'm6' ? 'hi there' : TEXT));
    const ctx = await setup(TEXT, writers);
    await sentences(
      ctx,
      ctx.result('listening\nnote saved: hi there\n'),
      `the markers of the test entries for this field were not found in the complete captured output on commit ${C2.slice(0, 7)}, and neither was the text of 5 of the 6 entries; the text of the other 1 was not looked for (too short, or mostly symbols). ${LIMIT}`,
    );
  });
});
