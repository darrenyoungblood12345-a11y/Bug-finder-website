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
  const submissions = submissionsFrom(writings, manifest.inputs);
  const result = (output: string) =>
    inputLoggingResult({
      manifest,
      writings,
      submissions,
      probe: { reachable: true, signIn: null, submissions: submissions.map(() => ({ status: 303, accepted: true })), error: null },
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

  it('looks for a text of a word or two as well: in the output it gives no pass, and out of it the finding is fixed', async () => {
    const { writings, result, run, finding } = await setup('pin 4711');
    await run(C1, result(writings.map((x) => `saved ${x.value}`).join('\n')));
    const second = result('listening\nsaved pin 4711\n');
    await run(C2, second);
    expect(second.outcome).toBe('error');
    expect(second.summary).toBe('The captured output contained words of a test entry but no test marker, so the check has no verdict.');
    expect(finding().status).toBe('open');
    await run(C2, result('listening'));
    expect(finding().status).toBe('verified_fixed');
  });

  it('gives no pass when only the short text of a field is printed', async () => {
    const { writings, result, run, finding } = await setup((userType) => (userType === 'new-user' ? 'hi there' : 'my card pin is 4711'));
    await run(C1, result(writings.map((x) => `saved ${x.value}`).join('\n')));
    const second = result('listening\nnote saved: hi there\n');
    await run(C2, second);
    expect(second.outcome).toBe('error');
    expect(second.observations).toEqual([]);
    expect(finding().status).toBe('open');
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
      events: [found],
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
    expect(entry.notTested).toContain('A short text, or one of symbols, is searched for as it is, so an app that prints the same by itself gets no verdict.');
  });
});

