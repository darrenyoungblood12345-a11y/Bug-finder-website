import { NON_VERDICT_OUTCOMES, checkRefKey } from '../lab/contract.ts';
import { catalogTitle } from '../checks/catalog.ts';
import type { Store } from '../core/ports.ts';
import type { CheckResultWithObservations, CommitRelation, Finding, FindingEventType, FindingKind, FindingStatus, Run } from '../core/types.ts';
import { blockerFor, evidenceReader, isProblemObservation, problemCommits, project, relationLookup } from './ledger.ts';
import type { EvidenceReader } from './ledger.ts';
import { clause, outcomeWords, shortSha } from './text.ts';

const OBSERVED_EVENTS: ReadonlySet<FindingEventType> = new Set<FindingEventType>(['opened', 'observed_again', 'reopened']);
const RESOLVED_EVENTS: ReadonlySet<FindingEventType> = new Set<FindingEventType>(['verified_fixed', 'no_longer_flagged']);

/**
 * Every distinct commit on which the finding was observed since it was last resolved (or
 * ever, if it never was), oldest observation first, from its event history. `userId` is the
 * project owner. Status no longer comes from this (see ledger.ts); kept for callers that
 * want the commits a new run should be compared with.
 */
export function observedCommitsSinceResolved(store: Store, userId: string, finding: Finding): string[] {
  const events = store.getFinding(userId, finding.id)?.events ?? [];
  let start = 0;
  events.forEach((event, index) => {
    if (RESOLVED_EVENTS.has(event.type)) start = index + 1;
  });
  const shas: string[] = [];
  const runShas = new Map<string, string | null>();
  for (const event of events.slice(start)) {
    if (!OBSERVED_EVENTS.has(event.type)) continue;
    if (!runShas.has(event.runId)) runShas.set(event.runId, store.getRunUnscoped(event.runId)?.commitSha ?? null);
    const sha = runShas.get(event.runId);
    if (sha && !shas.includes(sha)) shas.push(sha);
  }
  // The most recent observation is always part of the set, even if its event were missing.
  if (!shas.includes(finding.lastSeenCommitSha)) shas.push(finding.lastSeenCommitSha);
  return shas;
}

function openFindingsOf(store: Store, projectId: string, checkId: string): Finding[] {
  return store.listFindingsForProject(projectId).filter((f) => f.checkId === checkId && f.status === 'open');
}

/**
 * Updates findings from the stored results of a finished run. Must run inside a store
 * transaction, once per run. Every finding of a requested check is projected again from all
 * stored evidence (see ledger.ts), so the outcome does not depend on the order results arrive
 * in, and a commit relation learned since an earlier run counts as soon as it is known.
 */
export function reconcileCompletedRun(store: Store, run: Run): void {
  const report = store.getRunReportUnscoped(run.id);
  if (!report) return;
  const short = shortSha(run.commitSha);
  const requested = new Set(run.checksRequested.map(checkRefKey));
  const reader = evidenceReader(store, { userId: run.userId, projectId: run.projectId }, run);
  const relation = relationLookup(store, run.projectId);
  const done = new Set<string>();

  for (const result of report.checks) {
    // A result for a check this run never asked for is never evidence of anything.
    if (!requested.has(checkRefKey({ id: result.checkId, version: result.checkVersion }))) continue;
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
    } else {
      reconcileVerdict(store, run, result, title, short, reader, relation);
    }
    if (!done.has(result.checkId)) {
      done.add(result.checkId);
      settleProjections(store, run.projectId, result.checkId, title, reader, relation);
    }
  }
}

type Relation = (baseSha: string, headSha: string) => CommitRelation;

const RESOLVED_STATUS: Record<FindingKind, Exclude<FindingStatus, 'open'>> = {
  failed_assertion: 'verified_fixed',
  source_suspicion: 'no_longer_flagged',
};

function resolvedWords(kind: FindingKind): string {
  return kind === 'failed_assertion' ? 'verified fixed' : 'no longer flagged';
}

