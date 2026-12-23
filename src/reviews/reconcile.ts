import { NON_VERDICT_OUTCOMES, checkRefKey } from '../lab/contract.ts';
import { catalogTitle, CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../checks/catalog.ts';
import type { Store } from '../core/ports.ts';
import type { CheckResultWithObservations, CommitRelation, EvidenceRecord, Finding, FindingEvent, FindingEventType, FindingKind, Run } from '../core/types.ts';
import { blockerFor, evidenceReader, isProblemObservation, isUnconfirmedSession, observationPath, problemCommits, project, projectFinding, relationLookup, sessionConfirmed, speaksForItem } from './ledger.ts';
import type { EvidenceReader, Projection, Sample } from './ledger.ts';
import { clause, outcomeWords, shortSha } from './text.ts';

const OBSERVED_EVENTS: ReadonlySet<FindingEventType> = new Set<FindingEventType>(['opened', 'observed_again', 'reopened']);
/** The events that say a run resolved the finding. */
export const RESOLVED_EVENTS: ReadonlySet<FindingEventType> = new Set<FindingEventType>(['verified_fixed', 'no_longer_flagged']);

/** Audit corrections refer to an event, not a run: one run can contain multiple results. */
function withdrawalTarget(detail: string): string | null {
  return /^Audit withdrawal of verification event ([^:]+):/.exec(detail)?.[1] ?? null;
}

function withdrawnEvents(events: ReadonlyArray<{ type: FindingEventType; detail: string }>): Set<string> {
  return new Set(events.flatMap((event) => {
    const target = event.type === 'verification_withdrawn' ? withdrawalTarget(event.detail) : null;
    return target ? [target] : [];
  }));
}

/**
 * Every distinct commit on which the finding was observed since it was last resolved (or
 * ever, if it never was), oldest observation first, from its event history. `userId` is the
 * project owner. Status no longer comes from this (see ledger.ts); kept for callers that
 * want the commits a new run should be compared with.
 */
export function observedCommitsSinceResolved(store: Store, userId: string, finding: Finding): string[] {
  const events = store.getFinding(userId, finding.id)?.events ?? [];
  const withdrawn = withdrawnEvents(events);
  let start = 0;
  events.forEach((event, index) => {
    if (RESOLVED_EVENTS.has(event.type) && !withdrawn.has(event.id)) start = index + 1;
    else if (event.type === 'verification_withdrawn' && !withdrawalTarget(event.detail)) start = 0;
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
  return store.listFindingsForProject(projectId).filter((f) => f.checkId === checkId && (f.status === 'open' || f.status === 'verification_required'));
}

function unresolvedWords(finding: Finding): string {
  return finding.status === 'verification_required' ? 'still requires verification' : 'stays open';
}

type Relation = (baseSha: string, headSha: string) => CommitRelation;

/** Projections of one reconciliation, computed once per item: the evidence does not change inside it. */
function projector(store: Store, projectId: string, reader: EvidenceReader, relation: Relation) {
  const cache = new Map<string, Projection>();
  return (checkId: string, key: string): { samples: Sample[]; projection: Projection } => {
    const samples = reader.samples(checkId, key);
    const id = `${checkId}\u0000${key}`;
    let projection = cache.get(id);
    if (!projection) {
      const finding = store.findFinding(projectId, checkId, key);
      projection = finding ? projectFinding(store, reader, finding, relation) : project(samples, relation);
      cache.set(id, projection);
    }
    return { samples, projection };
  };
}

type Projector = ReturnType<typeof projector>;

/**
 * Updates findings from the stored results of a finished run. Must run inside a store
 * transaction, once per run. Every finding of a requested check is projected again from all
 * of its stored evidence (see ledger.ts), so the outcome does not depend on the order results
 * arrive in, and a commit relation learned since an earlier run counts as soon as it is known.
 */
export function reconcileCompletedRun(store: Store, run: Run): void {
  const report = store.getRunReportUnscoped(run.id);
  if (!report) return;
  const short = shortSha(run.commitSha);
  const requested = new Set(run.checksRequested.map(checkRefKey));
  const reader = evidenceReader(store, run.projectId, run);
  const relation = relationLookup(store, run.projectId);
  const projectionOf = projector(store, run.projectId, reader, relation);
  const settled = new Map<string, string>();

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
          detail: `The check "${title}" ${outcomeWords(result.outcome)} on commit ${short} (${clause(result.reason) || 'no reason given'}), so this finding was not evaluated and ${unresolvedWords(finding)}.`,
        });
      }
    } else {
      reconcileVerdict(store, run, result, title, short, projectionOf, relation);
    }
    settled.set(result.checkId, title);
  }
  // Only once every result has opened its findings: one of them may already have its fix stored.
  for (const [checkId, title] of settled) settleProjections(store, run, checkId, title, projectionOf);
}