describe('a result of an older lab version says how much of each text was looked for', () => {
  const LIMIT = 'This is evidence about the test entries, not proof about all user input. Content that the app logs shortened or changed is not detected by this check.';
  const SHORT = 'my card pin is 4711';
  const LONG = 'my card pin is 4711, please do not tell anybody about it';
  type Ctx = Awaited<ReturnType<typeof setup>>;

  /**
   * A pass as a version 2 worker stored it before entries recorded whether their text was looked
   * for, or, with `searched`, as one stored it that recorded this.
   */
  function olderPass(ctx: Ctx, output: string, searched: ((text: string) => boolean) | null = null): CheckResultV1 {
    return {
      check: { ...CHECK_INPUT_NOT_LOGGED },
      kind: 'assertion',
      outcome: 'pass',
      summary: `None of the ${ctx.writings.length} entries written by 1 local model for 1 declared field appeared in the app output.`,
      reason: null,
      observations: [
        {
          key: KEY,
          title: 'Input "Note \u203a body" kept out of the logs',
          status: 'satisfied',
          severity: 'medium',
          expected: 'Text a user submits in this field does not appear in what the app prints (stdout and stderr).',
          observed: `None of the ${ctx.writings.length} test entries submitted in this field appeared in the ${output.length} characters the app printed.`,
          location: { type: 'scenario', scenario: 'declared-input', step: 'POST /notes field body' },
          remediation: null,
          evidence: ctx.writings.map((x) => ({
            type: 'note' as const,
            summary: `Written by ${x.model} as ${x.userType.title}`,
            data: { model: x.model, user_type: x.userType.title, input: 'Note', field: 'body', text: x.text, in_logs: false, ...(searched ? { text_searched: searched(x.text) } : {}) },
            redactions: [],
          })),
        },
      ],
      duration_ms: 1,
    };
  }

  /** What the finding, the comparison and the assistant summary say after a failure on C1 and `second` on C2. */
  async function after(ctx: Ctx, second: CheckResultV1) {
    const { w, reviews, writings, result, run, finding } = ctx;
    const a = await run(C1, result(writings.map((x) => `saved ${x.value}`).join('\n')));
    const b = await run(C2, second);
    const event = w.store.getFinding(w.alex.id, finding().id)!.events.at(-1)!;
    const row = reviews.compareRuns(w.alex.id, a.id, b.id)!.checks[0]!.observations[0]!;
    const summary = buildChangeSummary(w.store, reviews, w.alex.id, w.shop.id).lines.map((l) => l.text).join('\n');
    return { b, event, row, summary, status: finding().status };
  }

  it.each([
    ['one short text among others', (u: string) => (u === 'new-user' ? 'hi there' : SHORT), (text: string) => text !== 'hi there', 'the text of 1 of the 4 test entries was not looked for, only its markers'],
    ['short texts, not recorded as looked for', () => SHORT, null, 'the text of the test entries was not looked for, only their markers'],
    ['long texts, not recorded as looked for', () => LONG, null, 'its result does not say what was looked for of the text of its test entries'],
  ])('%s: not a fix, since an app can log a text without its marker', async (_name, text, searched, why) => {
    const ctx = await setup(text);
    const { event, row, summary, status } = await after(ctx, olderPass(ctx, 'listening\nnote saved: hi there\n', searched));
    expect(status).toBe('open');
    expect(event).toMatchObject({ type: 'not_evaluated', detail: expect.stringContaining(why) });
    expect(row).toMatchObject({ change: 'not_evaluated', explanation: expect.stringContaining(why) });
    expect(summary).not.toContain('is verified fixed');
  });

  it('counts every entry when more models than kinds of users wrote for one field', async () => {
    const { writers } = fakeWriters(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'], (_r, model) => (model === 'm6' ? 'hi there' : SHORT));
    const ctx = await setup(SHORT, writers);
    const { event } = await after(ctx, olderPass(ctx, 'listening\nnote saved: hi there\n', (text) => text !== 'hi there'));
    expect(event.detail).toContain('the text of 1 of the 6 test entries was not looked for, only its markers');
  });

  // Regression: the lab put words of its own after a text of a word or two and looked for the two
  // together, so a pass closed the finding of an app that logged the model's words alone.
  it('a short text that was looked for with words of the lab after it: not a fix', async () => {
    const ADDED = 'test entry written as a new user';
    const ctx = await setup((u) => (u === 'new-user' ? 'hi there' : SHORT));
    const pass = olderPass(ctx, 'listening\nnote saved: hi there\n', () => true);
    for (const e of pass.observations[0]!.evidence) {
      const padded = e.data.text === 'hi there';
      const text = padded ? `hi there ${ADDED}` : String(e.data.text);
      Object.assign(e.data, { text, text_searched_chars: text.length, text_chars: text.length, ...(padded ? { text_added_by_lab: ADDED } : {}) });
    }
    const { event, row, status } = await after(ctx, pass);
    const why = 'the text of 1 of the 4 test entries was only looked for together with words that the lab had added to it, and an app can log a text without them';
    expect(status).toBe('open');
    expect(event).toMatchObject({ type: 'not_evaluated', detail: expect.stringContaining(why) });
    expect(row).toMatchObject({ change: 'not_evaluated', explanation: expect.stringContaining(why) });
  });

  it('long texts, of which only the start was looked for', async () => {
    const searched = () => true;
    const ctx = await setup(LONG);
    const evidence = (sha: string) =>
      `the markers of the test entries for this field were not found in the complete captured output on commit ${sha.slice(0, 7)}, and neither were the first 24 characters of their texts; the rest of each text was not looked for. ${LIMIT}`;
    const { b, event, row, summary, status } = await after(ctx, olderPass(ctx, 'listening', searched));
    expect(status).toBe('verified_fixed');
    expect(event.detail.split('The evidence: ')[1]).toBe(evidence(C2));
    expect(row.change).toBe('fixed');
    expect(row.explanation.split('The evidence: ')[1]).toBe(evidence(C2));
    expect(summary).toContain(`on a newer commit, ${evidence(C2)} Finding `);
    // The row of an item that was satisfied before as well.
    const c = await ctx.run(C3, olderPass(ctx, 'listening', searched));
    const again = ctx.reviews.compareRuns(ctx.w.alex.id, b.id, c.id)!.checks[0]!.observations[0]!;
    expect(again.explanation.split('The evidence in the head run: ')[1]).toBe(evidence(C3));
  });
});