function reconcileVerdict(
  store: Store,
  run: Run,
  result: CheckResultWithObservations,
  title: string,
  short: string,
  reader: EvidenceReader,
  relation: Relation,
): void {
  const kind: FindingKind = result.kind === 'assertion' ? 'failed_assertion' : 'source_suspicion';
  const samples = reader.samples(result.checkId);
  const head = samples.find((s) => s.run.id === run.id && s.result.id === result.id) ?? { run, result };
  const seenKeys = new Set<string>();

  for (const observation of result.observations) {
    if (!isProblemObservation(observation)) continue;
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
    const base = { findingId: existing.id, projectId: run.projectId, runId: run.id, observationId: observation.id };
    if (existing.status === 'open') {
      store.updateFinding(existing.id, seen);
      store.addFindingEvent({ ...base, type: 'observed_again', detail: `"${observation.title}" ${word} again on commit ${short}.` });
      continue;
    }
    const projection = project(samples, existing.key, relation, existing.resolvedRunId);
    if (projection.resolved && projection.resolver) {
      // An older commit the resolving run descends from: history, not a regression.
      const by = projection.resolver;
      store.updateFinding(existing.id, { ...seen, status: RESOLVED_STATUS[existing.kind], resolvedRunId: by.run.id });
      store.addFindingEvent({
        ...base,
        type: 'observed_again',
        detail: `"${observation.title}" ${word} on commit ${short}, but commit ${shortSha(by.run.commitSha)}, where the check "${title}" ${existing.kind === 'failed_assertion' ? 'passed' : 'did not flag it'}, descends from it, so the finding stays ${resolvedWords(existing.kind)}.`,
      });
    } else {
      store.updateFinding(existing.id, { ...seen, status: 'open', resolvedRunId: null });
      store.addFindingEvent({ ...base, type: 'reopened', detail: `"${observation.title}" ${word} again on commit ${short}, so the finding is open again.` });
    }
  }

  for (const finding of openFindingsOf(store, run.projectId, result.checkId)) {
    if (seenKeys.has(finding.key)) continue;
    const own = result.observations.find((o) => o.key === finding.key) ?? null;
    const satisfied = own?.status === 'satisfied' ? own : null;
    if (finding.kind === 'failed_assertion' && !(result.outcome === 'pass' || satisfied)) continue;
    if (finding.kind === 'source_suspicion' && result.outcome !== 'flagged' && result.outcome !== 'nothing_flagged') continue;

    const projection = project(samples, finding.key, relation, null);
    if (projection.problems.length === 0) continue;
    const base = { findingId: finding.id, projectId: run.projectId, runId: run.id, observationId: satisfied?.id ?? null };
    if (projection.resolved && projection.resolver?.run.id === run.id) {
      const seenOn = problemCommits(projection).map(shortSha).join(', ');
      store.updateFinding(finding.id, { status: RESOLVED_STATUS[finding.kind], resolvedRunId: run.id });
      store.addFindingEvent({
        ...base,
        type: RESOLVED_STATUS[finding.kind],
        detail:
          finding.kind === 'failed_assertion'
            ? `The check "${title}" passed on commit ${short}, a descendant of every commit where it failed (${seenOn}), so this is verified fixed.`
            : `The check "${title}" did not flag this on commit ${short}, a descendant of every commit where it was flagged (${seenOn}); it is no longer flagged, which does not prove the problem is gone.`,
      });
      continue;
    }
    if (projection.resolved) continue; // settled by another run; recorded by settleProjections
    const blocker = blockerFor(projection, head, finding.key, relation);
    if (!blocker) continue;
    const verb = finding.kind === 'failed_assertion' ? 'passed' : 'did not flag this';
    const where = finding.kind === 'failed_assertion' ? 'failed' : 'was flagged';
    if (blocker.uncoveredPath !== null) {
      store.addFindingEvent({
        ...base,
        type: 'not_evaluated',
        detail: `The check "${title}" did not flag this on commit ${short}, but its result does not show that ${blocker.uncoveredPath} was reviewed in full, so this finding was not evaluated and stays open.`,
      });
    } else if (blocker.relation === 'identical') {
      store.addFindingEvent({
        ...base,
        type: 'passed_same_commit',
        detail:
          finding.kind === 'failed_assertion'
            ? `The check "${title}" passed on commit ${short}, the same commit it failed on, so this does not count as a fix and the finding stays open.`
            : `The check "${title}" did not flag this on commit ${short}, the same commit where it was flagged, so the finding stays open.`,
      });
    } else {
      store.addFindingEvent({
        ...base,
        type: 'passed_unrelated_commit',
        detail: `The check "${title}" ${verb} on commit ${short}, but it ${where === 'failed' ? 'also failed' : 'was also flagged'} on commit ${shortSha(blocker.sha)} and commit ${short} is not a known descendant of it (${blocker.relation}), so ${finding.kind === 'failed_assertion' ? 'this does not count as a fix and ' : ''}the finding stays open.`,
      });
    }
  }
}

/**
 * Brings each finding of the check in line with its projection, for changes this run did
 * not record itself: a pass imported before the failure it settles, or a relation that was
 * unknown when the resolving run was reconciled. The event names the run that settles it.
 */
function settleProjections(store: Store, projectId: string, checkId: string, title: string, reader: EvidenceReader, relation: Relation): void {
  const samples = reader.samples(checkId);
  for (const finding of store.listFindingsForProject(projectId)) {
    if (finding.checkId !== checkId || finding.status !== 'open') continue;
    const projection = project(samples, finding.key, relation, null);
    if (!projection.resolved || !projection.resolver) continue;
    const by = projection.resolver;
    const satisfied = by.result.observations.find((o) => o.key === finding.key && o.status === 'satisfied') ?? null;
    const seenOn = problemCommits(projection).map(shortSha).join(', ');
    const short = shortSha(by.run.commitSha);
    store.updateFinding(finding.id, { status: RESOLVED_STATUS[finding.kind], resolvedRunId: by.run.id });
    store.addFindingEvent({
      findingId: finding.id,
      projectId,
      runId: by.run.id,
      observationId: satisfied?.id ?? null,
      type: RESOLVED_STATUS[finding.kind],
      detail:
        finding.kind === 'failed_assertion'
          ? `The check "${title}" passed on commit ${short}, a descendant of every commit where it failed (${seenOn}), so this is verified fixed.`
          : `The check "${title}" did not flag this on commit ${short}, a descendant of every commit where it was flagged (${seenOn}); it is no longer flagged, which does not prove the problem is gone.`,
    });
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
