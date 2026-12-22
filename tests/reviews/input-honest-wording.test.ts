import { describe, expect, it } from 'vitest';
import { buildChangeSummary } from '../../src/assistant/summary.ts';
import { CHECK_CATALOG, CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { inputLoggingResult } from '../../src/lab/checks/input-logging.ts';
import { submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import type { PageContext } from '../../src/web/layout.ts';
import { renderCompare } from '../../src/web/views/compare.ts';
import { renderFinding } from '../../src/web/views/finding.ts';
import { renderRun } from '../../src/web/views/run.ts';
import { fakeWriters } from '../lab-checks/traffic-helpers.ts';
import { C1, C2, scriptedLab, service, token, world } from './helpers.ts';

// Regression: an app that still logged every user text, only without the lab's marker, passed the
// check when the text was short; its finding became verified fixed, and the pages said that user
// input stays out of the logs.

const KEY = 'input:/notes:body';
const PAGE: PageContext = { mode: 'fixture', user: null, csrfToken: null };
/** What no page may say: the check looks for what the lab submitted, not for user input in general. */
const NEVER = /stays? out of (?:the )?logs|not in the logs|was not logged|never logged|input not logged/i;

async function setup(text: string | ((userType: string) => string)) {
  const manifest = { signIn: null, inputs: [{ path: '/notes', label: 'Note', fields: ['body'] }] };
  const { writers } = fakeWriters(['m'], (r) => (typeof text === 'string' ? text : text(r.userType.id)));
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
    expect(observations[0]!.observed).toContain('The text of 1 of them was too short to look for, so only the markers of that one were.');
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
    const evidence = `the test entry for this field was not found in the complete captured output on commit ${short}. This is evidence about the test entries, not proof about all user input.`;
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
  });
});
