import { describe, expect, it } from 'vitest';
import type { FindingEvent, FindingWithEvents } from '../../src/core/types.ts';
import { eventInvalidated } from '../../src/web/labels.ts';
import { renderFinding } from '../../src/web/views/finding.ts';

const old: FindingEvent = { id: 'fev_old', findingId: 'fnd_one', projectId: 'prj_one', runId: 'run_old', observationId: null, type: 'verified_fixed', detail: 'Old claim.', createdAt: '2026-01-01T00:00:00Z' };
const withdrawal: FindingEvent = { ...old, id: 'fev_withdrawn', type: 'verification_withdrawn', detail: `Audit withdrawal of verification event ${old.id}: unsupported.` };

describe('verification presentation', () => {
  it('qualifies only the exact event, including when a valid fix shares its run', () => {
    const later = { ...old, id: 'fev_later', runId: 'run_later' };
    const sameRun = { ...old, id: 'fev_valid' };
    const other = { ...old, id: 'fev_other', findingId: 'fnd_other' };
    expect(eventInvalidated(old, [old, withdrawal, sameRun, later])).toBe(true);
    expect(eventInvalidated(sameRun, [old, withdrawal, sameRun, later])).toBe(false);
    expect(eventInvalidated(later, [old, withdrawal, sameRun, later])).toBe(false);
    expect(eventInvalidated(other, [other, withdrawal])).toBe(false);
    const generic = { ...withdrawal, detail: 'Audit withdrawal of unsupported verification: the original resolution event is missing. This is not a new observation.' };
    expect(eventInvalidated(sameRun, [sameRun, generic])).toBe(false);
    expect(eventInvalidated(old, [old, { ...withdrawal, detail: 'Audit withdrawal of verification event fev_old_extra: unsupported.' }])).toBe(false);
  });
  it('shows the status and labels the historical claim without calling it a new failure', () => {
    const data: FindingWithEvents = { finding: { id: 'fnd_one', projectId: 'prj_one', checkId: 'input-not-logged', key: 'body', kind: 'failed_assertion', title: 'Input', severity: 'high', status: 'verification_required', firstRunId: 'run_first', lastSeenRunId: 'run_first', lastSeenCommitSha: 'abcdef0123', resolvedRunId: null, createdAt: old.createdAt, updatedAt: old.createdAt }, events: [old, withdrawal] };
    const text = renderFinding({ mode: 'fixture', user: null, csrfToken: null }, data);
    expect(text).toContain('Verification required');
    expect(text).toContain('Verified fixed (invalidated)');
    expect(text).toContain('Verification withdrawn (not a new failure)');
    expect(text).toContain(withdrawal.detail);
  });
});
