import { describe, expect, it } from 'vitest';
import type { EvidenceRecord } from '../../src/core/types.ts';
import { evidenceBlock } from '../../src/web/views/run.ts';

function record(type: EvidenceRecord['type'], data: EvidenceRecord['data'], redactions: string[] = []): EvidenceRecord {
  return { id: 'evd_1', observationId: 'obs_1', checkResultId: 'chk_1', runId: 'run_1', projectId: 'prj_1', type, summary: 'A summary', data, redactions, position: 0 };
}

describe('input-logging evidence on the run page', () => {
  it('shows a writing as text, with who wrote it and whether it reached the logs, escaped', () => {
    const out = evidenceBlock(
      record('note', { model: 'example-small', user_type: 'Messy paste', input: 'New note', field: 'body', text: '<script>alert(1)</script> "list" & more', in_logs: true }),
    ).toString();
    expect(out).toContain('Written by example-small as Messy paste');
    expect(out).toContain('for New note \u203a body');
    expect(out).toContain('Found in the logs');
    expect(out).toContain('<blockquote class="writing" dir="auto">&lt;script&gt;alert(1)&lt;/script&gt; &quot;list&quot; &amp; more</blockquote>');
    expect(out).not.toContain('<script>');
    expect(out).not.toContain('class="json"');
  });

  it('says when a writing was not found', () => {
    const out = evidenceBlock(record('note', { model: 'm', user_type: 'New user', field: 'title', text: 'hello', in_logs: false })).toString();
    expect(out).toContain('Not in the logs');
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
