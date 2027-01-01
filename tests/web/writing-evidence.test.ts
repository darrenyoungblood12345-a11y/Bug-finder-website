import { describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import type { EvidenceRecord, ObservationWithEvidence, RunReport } from '../../src/core/types.ts';
import { evidenceBlock as evidenceBlockOf, observationBlock, renderRun } from '../../src/web/views/run.ts';

function record(type: EvidenceRecord['type'], data: EvidenceRecord['data'], redactions: string[] = []): EvidenceRecord {
  return { id: 'evd_1', observationId: 'obs_1', checkResultId: 'chk_1', runId: 'run_1', projectId: 'prj_1', type, summary: 'A summary', data, redactions, position: 0 };
}

const evidenceBlock = (e: EvidenceRecord, checkVersion = CHECK_INPUT_NOT_LOGGED.version) => evidenceBlockOf(e, checkVersion);

describe('input-logging evidence on the run page', () => {
  it('shows a writing as text, with who wrote it and whether it reached the logs, escaped', () => {
    const out = evidenceBlock(
      record('note', { model: 'example-small', user_type: 'Messy paste', input: 'New note', field: 'body', text: '<script>alert(1)</script> "list" & more', in_logs: true }),
    ).toString();
    expect(out).toContain('Written by example-small as Messy paste');
    expect(out).toContain('for New note \u203a body');
    expect(out).toContain('Found in the captured output');
    expect(out).toContain('<blockquote class="writing" dir="auto">&lt;script&gt;alert(1)&lt;/script&gt; &quot;list&quot; &amp; more</blockquote>');
    expect(out).not.toContain('<script>');
    expect(out).toContain('<summary>Show evidence details</summary>');
  });

  it('shows writing metadata and redactions without rendering HTML from stored fields', () => {
    const out = evidenceBlock(record('note', { model: 'm', user_type: 'u', field: 'f', text: 'hello', in_logs: false, text_searched: true, marker: '<marker>', extra: '<script>' }, ['Removed <secret>'])).toString();
    expect(out).toContain('A summary');
    expect(out).toContain('Removed &lt;secret&gt;');
    expect(out).toContain('<summary>Show evidence details</summary>');
    expect(out).toContain('&quot;text_searched&quot;: true');
    expect(out).toContain('&lt;marker&gt;');
    expect(out).not.toContain('<script>');
    expect(out).not.toContain('Nothing was removed');
  });

  it('says when a writing was not found', () => {
    const out = evidenceBlock(record('note', { model: 'm', user_type: 'New user', field: 'title', text: 'hello', in_logs: false })).toString();
    // A marker that is not there is no proof about the text, so it is not shown as a success.
    expect(out).toContain('Marker not found in the captured output');
    expect(out).not.toContain('badge--pass');
  });

  it('says when the text was looked for as well', () => {
    const note = (text_searched: boolean) => evidenceBlock(record('note', { model: 'm', user_type: 'New user', field: 'title', text: 'hello', in_logs: false, text_searched })).toString();
    expect(note(true)).toContain('Marker and text not found in the captured output');
    expect(note(false)).toContain('Marker not found in the captured output');
  });

  it('regression: says which words of a writing are the lab\'s and not the model\'s', () => {
    const data = { model: 'm', user_type: 'New user', field: 'title', text: 'hello test entry <1>', in_logs: false };
    expect(evidenceBlock(record('note', { ...data, text_added_by_lab: 'test entry <1>' })).toString()).toContain('The lab added the words at its end, "test entry &lt;1&gt;", and looked for the text only together with them.');
    expect(evidenceBlock(record('note', data)).toString()).not.toContain('The lab added');
  });

  it('regression: does not say that version 1 looked for the text, which is not on record', () => {
    const data = { model: 'm', user_type: 'New user', field: 'title', text: 'a reminder to bring the projector on Thursday', in_logs: false };
    expect(evidenceBlock(record('note', data), '1').toString()).toContain('Marker not found in the captured output (whether the text was looked for is not on record)');
    expect(evidenceBlock(record('note', data), '2').toString()).toContain('Marker and the first 24 characters of the text not found');
    expect(observationBlock({ title: 'field', status: 'satisfied', severity: 'low', expected: '', observed: '', location: { type: 'scenario', scenario: 'input', step: 'submit' }, remediation: null, evidence: [record('note', data)] } as unknown as ObservationWithEvidence, '1', true).toString()).not.toContain('24 characters');
  });

  it('says when a writing was not evaluated', () => {
    const out = evidenceBlock(record('note', { model: 'm', user_type: 'New user', field: 'title', text: 'hello', in_logs: null })).toString();
    expect(out).toContain('Not evaluated');
  });

  it('shows masked log lines as lines', () => {
    const out = evidenceBlock(record('process_log', { lines: ['POST /notes body=hi ref [marker]', 'login <b>'] }, ['test markers replaced by [marker]'])).toString();
    expect(out).toContain('<pre class="json log-lines">POST /notes body=hi ref [marker]\nlogin &lt;b&gt;</pre>');
    expect(out).toContain('<li>test markers replaced by [marker]</li>');
  });

  it('keeps the JSON view for any other evidence', () => {
    const out = evidenceBlock(record('note', { reason: 'something else' })).toString();
    expect(out).toContain('class="json"');
    expect(out).toContain('Evidence (note):');
  });
});

describe('an input-logging result on the run page', () => {
  it('labels legacy satisfied observations without discrediting violations or current checks', () => {
    const observation = { title: 'field', status: 'satisfied', severity: 'low', expected: '', observed: '', location: { type: 'scenario', scenario: 'input', step: 'submit' }, remediation: null, evidence: [] } as unknown as ObservationWithEvidence;
    expect(observationBlock(observation, '2', true).toString()).toContain('Unreliable negative evidence');
    expect(observationBlock({ ...observation, status: 'violated' }, '2', true).toString()).not.toContain('Unreliable negative evidence');
    expect(observationBlock(observation, '3', true).toString()).toContain('cannot establish that input the app processes stays out of the captured output');
    expect(observationBlock(observation, '4').toString()).not.toContain('Unreliable negative evidence');
  });
  function page(checkId: string, version: string): string {
    const report = {
      run: { id: 'run_1', commitSha: 'a'.repeat(40), commitSummary: '', mode: 'fixture', state: 'complete', attempt: 1, createdAt: '2026-01-01T00:00:00Z', checksRequested: [{ id: checkId, version }] },
      project: { id: 'prj_1', repoFullName: 'example-org/app' },
      checks: [{ checkId, checkVersion: version, kind: 'assertion', outcome: 'pass', summary: 'Stored words.', reason: null, durationMs: 1, observations: [] }],
    } as unknown as RunReport;
    return renderRun({ mode: 'fixture', user: null, csrfToken: null }, { report, syncFailed: false, events: [], previousRunId: null });
  }
  const NOTE = 'Not finding them is evidence about those entries, not proof about all user input.';

  it('warns about unreliable historical passes even when no finding exists, while preserving the stored result', () => {
    for (const version of ['1', '2', '3']) {
      const result = page(CHECK_INPUT_NOT_LOGGED.id, version);
      expect(result).toContain('Historical warning');
      expect(result).toContain('unreliable');
      expect(result).toContain('Observed violations remain valid.');
      expect(result).not.toContain(NOTE);
      expect(result).toContain('Stored words.');
      expect(result.includes('could count a test entry that the app had rejected')).toBe(version === '3');
      expect(result).toContain('Pass');
      expect(result).toContain('<h3>Generated input not in captured output</h3>');
      expect(result).toContain(`input-not-logged@${version}`);
    }
    expect(page(CHECK_INPUT_NOT_LOGGED.id, CHECK_INPUT_NOT_LOGGED.version)).toContain(NOTE);
    expect(page(CHECK_INPUT_NOT_LOGGED.id, CHECK_INPUT_NOT_LOGGED.version)).not.toContain('Historical warning');
  });

  it('says it for no other check', () => {
    expect(page(CHECK_SESSION_COOKIE_HTTPONLY.id, CHECK_SESSION_COOKIE_HTTPONLY.version)).not.toContain(NOTE);
  });
});
