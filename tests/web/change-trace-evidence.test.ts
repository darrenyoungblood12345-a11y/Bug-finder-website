import { describe, expect, it } from 'vitest';
import type { RunComparison } from '../../src/core/ports.ts';
import type { EvidenceRecord, FindingWithEvents, ObservationWithEvidence } from '../../src/core/types.ts';
import { renderCompare } from '../../src/web/views/compare.ts';
import { renderFinding } from '../../src/web/views/finding.ts';
import { observationBlock } from '../../src/web/views/run.ts';

const ctx = { mode: 'fixture', user: null, csrfToken: null } as const;
const evidence: EvidenceRecord = { id: 'e', observationId: 'o', checkResultId: 'c', runId: 'r', projectId: 'p', type: 'note', summary: 'Stored summary', data: { model: 'm', user_type: 'user', field: 'body', text: 'a reminder to bring the projector on Thursday', in_logs: false }, redactions: [], position: 0 };

describe('change trace evidence', () => {
  it('keeps observation warnings visible and uses the source check version for evidence', () => {
    const o = { title: 'Field', status: 'satisfied', severity: 'low', expected: 'Expected', observed: 'Observed', location: { type: 'scenario', scenario: 'input', step: 'submit' }, remediation: null, evidence: [evidence] } as unknown as ObservationWithEvidence;
    const out = observationBlock(o, '1', true).toString();
    expect(out).toContain('Unreliable negative evidence');
    expect(out).toContain('whether the text was looked for is not on record');
    expect(out).not.toContain('first 24 characters');
  });

  it('keeps evidence summaries and redactions visible while exposing masked output in a native disclosure', () => {
    const log = { ...evidence, type: 'process_log' as const, summary: 'Captured log', data: { lines: ['<masked>'] }, redactions: ['Secrets removed'] };
    const o = { title: 'Log', status: 'violated', severity: 'high', expected: 'Expected', observed: 'Observed', location: { type: 'scenario', scenario: 's', step: 'x' }, remediation: null, evidence: [log] } as unknown as ObservationWithEvidence;
    const out = observationBlock(o, '1').toString();
    expect(out.indexOf('Captured log')).toBeLessThan(out.indexOf('<details class="evidence-disclosure">'));
    expect(out.indexOf('Secrets removed')).toBeLessThan(out.indexOf('<details class="evidence-disclosure">'));
    expect(out).toContain('<summary>Show captured output</summary>');
    expect(out).toContain('&lt;masked&gt;');
  });

  it('shows real history in order without inventing a verification', () => {
    const data = { finding: { id: 'f', projectId: 'p', checkId: 'input-not-logged', kind: 'failed_assertion', title: 'Input', severity: 'high', status: 'verification_required', firstRunId: 'r1', lastSeenRunId: 'r1', lastSeenCommitSha: 'abcdef0123', resolvedRunId: null }, events: [
      { id: 'e2', runId: 'r2', type: 'verification_withdrawn', detail: 'Audit withdrawal.', createdAt: '2026-02-01T00:00:00Z' },
      { id: 'e1', runId: 'r1', type: 'opened', detail: 'Observed.', createdAt: '2026-01-01T00:00:00Z' },
    ] } as unknown as FindingWithEvents;
    const out = renderFinding(ctx, data, 'Weak verification warning', new Map([['e2', 'Event warning']]));
    const trace = out.indexOf('id="finding-trace-heading"');
    expect(trace).toBeGreaterThan(-1);
    expect(out.indexOf('<strong>Status:</strong>')).toBeLessThan(trace);
    expect(out.indexOf('Weak verification warning')).toBeLessThan(trace);
    expect(out.indexOf('<dt>Kind</dt>')).toBeLessThan(trace);
    expect(out.indexOf('<dt>Last seen</dt>')).toBeLessThan(trace);
    expect(trace).toBeLessThan(out.indexOf('<h2>What was found</h2>'));
    expect(out).toContain('class="events trace"');
    expect(out).toContain('class="card trace-panel"');
    expect(out.match(/class="events trace"/g)).toHaveLength(1);
    expect(out.match(/Observed\./g)).toHaveLength(1);
    expect(out).toContain('Event warning');
    expect(out).toContain('href="/runs/r1">Run r1</a>');
    expect(out).toContain('href="/runs/r2">Run r2</a>');
    expect(out.indexOf('Observed.')).toBeLessThan(out.indexOf('Audit withdrawal.'));
    expect(out).toContain('Verification required');
    expect(out).toContain('Verification withdrawn (not a new failure)');
    expect(out).not.toContain('<dt>Resolved by</dt>');
  });

  it('labels recorded run context, distinct check versions and absent observations without implying evaluation', () => {
    const base = { id: 'base', state: 'running', failure: null, cancelRequestedAt: null, labUnreachableSince: '2026-01-01T02:00:00Z', labJobMissingSince: '2026-01-01T03:00:00Z', createdAt: '2026-01-01T01:00:00Z', finishedAt: null, commitSha: 'aaaaaaa', commitSummary: 'Base' };
    const head = { ...base, id: 'head', state: 'complete', labUnreachableSince: null, labJobMissingSince: null, createdAt: '2026-02-01T02:00:00Z', finishedAt: '2026-02-01T03:00:00Z', commitSha: 'bbbbbbb', commitSummary: 'Head' };
    const entry = { title: 'Check', base: null, head: null, baseState: 'pending', headState: 'missing', observations: [{ title: 'Item', change: 'not_evaluated', explanation: 'No verdict.', base: null, head: null, findingId: null }] };
    const cmp = { base, head, relation: 'unknown', checks: [{ ...entry, check: { id: 'check', version: '1' } }, { ...entry, check: { id: 'check', version: '2' } }] } as unknown as RunComparison;
    const out = renderCompare(ctx, 'p', 'org/repo', cmp);
    expect(out).toContain('Showing stored run information; this comparison does not refresh the lab.');
    expect(out).toContain('Recorded state:');
    expect(out).toContain('Running');
    expect(out).toContain('Finished');
    expect(out).toContain('Requested: 2026-01-01 01:00:00 UTC');
    expect(out).toContain('Lab unreachable as last recorded since 2026-01-01 02:00:00 UTC');
    expect(out).toContain('Lab job missing as last recorded since 2026-01-01 03:00:00 UTC');
    expect(out).toContain('Finished: 2026-02-01 03:00:00 UTC');
    expect(out).toContain('check@1');
    expect(out).toContain('check@2');
    expect(out).toContain('No observation recorded for this item in this run.');
    expect(out).not.toContain('Not observed in this run.');
    expect(out).toContain('Requested; the run has not finished yet');
    expect(out).toContain('Requested; the finished run has no result for this check');
  });

  it('compares the actual side states and does not invent commit ancestry', () => {
    const cmp = { base: { id: 'base', state: 'complete', createdAt: '2026-01-01T00:00:00Z', commitSha: 'aaaaaaa', commitSummary: 'Base' }, head: { id: 'head', state: 'failed', createdAt: '2026-02-01T00:00:00Z', commitSha: 'bbbbbbb', commitSummary: 'Head' }, relation: 'unknown', checks: [{ check: { id: 'check', version: '1' }, title: 'Check', base: { outcome: 'fail', summary: 'Reported', reason: null, reliabilityWarning: 'Historical warning text' }, head: null, headState: 'incomplete', observations: [] }] } as unknown as RunComparison;
    const out = renderCompare(ctx, 'p', 'org/repo', cmp);
    expect(out).toContain('relation unknown');
    expect(out).toContain('class="compare compare--map"');
    expect(out).toContain('Historical warning text');
    expect(out).toContain('Requested; the run did not finish, so there is no result');
    expect(out).toContain('scope="col">Base');
    expect(out).toContain('scope="col">Head');
    expect(out).toContain('/runs/base');
    expect(out).toContain('/runs/head');
  });
});
