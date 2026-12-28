import type Database from 'better-sqlite3';
import type { Store } from '../core/ports.ts';
import { CHECK_INPUT_NOT_LOGGED } from '../checks/catalog.ts';
import { INPUT_EVIDENCE_RULE, whyVersionUnproven } from '../checks/input-evidence.ts';
import { eventInvalidated } from '../reviews/history.ts';
import { evidenceReader, project, projectFinding, relationLookup } from '../reviews/ledger.ts';

/** The detail identifies the exact historical event, not just its run (runs may contain mixed results). */
export const INPUT_AUDIT_NAME = 'input-resolution';

/**
 * Withdraws the fixes in the history that the evidence rule of today does not bear out, once for each
 * INPUT_EVIDENCE_RULE. settleProject only looks at what resolves a finding now; a fix that a later
 * reopening ended still says "Verified fixed" for its run. One that was withdrawn already, by an
 * earlier audit or by settleProject, is left alone.
 * Run under one SQLite write transaction before the store escapes to any reader.
 */
export function auditInputResolutions(db: Database.Database, store: Store): void {
  db.transaction(() => {
    const done = db.prepare('SELECT version FROM audit_versions WHERE name = ?').get(INPUT_AUDIT_NAME) as { version: number } | undefined;
    if (done && done.version >= INPUT_EVIDENCE_RULE) return;
    const findings = db.prepare(`SELECT f.id, f.project_id AS projectId, p.user_id AS userId
      FROM findings f JOIN projects p ON p.id = f.project_id
      WHERE f.check_id = ? AND f.kind = 'failed_assertion'`).all(CHECK_INPUT_NOT_LOGGED.id) as Array<{ id: string; projectId: string; userId: string }>;
    for (const row of findings) {
      const item = store.getFinding(row.userId, row.id);
      if (!item) throw new Error('Audit finding disappeared');
      const { finding, events } = item;
      /** Whether a result of this version can be evidence for this item. */
      const reliable = (version: string) => whyVersionUnproven(version, finding.key) === null;
      const reader = evidenceReader(store, row.projectId);
      const samples = reader.samples(finding.checkId, finding.key);
      const relation = relationLookup(store, row.projectId);
      const projection = projectFinding(store, reader, finding, relation);
      // Even if an observation was deleted, the finding and its history still identify
      // problem runs. Never allow the remaining observations to erase those anchors.
      const isProblemEvent = (e: typeof events[number]) => e.type === 'opened' || e.type === 'observed_again' || e.type === 'reopened';
      const problemRunIds = new Set([finding.firstRunId, finding.lastSeenRunId, ...events.filter(isProblemEvent).map(e => e.runId)]);
      const validResolver = projection.candidates.find(s => reliable(s.result.checkVersion) &&
        projection.commitsKnown && projection.commits.every(sha => relation(sha, s.run.commitSha) === 'ahead'));
      const corrected = new Set<string>();
      for (const event of events.filter(e => e.type === 'verified_fixed')) {
        if (eventInvalidated(event, events)) {
          corrected.add(event.id);
          continue;
        }
        // If an event names an observation, no other result can stand in for it.
        // A deleted observation (NULL) may be identified by run only when unambiguous.
        const candidates = event.observationId
          ? samples.filter(s => s.run.id === event.runId && s.observation?.id === event.observationId && s.observation.status === 'satisfied')
          : samples.filter(s => s.run.id === event.runId && s.observation?.status === 'satisfied');
        if (!event.observationId) {
          // An unlinked event might have referred to any result in the run, including one
          // which no longer qualifies as evidence or has lost its item observation.
          const runVersions = db.prepare('SELECT DISTINCT check_version AS version FROM check_results WHERE project_id = ? AND run_id = ? AND check_id = ?')
            .all(row.projectId, event.runId, finding.checkId) as Array<{ version: string }>;
          if (runVersions.some(v => reliable(v.version)) && runVersions.some(v => !reliable(v.version))) {
            throw new Error(`Cannot identify mixed-version resolution event ${event.id}`);
          }
        }
        const versions = new Set(candidates.map(s => s.result.checkVersion));
        if ([...versions].some(reliable) && ![...versions].every(reliable)) throw new Error(`Cannot identify mixed-version resolution event ${event.id}`);
        const legacyOrMissing = versions.size === 0 || ![...versions].every(reliable);
        // Later, explicitly recorded regressions do not retroactively invalidate a
        // historically sound claim. Unrecorded problem evidence remains a blocker.
        const eventIndex = events.indexOf(event);
        const before = new Set(events.slice(0, eventIndex).filter(isProblemEvent).map(e => e.runId));
        before.add(finding.firstRunId);
        const laterOnly = new Set(events.slice(eventIndex + 1).filter(isProblemEvent).map(e => e.runId).filter(id => !before.has(id)));
        const historicProblems = projection.problems.filter(p => !laterOnly.has(p.run.id));
        const historicRunIds = [...problemRunIds].filter(id => !laterOnly.has(id));
        const historicRuns = historicRunIds.map(id => store.getRunUnscoped(id));
        const historicAnchorsKnown = historicRuns.every(run => run && run.projectId === row.projectId);
        const historicShas = new Set(historicRuns.flatMap(run => run ? [run.commitSha] : []));
        if (!laterOnly.has(finding.lastSeenRunId)) historicShas.add(finding.lastSeenCommitSha);
        const eventProjection = project([...historicProblems, ...candidates], relation,
          { runIds: historicRunIds, commits: [...historicShas], known: historicAnchorsKnown });
        const supported = eventProjection.resolver !== null && reliable(eventProjection.resolver.result.checkVersion);
        if (!legacyOrMissing && supported) continue;
        corrected.add(event.id);
        store.addFindingEvent({ findingId: finding.id, projectId: finding.projectId, runId: event.runId, observationId: null,
          type: 'verification_withdrawn', detail: `Audit withdrawal of verification event ${event.id}: its resolution is not supported by reliable input-logging evidence. This corrects the historical claim and is not a new observation.` });
      }
      if (finding.status === 'verified_fixed') {
        const by = validResolver;
        if (!by) {
          // Older data may have lost its history: still anchor a correction to its stored resolver.
          if (!events.some(e => e.type === 'verified_fixed' && e.runId === finding.resolvedRunId) && finding.resolvedRunId) {
            store.addFindingEvent({ findingId: finding.id, projectId: finding.projectId, runId: finding.resolvedRunId, observationId: null,
              type: 'verification_withdrawn', detail: 'Audit withdrawal of unsupported verification: the original resolution event is missing. This is not a new observation.' });
          }
          store.updateFinding(finding.id, { status: 'verification_required', resolvedRunId: null });
        } else if (finding.resolvedRunId !== by.run.id || !events.some(e => e.type === 'verified_fixed' && e.runId === by.run.id && !corrected.has(e.id))) {
          if (finding.resolvedRunId !== by.run.id) store.updateFinding(finding.id, { status: 'verified_fixed', resolvedRunId: by.run.id });
          store.addFindingEvent({ findingId: finding.id, projectId: finding.projectId, runId: by.run.id,
            observationId: by.observation?.id ?? null, type: 'verified_fixed',
            detail: 'The audit found reliable satisfied evidence on a commit proven to descend from every recorded problem commit; this finding is verified fixed.' });
        }
      }
    }
    db.prepare('INSERT INTO audit_versions (name, version) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET version = excluded.version').run(INPUT_AUDIT_NAME, INPUT_EVIDENCE_RULE);
  }).immediate();
}