const RESOLVED_STATUS: Record<FindingKind, 'verified_fixed' | 'no_longer_flagged'> = {
  failed_assertion: 'verified_fixed',
  source_suspicion: 'no_longer_flagged',
};

function resolvedWords(kind: FindingKind): string {
  return kind === 'failed_assertion' ? 'verified fixed' : 'no longer flagged';
}

function mixedInput(result: Pick<CheckResultWithObservations, 'checkId' | 'outcome'>): boolean {
  return result.checkId === CHECK_INPUT_NOT_LOGGED.id && result.outcome === 'fail';
}

/**
 * What a satisfied item of the input-logging check rests on, for every sentence that calls it a
 * fix: the check looks for what the lab itself submitted, so it never speaks for all user input.
 * `evidence` is what is stored with the item's satisfied observation: one note per test entry,
 * whose `text_searched` says whether its text was looked for besides its markers. Notes from a
 * worker older than that field do not have it, and such a worker did not look for short texts.
 */
export function inputEvidence(key: string, checkVersion: string, commit: string, evidence: ReadonlyArray<Pick<EvidenceRecord, 'type' | 'data'>>): string {
  const password = key === 'sign-in-password';
  const what = password ? 'the synthetic sign-in password' : 'the test entry for this field';
  const limit = `This is evidence about ${password ? 'the test sign-in' : 'the test entries'}, not proof about all user input.`;
  // Version 1 did not make sure that it had read all of the output.
  if (checkVersion === '1') return `version 1 of this check did not find ${what} in the output it read on commit ${commit}, and it could miss output that was cut off. ${limit}`;
  const output = `in the complete captured output on commit ${commit}`;
  const caveat = `${limit} Content that the app logs shortened or changed is not detected by this check.`;
  const entries = evidence.filter((e) => e.type === 'note');
  const searched = entries.filter((e) => e.data.text_searched === true).length;
  if (password || (entries.length > 0 && searched === entries.length)) return `${what} was not found ${output}. ${caveat}`;
  const markers = `the markers of the test entries for this field were not found ${output}`;
  if (entries.length === 0 || entries.some((e) => typeof e.data.text_searched !== 'boolean')) {
    return `${markers}; this result comes from a lab version that did not look for short texts and did not record which texts it looked for, so a text printed without its marker may have been missed. ${caveat}`;
  }
  return `${markers}, and neither was the text of ${searched} of the ${entries.length} entries; the text of the other ${entries.length - searched} was not looked for (too short, or mostly symbols). ${caveat}`;
}

/** What an assertion must have done to count for an item. A pass that proves less can be on record, so "passed" alone would say too much. */
function provenWords(checkId: string): string {
  if (checkId === CHECK_INPUT_NOT_LOGGED.id) return 'reported this item satisfied';
  return checkId === CHECK_SESSION_COOKIE_HTTPONLY.id ? 'passed with a confirmed sign-in' : 'passed';
}

/** The evidence stored with the observation a sample rests on; the ledger's samples do not carry it. */
function storedEvidence(store: Store, by: Sample): EvidenceRecord[] {
  const result = store.getRunReportUnscoped(by.run.id)?.checks.find((c) => c.id === by.result.id);
  return result?.observations.find((o) => o.id === by.observation?.id)?.evidence ?? [];
}

/** The event text for a finding resolved by `by`; true because `by` descends from every problem commit. */
function resolvedDetail(store: Store, kind: FindingKind, title: string, by: Sample, projection: Projection): string {
  const short = shortSha(by.run.commitSha);
  const seenOn = problemCommits(projection).map(shortSha).join(', ');
  return kind === 'failed_assertion'
    ? by.result.checkId === CHECK_INPUT_NOT_LOGGED.id
      ? `The check "${title}" reported this item satisfied on commit ${short}, a descendant of every commit where this item failed (${seenOn}), so this is verified fixed. The evidence: ${inputEvidence(by.observation?.key ?? '', by.result.checkVersion, short, storedEvidence(store, by))}`
      : `The check "${title}" passed on commit ${short}, a descendant of every commit where it failed (${seenOn}), so this is verified fixed.`
    : `The check "${title}" did not flag this on commit ${short}, a descendant of every commit where it was flagged (${seenOn}), and ${by.observation?.status === 'satisfied' ? 'reported it satisfied' : 'its result shows the file was reviewed'}; it is no longer flagged, which does not prove the problem is gone.`;
}

