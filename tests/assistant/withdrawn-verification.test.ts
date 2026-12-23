import { describe, expect, it } from 'vitest';
import { recordsLines } from '../../src/assistant/index.ts';
import { findingRecords } from '../../src/assistant/prompt.ts';
import { checkOutcomeClaims } from '../../src/assistant/citations.ts';
import { addRun, failResult, fakeReviews, openFinding, world } from './helpers.ts';

describe('withdrawn verification', () => {
  it('shows verification required as unresolved without asserting a new failure', () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const f = openFinding(w.store, w.project, run);
    const withdrawn = { ...f, status: 'verification_required' as const, resolvedRunId: null };
    const store = new Proxy(w.store, { get(target, key) {
      if (key === 'listFindings') return (_u: string, _p: string, options?: {status?: string}) => !options || options.status === 'verification_required' ? [withdrawn] : [];
      return Reflect.get(target, key);
    } });
    const text = recordsLines(store, fakeReviews(store), w.alice.id, w.project.id, 'Show findings').map((l) => l.text).join('\n');
    expect(text).toMatch(/verification required/i);
    expect(text).toContain(f.id);
    const overview = recordsLines(store, fakeReviews(store), w.alice.id, w.project.id, 'Overview').map((l) => l.text).join('\n');
    expect(overview).toMatch(/1 verification required/i);
    expect(overview).toMatch(/0 resolved/i);
    expect(checkOutcomeClaims(`[${f.id}] passed.`, { reports: [], findings: [withdrawn] }).contradicted).toBeGreaterThan(0);
    expect(checkOutcomeClaims(`[${f.id}] failed.`, { reports: [], findings: [withdrawn] }).unverified).toBeGreaterThan(0);
  });

  it('qualifies an invalidated historic resolution even after a later resolution', () => {
    const w = world();
    const old = addRun(w.store, w.project, { results: [failResult()] });
    const f = openFinding(w.store, w.project, old);
    const later = addRun(w.store, w.project, { results: [] });
    const events = [
      { id: 'a', findingId: f.id, projectId: f.projectId, runId: old.id, observationId: null, type: 'verified_fixed' as const, detail: 'Verified fixed.', createdAt: '1' },
      { id: 'b', findingId: f.id, projectId: f.projectId, runId: old.id, observationId: null, type: 'verification_withdrawn' as const, detail: 'Audit withdrawal of verification event a: unsupported.', createdAt: '2' },
      { id: 'c', findingId: f.id, projectId: f.projectId, runId: later.id, observationId: null, type: 'verified_fixed' as const, detail: 'Verified fixed.', createdAt: '3' },
    ];
    const store = new Proxy(w.store, { get(target, key) {
      if (key === 'getFinding') return () => ({ finding: { ...f, status: 'verified_fixed', resolvedRunId: later.id }, events });
      return Reflect.get(target, key);
    } });
    const record = findingRecords(store, w.alice.id, w.project.id)[0]!;
    expect(record.events[0]).toMatchObject({ type: 'verified_fixed', invalidated: true });
    expect(record.events[2]).not.toMatchObject({ invalidated: true });
    const supplied = { reports: [w.store.getRunReport(w.alice.id, old.id)!, w.store.getRunReport(w.alice.id, later.id)!], findings: [record] };
    expect(checkOutcomeClaims(`[${f.id}] was fixed in [${old.id}].`, supplied).contradicted).toBeGreaterThan(0);
    expect(checkOutcomeClaims(`[${f.id}] was fixed in [${later.id}].`, supplied).contradicted).toBe(0);
  });

  it('retains a valid resolution event when the withdrawn event shares its run', () => {
    const w = world();
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const f = openFinding(w.store, w.project, run);
    const event = { findingId: f.id, projectId: f.projectId, runId: run.id, observationId: null, type: 'verified_fixed' as const, detail: 'Fixed.', createdAt: '1' };
    const events = [ { ...event, id: 'a' }, { ...event, id: 'b' }, { ...event, id: 'w', type: 'verification_withdrawn' as const, detail: 'Audit withdrawal of verification event a: unsupported.' } ];
    const store = new Proxy(w.store, { get(target, key) {
      if (key === 'getFinding') return () => ({ finding: { ...f, status: 'verified_fixed', resolvedRunId: run.id }, events });
      return Reflect.get(target, key);
    } });
    const record = findingRecords(store, w.alice.id, w.project.id)[0]!;
    expect(record.events[0]).toMatchObject({ invalidated: true });
    expect(record.events[1]).not.toHaveProperty('invalidated');
  });
});
