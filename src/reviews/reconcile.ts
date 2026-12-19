import { NON_VERDICT_OUTCOMES } from '../lab/contract.ts';
import { catalogTitle } from '../checks/catalog.ts';
import type { Store } from '../core/ports.ts';
import type { CheckResultWithObservations, CommitRelation, Finding, FindingKind, ObservationWithEvidence, Run } from '../core/types.ts';
import { clause, outcomeWords, shortSha } from './text.ts';

export function relationTo(run: Run, sha: string): CommitRelation {
  if (sha === run.commitSha) return 'identical';
  return run.commitRelations[sha] ?? 'unknown';
}

function isProblem(observation: ObservationWithEvidence): boolean {
  return observation.status === 'violated' || observation.status === 'suspected';
}

function openFindingsOf(store: Store, projectId: string, checkId: string): Finding[] {
  return store.listFindingsForProject(projectId).filter((f) => f.checkId === checkId && f.status === 'open');
}

/**
 * Updates findings from the stored results of a finished run. Must run inside a store
 * transaction, once per run.
 */
export function reconcileCompletedRun(store: Store, run: Run): void {
  const report = store.getRunReportUnscoped(run.id);
  if (!report) return;
  const short = shortSha(run.commitSha);

  for (const result of report.checks) {
    const title = catalogTitle(result.checkId);
    if (NON_VERDICT_OUTCOMES.includes(result.outcome)) {
      for (const finding of openFindingsOf(store, run.projectId, result.checkId)) {
        store.addFindingEvent({
          findingId: finding.id,
          projectId: run.projectId,
          runId: run.id,
          observationId: null,
          type: 'not_evaluated',
          detail: `The check "${title}" ${outcomeWords(result.outcome)} on commit ${short} (${clause(result.reason) || 'no reason given'}), so this finding was not evaluated and stays open.`,
        });
      }
      continue;
    }
    reconcileVerdict(store, run, result, title, short);
  }
}

function reconcileVerdict(store: Store, run: Run, result: CheckResultWithObservations, title: string, short: string): void {
  const kind: FindingKind = result.kind === 'assertion' ? 'failed_assertion' : 'source_suspicion';
  const seenKeys = new Set<string>();

  for (const observation of result.observations) {
    if (!isProblem(observation)) continue;
    seenKeys.add(observation.key);
    const word = observation.status === 'violated' ? 'failed' : 'was flagged';
    const existing = store.findFinding(run.projectId, result.checkId, observation.key);
    if (!existing) {
      const finding = store.insertFinding({
        projectId: run.projectId,
        checkId: result.checkId,
        key: observation.key,
        kind,
        title: observation.title,
        severity: observation.severity,
        firstRunId: run.id,
        lastSeenRunId: run.id,
        lastSeenCommitSha: run.commitSha,
      });
      store.addFindingEvent({
        findingId: finding.id,
        projectId: run.projectId,
        runId: run.id,
        observationId: observation.id,
        type: 'opened',
        detail: `"${observation.title}" ${word} on commit ${short} in the check "${title}".`,
      });
      continue;
    }
    const seen = { lastSeenRunId: run.id, lastSeenCommitSha: run.commitSha, title: observation.title, severity: observation.severity };
    if (existing.status === 'open') {
      store.updateFinding(existing.id, seen);
      store.addFindingEvent({
        findingId: existing.id,
        projectId: run.projectId,
        runId: run.id,
        observationId: observation.id,
        type: 'observed_again',
        detail: `"${observation.title}" ${word} again on commit ${short}.`,
      });
    } else {
      store.updateFinding(existing.id, { ...seen, status: 'open', resolvedRunId: null });
      store.addFindingEvent({
        findingId: existing.id,
        projectId: run.projectId,
        runId: run.id,
        observationId: observation.id,
        type: 'reopened',
        detail: `"${observation.title}" ${word} again on commit ${short}, so the finding is open again.`,
      });
    }
  }

  for (const finding of openFindingsOf(store, run.projectId, result.checkId)) {
    if (seenKeys.has(finding.key)) continue;
    const satisfied = result.observations.find((o) => o.key === finding.key && o.status === 'satisfied') ?? null;
    const rel = relationTo(run, finding.lastSeenCommitSha);
    const lastShort = shortSha(finding.lastSeenCommitSha);
    const base = { findingId: finding.id, projectId: run.projectId, runId: run.id, observationId: satisfied?.id ?? null };

    if (finding.kind === 'failed_assertion') {
      const passed = result.outcome === 'pass' || satisfied !== null;
      if (!passed) continue;
      if (rel === 'ahead') {
        store.updateFinding(finding.id, { status: 'verified_fixed', resolvedRunId: run.id });
        store.addFindingEvent({
          ...base,
          type: 'verified_fixed',
          detail: `The check "${title}" passed on commit ${short}, a descendant of commit ${lastShort} where it last failed, so this is verified fixed.`,
        });
      } else if (rel === 'identical') {
        store.addFindingEvent({
          ...base,
          type: 'passed_same_commit',
          detail: `The check "${title}" passed on commit ${short}, the same commit it failed on, so this does not count as a fix and the finding stays open.`,
        });
      } else {
        store.addFindingEvent({
          ...base,
          type: 'passed_unrelated_commit',
          detail: `The check "${title}" passed on commit ${short}, which is not a known descendant of commit ${lastShort} (${rel}), so this does not count as a fix and the finding stays open.`,
        });
      }
      continue;
    }

    if (result.outcome !== 'flagged' && result.outcome !== 'nothing_flagged') continue;
    if (rel === 'ahead') {
      store.updateFinding(finding.id, { status: 'no_longer_flagged', resolvedRunId: run.id });
      store.addFindingEvent({
        ...base,
        type: 'no_longer_flagged',
        detail: `The check "${title}" did not flag this on commit ${short}, a descendant of commit ${lastShort}; it is no longer flagged, which does not prove the problem is gone.`,
      });
    } else if (rel === 'identical') {
      store.addFindingEvent({
        ...base,
        type: 'passed_same_commit',
        detail: `The check "${title}" did not flag this on commit ${short}, the same commit where it was flagged, so the finding stays open.`,
      });
    } else {
      store.addFindingEvent({
        ...base,
        type: 'passed_unrelated_commit',
        detail: `The check "${title}" did not flag this on commit ${short}, which is not a known descendant of commit ${lastShort} (${rel}), so the finding stays open.`,
      });
    }
  }
}

/** A run that did not finish: every open finding of each requested check is marked not evaluated. */
export function reconcileFailedRun(store: Store, run: Run, failure: { code: string; message: string }): void {
  const requested = new Set(run.checksRequested.map((c) => c.id));
  const short = shortSha(run.commitSha);
  for (const checkId of requested) {
    for (const finding of openFindingsOf(store, run.projectId, checkId)) {
      store.addFindingEvent({
        findingId: finding.id,
        projectId: run.projectId,
        runId: run.id,
        observationId: null,
        type: 'not_evaluated',
        detail: `The run on commit ${short} did not finish (${failure.code}), so the check "${catalogTitle(checkId)}" was not evaluated and this finding stays open.`,
      });
    }
  }
}