function reconcileVerdict(store: Store, run: Run, result: CheckResultWithObservations, title: string, short: string, projectionOf: Projector, relation: Relation): void {
  const kind: FindingKind = result.kind === 'assertion' ? 'failed_assertion' : 'source_suspicion';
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
    const { projection } = projectionOf(result.checkId, existing.key);
    // The latest created run that observed the problem is the last one that saw it: a run
    // imported late never moves "last seen" (or the title and severity) back to older evidence.
    const isLatest = projection.problems.at(-1)?.run.id === run.id;
    const seen = isLatest ? { lastSeenRunId: run.id, lastSeenCommitSha: run.commitSha, title: observation.title, severity: observation.severity } : {};
    const base = { findingId: existing.id, projectId: run.projectId, runId: run.id, observationId: observation.id };
    if (existing.status === 'open' || existing.status === 'verification_required') {
      const previous = store.getRunUnscoped(existing.lastSeenRunId);
      const newer = previous && (run.createdAt.localeCompare(previous.createdAt) || run.id.localeCompare(previous.id)) > 0;
      store.updateFinding(existing.id, existing.status === 'verification_required' && newer ? { ...seen, status: 'open', resolvedRunId: null } : seen);
      store.addFindingEvent({ ...base, type: 'observed_again', detail: existing.status === 'verification_required' && previous && !newer
        ? `"${observation.title}" ${word} on commit ${short}; this earlier observation does not change the finding's verification-required status.`
        : `"${observation.title}" ${word} again on commit ${short}.` });
      continue;
    }
    if (projection.resolver) {
      // An older commit the resolving run descends from: history, not a regression.
      const by = projection.resolver;
      store.updateFinding(existing.id, seen);
      store.addFindingEvent({
        ...base,
        type: 'observed_again',
        detail: `"${observation.title}" ${word} on commit ${short}, but commit ${shortSha(by.run.commitSha)}, where the check "${title}" ${existing.kind === 'failed_assertion' ? (mixedInput(by.result) ? 'reported this item satisfied' : 'passed') : 'did not flag it'}, descends from it and from every other commit where it ${word}, so the finding stays ${resolvedWords(existing.kind)}.`,
      });
      recordResolver(store, run.userId, existing, title, by, projection);
    } else {
      store.updateFinding(existing.id, { ...seen, status: 'open', resolvedRunId: null });
      store.addFindingEvent({
        ...base,
        type: 'reopened',
        detail: `"${observation.title}" ${word} again on commit ${short}, and no run where the check "${title}" ${existing.kind === 'failed_assertion' ? provenWords(result.checkId) : 'did not flag it'} is known to descend from every commit where it ${word}, so the finding is open again.`,
      });
    }
  }

  for (const finding of openFindingsOf(store, run.projectId, result.checkId)) {
    if (seenKeys.has(finding.key)) continue;
    const own = result.observations.find((o) => o.key === finding.key) ?? null;
    const satisfied = own?.status === 'satisfied' ? own : null;
    if (finding.kind === 'failed_assertion' && !speaksForItem(result, own, null)) {
      // A pass can be read as a fix, so the history says why it is not one for this item.
      if (result.checkId === CHECK_INPUT_NOT_LOGGED.id || result.outcome === 'pass') {
        store.addFindingEvent({
          findingId: finding.id, projectId: run.projectId, runId: run.id, observationId: null,
          type: 'not_evaluated',
          detail: isUnconfirmedSession(result, own)
            ? `The check "${title}" passed on commit ${short}, but its result does not show that the sign-in was confirmed (an older lab worker did not check that), so this finding was not evaluated and ${unresolvedWords(finding)}.`
            : `The check "${title}" did not provide reliable satisfied evidence for this item on commit ${short}, so this finding was not evaluated and ${unresolvedWords(finding)}.`,
        });
      }
      continue;
    }
    if (finding.kind === 'source_suspicion' && result.outcome !== 'flagged' && result.outcome !== 'nothing_flagged') continue;

    const { samples, projection } = projectionOf(result.checkId, finding.key);
    if (projection.problems.length === 0) continue;
    const head = samples.find((s) => s.result.id === result.id) ?? { run, result, observation: own ? { ...own, path: observationPath(own), sessionConfirmed: sessionConfirmed(own) } : null };
    const base = { findingId: finding.id, projectId: run.projectId, runId: run.id, observationId: satisfied?.id ?? null };
    if (projection.resolver?.run.id === run.id) {
      recordResolver(store, run.userId, finding, title, projection.resolver, projection);
      continue;
    }
    if (projection.resolved) continue; // resolved by an earlier run; recorded by settleProjections
    const blocker = blockerFor(projection, head, relation);
    if (!blocker) continue;
    const verb = finding.kind === 'failed_assertion' ? (mixedInput(result) ? 'reported this item satisfied' : 'passed') : 'did not flag this';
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
            ? mixedInput(result)
              ? `The check "${title}" reported this item satisfied on commit ${short}, the same commit where this item failed, so this does not count as a fix and the finding ${unresolvedWords(finding)}.`
              : `The check "${title}" passed on commit ${short}, the same commit it failed on, so this does not count as a fix and the finding ${unresolvedWords(finding)}.`
            : `The check "${title}" did not flag this on commit ${short}, the same commit where it was flagged, so the finding ${unresolvedWords(finding)}.`,
      });
    } else {
      store.addFindingEvent({
        ...base,
        type: 'passed_unrelated_commit',
        detail: `The check "${title}" ${verb} on commit ${short}, but ${mixedInput(result) && finding.kind === 'failed_assertion' ? 'this item also failed' : `it ${finding.kind === 'failed_assertion' ? 'also failed' : 'was also flagged'}`} on commit ${shortSha(blocker.sha)} and commit ${short} is not a known descendant of it (${blocker.relation}), so ${finding.kind === 'failed_assertion' ? 'this does not count as a fix and ' : ''}the finding ${unresolvedWords(finding)}.`,
      });
    }
  }
}

