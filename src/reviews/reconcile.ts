import { NON_VERDICT_OUTCOMES, checkRefKey } from '../lab/contract.ts';
import { catalogTitle, CHECK_INPUT_NOT_LOGGED, CHECK_SESSION_COOKIE_HTTPONLY } from '../checks/catalog.ts';
import { entriesOf, inputEvidence } from '../checks/input-evidence.ts';
import type { Store } from '../core/ports.ts';
import type { CheckResultWithObservations, Finding, FindingEvent, FindingEventType, FindingKind, Project, Run, RunReport } from '../core/types.ts';
import { FINDING_RULE, blockerFor, earlierAnswer, evidenceReader, hasVerdict, isProblemObservation, isUnconfirmedSession, observationPath, projectSamples, relationLookup, sessionCheckOf, speaksForItem, unmentionedFiles, whyUnproven, whyUnsettled } from './ledger.ts';
import type { EvidenceReader, Projection, Relation, Sample } from './ledger.ts';
import { RESOLVED_EVENTS, SEEN_EVENTS, WITHDRAWS_RESOLUTION, endsResolutions, eventInvalidated, resolutionInHistory } from './history.ts';
import { clause, outcomeWords, shortSha } from './text.ts';

export { RESOLVED_EVENTS, resolverInHistory } from './history.ts';

/**
 * Every distinct commit on which the finding was observed since it was last resolved (or
 * ever, if it never was), oldest observation first, from its event history. `userId` is the
 * project owner. Status no longer comes from this (see ledger.ts); kept for callers that
 * want the commits a new run should be compared with.
 */