/** The run the finding's history says resolves it now; null when it was never resolved, or reopened since. */
export function resolverInHistory(events: FindingEvent[]): string | null {
  const withdrawn = withdrawnEvents(events);
  const last = events.findLast((e) => (RESOLVED_EVENTS.has(e.type) && !withdrawn.has(e.id)) || e.type === 'reopened' || (e.type === 'verification_withdrawn' && !withdrawalTarget(e.detail)));
  return last && RESOLVED_EVENTS.has(last.type) ? last.runId : null;
}

/**
 * The only place that sets a finding's resolving run. The status, the run and the event that
 * names it are written together (inside the caller's transaction), so the latest resolving
 * event always names the run the finding points at. Does nothing when both already say so;
 * a finding whose run was once moved without an event gets the missing event.
 */
function recordResolver(store: Store, userId: string, finding: Finding, title: string, by: Sample, projection: Projection): void {
  const recorded = finding.status === 'open' ? null : resolverInHistory(store.getFinding(userId, finding.id)?.events ?? []);
  if (finding.status !== 'open' && finding.resolvedRunId === by.run.id && recorded === by.run.id) return;
  const replaced = recorded !== by.run.id ? recorded : null;
  store.updateFinding(finding.id, { status: RESOLVED_STATUS[finding.kind], resolvedRunId: by.run.id });
  store.addFindingEvent({
    findingId: finding.id,
    projectId: finding.projectId,
    runId: by.run.id,
    observationId: by.observation?.status === 'satisfied' ? by.observation.id : null,
    type: RESOLVED_STATUS[finding.kind],
    detail:
      resolvedDetail(store, finding.kind, title, by, projection) +
      (replaced ? ` This is the earliest created run that qualifies, so it replaces run ${replaced} as the run that resolves this finding.` : ''),
  });
}

/**
 * Brings each finding of the check in line with its projection, for changes this run did
 * not record itself: a pass imported before the failure it settles, or a relation that was
 * unknown when the resolving run was reconciled. The event names the run that resolves it.
 * A resolved finding whose earliest qualifying run changed (an earlier-created run arrived
 * later) gets that run as its resolving run; its status is unchanged.
 * A resolved finding the rule does not resolve (resolved under an older rule) is left alone;
 * only a new observation of the problem reopens a finding.
 */
function settleProjections(store: Store, run: Run, checkId: string, title: string, projectionOf: Projector): void {
  for (const finding of store.listFindingsForProject(run.projectId)) {
    if (finding.checkId !== checkId) continue;
    const { projection } = projectionOf(checkId, finding.key);
    if (projection.resolver) recordResolver(store, run.userId, finding, title, projection.resolver, projection);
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
        detail: `The run on commit ${short} did not finish (${failure.code}), so the check "${catalogTitle(checkId)}" was not evaluated and this finding ${unresolvedWords(finding)}.`,
      });
    }
  }
}