export function observedCommitsSinceResolved(store: Store, userId: string, finding: Finding): string[] {
  const events = store.getFinding(userId, finding.id)?.events ?? [];
  // A resolution that was withdrawn ended nothing.
  let start = 0;
  events.forEach((event, index) => {
    if (RESOLVED_EVENTS.has(event.type) && !eventInvalidated(event, events)) start = index + 1;
    else if (event.type === 'verification_withdrawn' && endsResolutions(event) && !event.detail.startsWith(WITHDRAWS_RESOLUTION)) start = 0;
  });
  const shas: string[] = [];
  const runShas = new Map<string, string | null>();
  for (const event of events.slice(start)) {
    if (!SEEN_EVENTS.has(event.type)) continue;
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

/** What the findings of one project are worked out from. Everything is read once: the evidence does not change meanwhile. */
interface Records {
  store: Store;
  project: Pick<Project, 'id' | 'userId'>;
  reader: EvidenceReader;
  relation: Relation;
  report(runId: string): RunReport | null;
  projectionOf(finding: Finding): { samples: Sample[]; projection: Projection };
}

function recordsOf(store: Store, project: Pick<Project, 'id' | 'userId'>, current: Run | null = null): Records {
  const reader = evidenceReader(store, project.id, current);
  const relation = relationLookup(store, project.id);
  // One report at a time is kept: the findings of a project tend to rest on the same run.
  let latest: { runId: string; report: RunReport | null } | null = null;
  return {
    store,
    project,
    reader,
    relation,
    report(runId) {
      if (latest?.runId !== runId) latest = { runId, report: store.getRunReportUnscoped(runId) };
      return latest.report;
    },
    projectionOf(finding) {
      const samples = reader.samples(finding.checkId, finding.key);
      return { samples, projection: projectSamples(store, samples, finding, relation) };
    },
  };
}

/**
 * Updates findings from the stored results of a finished run. Must run inside a store
 * transaction, once per run. Every finding of a requested check is projected again from all
 * of its stored evidence (see ledger.ts), so the outcome does not depend on the order results
 * arrive in, and a commit relation learned since an earlier run counts as soon as it is known.
 */
export function reconcileCompletedRun(store: Store, run: Run, warn: Warn = () => undefined): void {
  const report = store.getRunReportUnscoped(run.id);
  if (!report) return;
  const short = shortSha(run.commitSha);
  const requested = new Set(run.checksRequested.map(checkRefKey));
  const records = recordsOf(store, { id: run.projectId, userId: run.userId }, run);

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
      reconcileVerdict(records, run, result, title, short);
    }
  }
  // Only once every result has opened its findings: one of them may already have its fix stored.
  settleRecords(records, warn);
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

/** What an assertion must have done to count for an item. A pass that proves less can be on record, so "passed" alone would say too much. */
function provenWords(checkId: string): string {
  if (checkId === CHECK_INPUT_NOT_LOGGED.id) return 'reported this item satisfied';
  return checkId === CHECK_SESSION_COOKIE_HTTPONLY.id ? 'passed with a confirmed sign-in' : 'passed';
}

/** The stored observation a sample rests on, with its evidence; the ledger's samples do not carry that. */
function storedObservation(records: Records, by: Sample) {
  const result = records.report(by.run.id)?.checks.find((c) => c.id === by.result.id);
  return result?.observations.find((o) => o.id === by.observation?.id) ?? null;
}

/** What a satisfied item of the input-logging check rests on, by the evidence stored with it. */
function inputEvidenceOf(records: Records, by: Sample): string {
  return inputEvidence(by.observation?.key ?? '', by.result.checkVersion, shortSha(by.run.commitSha), storedObservation(records, by)?.evidence ?? []);
}

/** The event text for a finding resolved by `by`; true because `by` descends from every problem commit. */
function resolvedDetail(records: Records, kind: FindingKind, title: string, by: Sample, projection: Projection): string {
  const short = shortSha(by.run.commitSha);
  const seenOn = projection.commits.map(shortSha).join(', ');
  return kind === 'failed_assertion'
    ? by.result.checkId === CHECK_INPUT_NOT_LOGGED.id
      ? `The check "${title}" reported this item satisfied on commit ${short}, a descendant of every commit where this item failed (${seenOn}), so this is verified fixed. The evidence: ${inputEvidenceOf(records, by)}`
      : `The check "${title}" passed on commit ${short}, a descendant of every commit where it failed (${seenOn}), so this is verified fixed.`
    : `The check "${title}" did not flag this on commit ${short}, a descendant of every commit where it was flagged (${seenOn}), and ${notFlaggedWords(by)}; it is no longer flagged, which does not prove the problem is gone.`;
}

/** What a source review that settles an item says of it. */
function notFlaggedWords(by: Sample): string {
  if (by.observation?.status === 'satisfied') return 'reported it satisfied';
  const answer = earlierAnswer(by.result, by.key);
  if (answer?.state === 'line_gone') return 'the flagged line is not in the source that was read any more';
  if (answer?.state === 'resolved') return `though the flagged line is still in the source, the model was asked about it and answered that it is resolved ("${clause(answer.reason)}")`;
  return 'its result shows the file was reviewed';
}

function reconcileVerdict(records: Records, run: Run, result: CheckResultWithObservations, title: string, short: string): void {
  const { store, relation } = records;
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
    const { projection } = records.projectionOf(existing);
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
      recordResolver(records, existing, by, projection);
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
      const unproven = whyUnproven(result, own);
      if (result.checkId === CHECK_INPUT_NOT_LOGGED.id || result.outcome === 'pass') {
        store.addFindingEvent({
          findingId: finding.id, projectId: run.projectId, runId: run.id, observationId: null,
          type: 'not_evaluated',
          detail: isUnconfirmedSession(result, own)
            ? `The check "${title}" passed on commit ${short}, but its result does not show that the sign-in was confirmed (an older lab worker did not check that), so this finding was not evaluated and ${unresolvedWords(finding)}.`
            : unproven !== null
              ? `The check "${title}" reported this item satisfied on commit ${short}, but ${unproven}, so this finding was not evaluated and ${unresolvedWords(finding)}.`
              : `The check "${title}" did not report a satisfied observation for this item on commit ${short}, so this finding was not evaluated and ${unresolvedWords(finding)}.`,
        });
      }
      continue;
    }
    if (finding.kind === 'source_suspicion' && result.outcome !== 'flagged' && result.outcome !== 'nothing_flagged') continue;

    const { samples, projection } = records.projectionOf(finding);
    const head = samples.find((s) => s.result.id === result.id) ?? { key: finding.key, run, result, observation: own ? { ...own, path: observationPath(own), sessionCheck: sessionCheckOf(own.evidence), testEntries: entriesOf(own.evidence), flagged: null, secret: null } : null };
    const base = { findingId: finding.id, projectId: run.projectId, runId: run.id, observationId: satisfied?.id ?? null };
    if (projection.resolver?.run.id === run.id) {
      recordResolver(records, finding, projection.resolver, projection);
      continue;
    }
    if (projection.resolved) continue; // resolved by an earlier run; recorded by settleRecords
    const blocker = blockerFor(projection, head, relation);
    if (!blocker) continue;
    const verb = finding.kind === 'failed_assertion' ? (mixedInput(result) ? 'reported this item satisfied' : 'passed') : 'did not flag this';
    if (blocker.uncoveredPath !== null) {
      store.addFindingEvent({
        ...base,
        type: 'not_evaluated',
        detail: `The check "${title}" did not flag this on commit ${short}, but ${blocker.doubt?.why ?? unreadWords(store, head, blocker.uncoveredPath)}, so this finding was not evaluated and ${unresolvedWords(finding)}.`,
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

/** Why a source review that did not flag an item in a file is no answer about it. */
function unreadWords(store: Store, by: Sample, path: string): string {
  const unsettled = whyUnsettled(by.result, by.key, path);
  if (unsettled !== null) return unsettled;
  const known = store.listArchiveFiles(by.result.projectId).find((f) => f.commitSha === by.run.commitSha && f.path === path)?.state;
  if (known === 'left_out') return `the archive it read may have been made without ${path} (export-ignore in .gitattributes, or a submodule)`;
  if (known === 'unknown') return `GitHub could not say yet whether the archive it read had ${path}`;
  return `its result does not show that ${path} was reviewed in full`;
}

/**
 * The only place that sets a finding's resolving run. The status, the run and the event that
 * names it are written together (inside the caller's transaction), so the latest resolving
 * event always names the run the finding points at. Does nothing when both already say so; when
 * only one of them does (an earlier version could move the run without an event), the other is
 * brought in line. An event about the input-logging check that says something else than the
 * evidence now reads as is followed by one that says what it shows.
 */
function recordResolver(records: Records, finding: Finding, by: Sample, projection: Projection): void {
  const { store, project } = records;
  const type = RESOLVED_STATUS[finding.kind];
  const last = resolutionInHistory(store.getFinding(project.userId, finding.id)?.events ?? []);
  const named = last !== null && last.runId === by.run.id && last.type === type;
  if (finding.status !== type || finding.resolvedRunId !== by.run.id) store.updateFinding(finding.id, { status: type, resolvedRunId: by.run.id });
  const misworded = named && by.result.checkId === CHECK_INPUT_NOT_LOGGED.id && !last.detail.includes(inputEvidenceOf(records, by));
  if (named && !misworded) return;
  store.addFindingEvent({
    findingId: finding.id,
    projectId: finding.projectId,
    runId: by.run.id,
    observationId: by.observation?.status === 'satisfied' ? by.observation.id : null,
    type,
    detail:
      resolvedDetail(records, finding.kind, catalogTitle(finding.checkId), by, projection) +
      (misworded ? ' This says what the evidence shows, in place of what was recorded about the same run before.' : '') +
      (last && last.runId !== by.run.id ? ` This is the earliest created run that qualifies, so it replaces run ${last.runId} as the run that resolves this finding.` : ''),
  });
}

/**
 * Takes back what resolved a finding that no result on record resolves: an earlier version closed
 * it on less than the rule asks for, or what it was closed on is gone. The finding requires
 * verification then. This is not a new observation of the problem, and the event says so and why
 * the run that was named for the fix does not show it.
 */
function withdrawResolution(records: Records, finding: Finding, samples: Sample[], projection: Projection): void {
  const { store, project } = records;
  const last = resolutionInHistory(store.getFinding(project.userId, finding.id)?.events ?? []);
  const unresolved = finding.status === 'open' || finding.status === 'verification_required';
  if (unresolved && last === null) {
    if (finding.resolvedRunId !== null) store.updateFinding(finding.id, { resolvedRunId: null });
    return;
  }
  const named = finding.resolvedRunId ?? last?.runId ?? null;
  const closedBy = named === null ? null : store.getRunUnscoped(named);
  // One that is open was seen again since, whatever its history leaves out.
  store.updateFinding(finding.id, { status: finding.status === 'open' ? 'open' : 'verification_required', resolvedRunId: null });
  // An event belongs to a run. The one that was named for the fix has it in its own report then.
  const run = closedBy ?? store.getRunUnscoped(finding.lastSeenRunId) ?? store.getRunUnscoped(finding.firstRunId);
  if (!run) return;
  const title = catalogTitle(finding.checkId);
  // A review requested after the one that was named for the fix can have reported it on an older commit.
  const latest = projection.problems.at(-1)?.run ?? store.getRunUnscoped(finding.lastSeenRunId);
  const seenSince = finding.status === 'open' || (closedBy !== null && latest !== null && latest.createdAt > closedBy.createdAt);
  const why = closedBy ? whyNoFix(records, finding, title, closedBy, samples, projection) : named === null ? 'no run is named for it' : `run ${named}, which was named for it, is not on record any more`;
  store.addFindingEvent({
    findingId: finding.id,
    projectId: finding.projectId,
    runId: run.id,
    observationId: null,
    type: 'verification_withdrawn',
    detail: `${WITHDRAWS_RESOLUTION}this was recorded as ${resolvedWords(finding.kind)}${closedBy ? ` by the run on commit ${shortSha(closedBy.commitSha)}` : ''}, but the evidence on record does not show it is: ${why}. So the finding is not settled any more. ${seenSince ? 'This is not a new observation of the problem' : 'The problem was not seen again'}; run the check "${title}" again on the newest commit to find out.`,
  });
}

/** Why the results of `run`, which was named for a fix, are none. */
function whyNoFix({ store, relation }: Records, finding: Finding, title: string, run: Run, samples: Sample[], projection: Projection): string {
  const own = samples.filter((s) => s.run.id === run.id);
  const by = own.find((s) => hasVerdict(s.result)) ?? own[0];
  if (!by) return `no finished result of the check "${title}" is on record for that run`;
  const reported = by.observation?.status;
  if (!hasVerdict(by.result)) return `the check "${title}" ${outcomeWords(by.result.outcome)} in that run`;
  if (isProblemObservation(by.observation)) return 'that run reported the problem itself';
  if (isUnconfirmedSession(by.result, by.observation)) return 'its result does not show that the sign-in was confirmed, so the cookie it looked at may not have belonged to a session';
  const unproven = whyUnproven(by.result, by.observation);
  if (unproven !== null) return `that run reported the item satisfied, but ${unproven}`;
  if (finding.kind === 'failed_assertion' && reported !== 'satisfied') return 'its result says nothing about this item';
  const blocker = blockerFor(projection, by, relation);
  if (blocker === null) return 'its result does not count for this item';
  if (blocker.uncoveredPath !== null) return `the review did not flag it, but ${blocker.doubt?.why ?? unreadWords(store, by, blocker.uncoveredPath)}`;
  return blocker.relation === 'identical'
    ? 'the problem was seen on that same commit'
    : `the problem was seen on commit ${shortSha(blocker.sha)}, and that commit is not a known descendant of it (${blocker.relation})`;
}

/** Told what could not be brought in line, in one line that is fit for a log. */
export type Warn = (message: string) => void;

/** The database itself does not work right now (busy, full, unreadable), as opposed to one record in it that cannot be used. */
function isStorageFailure(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^SQLITE_(?!CONSTRAINT|ERROR)/.test(code);
}

/**
 * Brings every finding of a project in line with what is stored (see the rule in ledger.ts) and
 * records that this was done. What the current run changed is recorded with it; this is for all
 * that no run records: a pass imported before the failure it settles, a relation or a coverage
 * learned since, and whatever an earlier version of the site recorded under another rule. It
 *  - resolves an open finding that a stored result resolves, and names the earliest one that does;
 *  - brings the status, the resolving run and the event that names it in line with each other;
 *  - takes back a resolution that no stored result shows, and says why;
 *  - puts back what the latest run that saw the problem said, when an older one was stored over it.
 * It writes nothing where all that holds already, so it can be repeated at any time. Must run
 * inside a transaction. A finding whose records cannot be used is left as it is and reported:
 * it must not keep the site from starting, or a run from being recorded.
 *
 * `awaitArchive`: whether GitHub can be asked if the archive that a review read held a file. Then
 * a review that did not mention the file closes nothing before the answer is on record: such a
 * finding keeps the status it has, and `waiting` says that there is one. One that was closed by that
 * same review already stays closed until the answer is there.
 */
export function settleProject(store: Store, project: Pick<Project, 'id' | 'userId'>, warn: Warn = () => undefined, options: { awaitArchive?: boolean } = {}): { waiting: boolean } {
  return settleRecords(recordsOf(store, project), warn, options.awaitArchive ?? false);
}

function settleRecords(records: Records, warn: Warn, awaitArchive = false): { waiting: boolean } {
  const { store, project } = records;
  const answered = awaitArchive ? new Set(store.listArchiveFiles(project.id).map((f) => archiveKey(f.commitSha, f.path))) : null;
  let waiting = false;
  const unreadable = new Set<string>();
  for (const finding of store.listFindingsForProject(project.id)) {
    if (unreadable.has(finding.checkId)) continue;
    try {
      records.reader.results(finding.checkId);
      records.reader.observations(finding.checkId);
    } catch (err) {
      if (isStorageFailure(err)) throw err;
      unreadable.add(finding.checkId);
      warn(`the stored results of the check ${finding.checkId} in project ${project.id} cannot be read, so its findings were left as they are (${errorName(err)})`);
      continue;
    }
    try {
      if (store.transaction(() => settleFinding(records, finding, answered)) === 'waits') waiting = true;
    } catch (err) {
      if (isStorageFailure(err)) throw err;
      warn(`finding ${finding.id} could not be brought in line with its evidence and was left as it is (${errorName(err)})`);
    }
  }
  store.markFindingsSettled(project.id, FINDING_RULE);
  return { waiting };
}

function archiveKey(commitSha: string, path: string): string {
  return `${commitSha} ${path}`;
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown error';
}

/**
 * The result that resolves a finding now. `answered` has the files whose place in an archive is on
 * record (those that were left out make no candidate); null when that is not to be waited for. The
 * earliest result that qualifies is taken, unless it still needs such an answer: then the one that
 * resolved the finding so far, if it still qualifies, or else the earliest that needs none.
 */
function resolverNow({ samples, projection }: { samples: Sample[]; projection: Projection }, finding: Finding, answered: ReadonlySet<string> | null): Sample | 'waits' | null {
  const earliest = projection.resolver;
  const confirmed = (by: Sample): boolean => answered === null || unmentionedFiles(projection, by).every((path) => answered.has(archiveKey(by.run.commitSha, path)));
  if (earliest === null || confirmed(earliest)) return earliest;
  const closed = finding.status !== 'open' && finding.status !== 'verification_required';
  const current = closed ? samples.find((s) => s.run.id === finding.resolvedRunId && projection.qualifies(s)) : undefined;
  return current ?? projection.candidates.find((c) => projection.qualifies(c) && confirmed(c)) ?? (closed ? null : 'waits');
}

function settleFinding(records: Records, finding: Finding, answered: ReadonlySet<string> | null): 'waits' | 'settled' {
  const { samples, projection } = records.projectionOf(finding);
  const latest = projection.problems.at(-1);
  if (latest && latest.run.id !== finding.lastSeenRunId) {
    const seen = storedObservation(records, latest);
    records.store.updateFinding(finding.id, { lastSeenRunId: latest.run.id, lastSeenCommitSha: latest.run.commitSha, ...(seen ? { title: seen.title, severity: seen.severity } : {}) });
  }
  const resolver = resolverNow({ samples, projection }, finding, answered);
  if (resolver === 'waits') {
    if (finding.resolvedRunId !== null) records.store.updateFinding(finding.id, { resolvedRunId: null });
    return 'waits';
  }
  if (resolver) recordResolver(records, finding, resolver, projection);
  else withdrawResolution(records, finding, samples, projection);
  // A resolution that was taken back can wait for the answer about a later review.
  return resolver === null && projection.resolver !== null ? 'waits' : 'settled';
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
