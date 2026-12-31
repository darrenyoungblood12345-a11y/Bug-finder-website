import { NON_VERDICT_OUTCOMES, checkRefKey } from '../lab/contract.ts';
import { CHECK_CATALOG, CHECK_COMMITTED_SECRETS, CHECK_INPUT_NOT_LOGGED, CHECK_MODEL_SOURCE_REVIEW, catalogTitle } from '../checks/catalog.ts';
import { inputEvidence } from '../checks/input-evidence.ts';
import type { CheckComparison, ComparisonSideState, ObservationChange, RunComparison, Store } from '../core/ports.ts';
import type { CheckRef, CheckResultWithObservations, CommitRelation, Finding, ObservationWithEvidence, Run, RunReport } from '../core/types.ts';
import { commitsNotBehind, doubtAbout, earlierAnswer, evidenceReader, isUnconfirmedSession, lookedWithoutReporting, observationPath, projectFinding, relationLookup, speaksFor, speaksForItem, whyUnproven, whyUnsettled } from './ledger.ts';
import type { Doubt, EvidenceReader, Relation } from './ledger.ts';
import { observationReliability, resultReliability } from './reliability.ts';
import { clause, outcomeWords, relationWords, shortSha } from './text.ts';

/**
 * Stands in for the whole check when one side has no verdict and there are no observation
 * keys to compare, so the reason is still shown. Cannot collide with a lab key.
 */
export const WHOLE_CHECK_KEY = '(check)';

const INVERSE:Record<CommitRelation, CommitRelation> = {
  ahead: 'behind',
  behind: 'ahead',
  identical: 'identical',
  diverged: 'diverged',
  unknown: 'unknown',
};

/**
 * How head's commit relates to base's. A relation confirmed for the project (in either
 * direction, or through a chain of confirmed relations) comes first; the maps stored on the
 * runs are only a fallback, and an unknown in one of them never hides a confirmed relation in
 * the other.
 */
export function relationBetween(base: Run, head: Run, relation?: Relation): CommitRelation {
  if (head.commitSha === base.commitSha) return 'identical';
  const stored = relation?.(base.commitSha, head.commitSha) ?? 'unknown';
  if (stored !== 'unknown') return stored;
  const direct = head.commitRelations[base.commitSha];
  if (direct && direct !== 'unknown') return direct;
  const inverse = base.commitRelations[head.commitSha];
  if (inverse && inverse !== 'unknown') return INVERSE[inverse];
  return 'unknown';
}

function orderedChecks(base: Run, head: Run): CheckRef[] {
  const byKey = new Map<string, CheckRef>();
  for (const ref of [...base.checksRequested, ...head.checksRequested]) byKey.set(checkRefKey(ref), ref);
  const rank = (ref: CheckRef): number => {
    const index = CHECK_CATALOG.findIndex((e) => checkRefKey(e.ref) === checkRefKey(ref));
    return index === -1 ? CHECK_CATALOG.length : index;
  };
  return [...byKey.values()].sort((a, b) => rank(a) - rank(b) || checkRefKey(a).localeCompare(checkRefKey(b)));
}

interface Side {
  label: 'base' | 'head';
  run: Run;
  requested: boolean;
  result: CheckResultWithObservations | null;
}

function sideState(side: Side): ComparisonSideState {
  if (!side.requested) return 'not_requested';
  if (side.result) return 'result';
  if (side.run.state === 'failed') return 'incomplete';
  if (side.run.state !== 'complete') return 'pending';
  return 'missing';
}

function hasVerdict(side: Side): boolean {
  return side.result !== null && !NON_VERDICT_OUTCOMES.includes(side.result.outcome);
}

function whyNoVerdict(side: Side): string {
  const where = `the ${side.label} run (commit ${shortSha(side.run.commitSha)})`;
  switch (sideState(side)) {
    case 'not_requested':
      return `${where} did not request this check`;
    case 'result':
      return `in ${where} the check ${outcomeWords((side.result as CheckResultWithObservations).outcome)}: ${clause(side.result?.reason) || 'no reason given'}`;
    case 'incomplete':
      return `${where} did not finish (${side.run.failure?.code ?? 'failed'})`;
    case 'pending':
      return `${where} has not finished yet`;
    case 'missing':
      return `${where} finished without a stored result for this check`;
  }
}

function isProblem(o: ObservationWithEvidence | null): boolean {
  return o !== null && (o.status === 'violated' || o.status === 'suspected');
}

function passedFor(result: CheckResultWithObservations, o: ObservationWithEvidence | null): boolean {
  return result.kind === 'assertion' ? speaksForItem(result, o, null) : result.outcome === 'pass' || o?.status === 'satisfied';
}

/** Why the result of one side called an item satisfied without having shown it; null when that is not so. */
function whyUnprovenOn(side: Side, o: ObservationWithEvidence | null): string | null {
  const unproven = side.result === null ? null : whyUnproven(side.result, o);
  return unproven === null ? null : `the ${side.label} run (commit ${shortSha(side.run.commitSha)}) reported this item satisfied, but ${unproven}`;
}

function judge(
  base: Side,
  head: Side,
  bObs: ObservationWithEvidence | null,
  hObs: ObservationWithEvidence | null,
  relation: CommitRelation,
  knownBefore: boolean,
  /** Why the side that did not report the item may have been silent about another one (see doubtAbout in ledger.ts); null when that is clear. */
  doubt: Doubt | null,
): { change: ObservationChange; explanation: string } {
  if (!hasVerdict(base) || !hasVerdict(head)) {
    const reasons = [base, head].filter((s) => !hasVerdict(s)).map(whyNoVerdict);
    return {
      change: 'not_evaluated',
      explanation: `Not evaluated because ${reasons.join(', and ')}; this is not a pass and not a fix.`,
    };
  }
  const baseResult = base.result as CheckResultWithObservations;
  const headResult = head.result as CheckResultWithObservations;
  const headShort = shortSha(head.run.commitSha);
  const baseShort = shortSha(base.run.commitSha);

  if (isProblem(bObs) && isProblem(hObs)) {
    return { change: 'still_present', explanation: `Reported on commit ${baseShort} and still reported on commit ${headShort}.` };
  }
  if (isProblem(hObs)) {
    // Absent from the base run only means "new" when the base run looked at it.
    const path = hObs ? observationPath(hObs) : null;
    if (!lookedWithoutReporting(baseResult, bObs, path)) {
      if (baseResult.kind !== 'assertion') {
        return { change: 'not_evaluated', explanation: `Flagged on commit ${headShort}, but the base run's result on commit ${baseShort} does not show that ${path ?? 'the flagged code'} was reviewed in full, so it cannot be called new.` };
      }
      if (isUnconfirmedSession(baseResult, bObs)) {
        return { change: 'not_evaluated', explanation: `The head run reported this item, but the base run's pass on commit ${baseShort} does not show that the sign-in was confirmed, so it cannot be called new.` };
      }
      const unproven = whyUnproven(baseResult, bObs);
      if (unproven !== null) {
        return { change: 'not_evaluated', explanation: `The head run reported this item. The base run on commit ${baseShort} called it satisfied, but ${unproven}, so it cannot be called new.` };
      }
      return { change: 'not_evaluated', explanation: `The head run reported this item, but the base run on commit ${baseShort} did not evaluate it, so it cannot be called new.` };
    }
    if (hObs && knownBefore && earlierAnswer(baseResult, hObs.key)?.state !== 'line_gone') {
      return { change: 'not_evaluated', explanation: `Flagged on commit ${headShort}. The base run on commit ${baseShort} did not flag it, but an earlier review had and that run did not show that the line was gone, so it cannot be called new.` };
    }
    if (doubt !== null) {
      return {
        change: 'not_evaluated',
        explanation: baseResult.checkId === CHECK_COMMITTED_SECRETS.id
          ? `Flagged on commit ${headShort}. On commit ${baseShort} the file had another secret of this kind and name, and which of them came later cannot be told, so it cannot be called new.`
          : doubt.lookalike
          ? `Flagged on commit ${headShort}. The base run on commit ${baseShort} did not flag it, but ${doubt.why}, so it cannot be called new.`
          : `Flagged on commit ${headShort}. The base run on commit ${baseShort} did not flag it, but it only showed that another line of this finding was gone, so it cannot be called new.`,
      };
    }
    return { change: 'new', explanation: `Reported on commit ${headShort} but not in the base run on commit ${baseShort}.` };
  }
  if (bObs?.status === 'violated') {
    if (!passedFor(headResult, hObs)) {
      const unproven = whyUnproven(headResult, hObs);
      return {
        change: 'not_evaluated',
        explanation: isUnconfirmedSession(headResult, hObs)
          ? `The check passed in the head run on commit ${headShort}, but its result does not show that the sign-in was confirmed, so it does not count as evidence and is not a fix.`
          : unproven !== null
          ? `The head run on commit ${headShort} reported this item satisfied, but ${unproven}, so it does not count as evidence and is not a fix.`
          : `The head run on commit ${headShort} did not report on this item, so it is not a pass and not a fix.`,
      };
    }
    // The input-logging check speaks for one item and only for what the lab submitted: say so.
    const inputItem = headResult.checkId === CHECK_INPUT_NOT_LOGGED.id && hObs?.status === 'satisfied';
    const evidence = inputItem ? ` The evidence: ${inputEvidence(hObs.key, headResult.checkVersion, headShort, hObs.evidence)}` : '';
    if (relation === 'ahead') {
      return { change: 'fixed', explanation: inputItem
        ? `This item was violated on commit ${baseShort}, and the head run reported that this item was satisfied on commit ${headShort}, a newer descendant commit.${evidence}`
        : `This item was violated on commit ${baseShort} and satisfied on commit ${headShort}, a newer descendant commit.` };
    }
    return {
      change: 'passed_not_newer',
      explanation: inputItem
        ? `The head run reported that this item was satisfied on commit ${headShort}, but this does not count as a fix because ${relationWords(relation)}.${evidence}`
        : `This item was satisfied on commit ${headShort}, but this does not count as a fix because ${relationWords(relation)}.`,
    };
  }
  if (bObs?.status === 'suspected') {
    if (relation !== 'ahead') {
      return {
        change: 'not_flagged_not_newer',
        explanation: `Not flagged on commit ${headShort}, but this does not count as resolved because ${relationWords(relation)}.`,
      };
    }
    // Not flagging a file the head run did not review in full says nothing about it.
    const path = observationPath(bObs);
    if (!speaksFor(headResult, bObs.key, path)) {
      return {
        change: 'not_evaluated',
        explanation: `Not flagged on commit ${headShort}, but ${whyUnsettled(headResult, bObs.key, path) ?? `the head run's result does not show that ${path ?? 'the flagged code'} was reviewed in full`}, so this was not evaluated; it is not a pass and not a fix.`,
      };
    }
    if (doubt !== null) return { change: 'not_evaluated', explanation: `Not flagged on commit ${headShort}, but ${doubt.why}. This was not evaluated; it is not a pass and not a fix.` };
    return {
      change: 'no_longer_flagged',
      explanation: `Flagged on commit ${baseShort} and not flagged on commit ${headShort}, a newer commit; not flagged is not proof of a fix.`,
    };
  }
  // An assertion that passed or failed on other items without reporting this key never evaluated it.
  const unreported = [base, head].filter((side, i) => {
    const result = side.result as CheckResultWithObservations;
    return result.kind === 'assertion' && !passedFor(result, i === 0 ? bObs : hObs);
  });
  if (unreported.length > 0) {
    const reasons = unreported.map((s) => s.result?.checkId === CHECK_INPUT_NOT_LOGGED.id
      ? whyUnprovenOn(s, s.label === 'base' ? bObs : hObs) ?? `in the ${s.label} run (commit ${shortSha(s.run.commitSha)}) the check did not report a satisfied observation for this item`
      : isUnconfirmedSession(s.result as CheckResultWithObservations, s.label === 'base' ? bObs : hObs)
      ? `the result of the ${s.label} run (commit ${shortSha(s.run.commitSha)}) does not show that the sign-in was confirmed`
      : `in the ${s.label} run (commit ${shortSha(s.run.commitSha)}) the check ${s.result?.outcome === 'pass' ? 'passed' : 'failed'} on other items without reporting on this one`);
    return {
      change: 'not_evaluated',
      explanation: `Not evaluated because ${reasons.join(', and ')}; this is not a pass and not a fix.`,
    };
  }
  if (passedFor(baseResult, bObs) && passedFor(headResult, hObs)) {
    const evidence = headResult.checkId === CHECK_INPUT_NOT_LOGGED.id && hObs ? ` The evidence in the head run: ${inputEvidence(hObs.key, headResult.checkVersion, headShort, hObs.evidence)}` : '';
    return { change: 'unchanged_ok', explanation: `Satisfied on both commit ${baseShort} and commit ${headShort}.${evidence}` };
  }
  return { change: 'unchanged_ok', explanation: `Not reported as a problem on commit ${baseShort} or commit ${headShort}.` };
}

/** A pairwise fix whose finding is still open: say so, and why, instead of implying it is closed. */
function stillOpenExplanation(store: Store, reader: EvidenceReader, relation: Relation, head: Run, finding: Finding, change: 'fixed' | 'no_longer_flagged', inputItem: boolean): string {
  const unsettled = commitsNotBehind(projectFinding(store, reader, finding, relation), head.commitSha, relation);
  const headShort = shortSha(head.commitSha);
  if (inputItem && change === 'fixed') {
    const intro = `The head run reported that this item was satisfied on commit ${headShort}, a newer commit than the base run's, but the finding is still open`;
    if (unsettled.length === 0) return `${intro} (last seen on ${shortSha(finding.lastSeenCommitSha)}).`;
    return `${intro} because it was also violated on ${unsettled.map(shortSha).join(', ')}, which commit ${headShort} is not known to descend from, and no run where this item was satisfied is known to descend from every commit where it was violated.`;
  }
  const verb = change === 'fixed' ? 'This item was satisfied' : 'Not flagged';
  const seen = change === 'fixed' ? 'been violated' : 'been flagged';
  const settled = change === 'fixed' ? 'reported this item satisfied' : 'did not flag it';
  if (unsettled.length === 0) {
    return `${verb} on commit ${headShort}, a newer commit than the base run's, but the finding is still open (last seen on ${shortSha(finding.lastSeenCommitSha)}).`;
  }
  const where = change === 'fixed' ? 'was violated' : 'was flagged';
  return `${verb} on commit ${headShort}, a newer commit than the base run's, but the finding is still open because it has also ${seen} on ${unsettled.map(shortSha).join(', ')}, which commit ${headShort} is not known to descend from, and no run where the check ${settled} is known to descend from every commit where this item ${where}.`;
}

function findResult(report: RunReport, ref: CheckRef): CheckResultWithObservations | null {
  return report.checks.find((c) => c.checkId === ref.id && c.checkVersion === ref.version) ?? null;
}

export function compareReports(store: Store, baseReport: RunReport, headReport: RunReport): RunComparison {
  const base = baseReport.run;
  const head = headReport.run;
  const lookup = relationLookup(store, base.projectId);
  const relation = relationBetween(base, head, lookup);
  const reader = evidenceReader(store, base.projectId);
  const requestedIn = (run: Run, ref: CheckRef) => run.checksRequested.some((c) => checkRefKey(c) === checkRefKey(ref));

  const checks: CheckComparison[] = orderedChecks(base, head).map((ref) => {
    const baseSide: Side = { label: 'base', run: base, requested: requestedIn(base, ref), result: null };
    const headSide: Side = { label: 'head', run: head, requested: requestedIn(head, ref), result: null };
    if (baseSide.requested) baseSide.result = findResult(baseReport, ref);
    if (headSide.requested) headSide.result = findResult(headReport, ref);

    const keys: string[] = [];
    const titles = new Map<string, string>();
    for (const o of [...(baseSide.result?.observations ?? []), ...(headSide.result?.observations ?? [])]) {
      if (!titles.has(o.key)) {
        keys.push(o.key);
        titles.set(o.key, o.title);
      }
    }
    if (!hasVerdict(baseSide) || !hasVerdict(headSide) || ref.id === CHECK_INPUT_NOT_LOGGED.id) {
      const runIds = new Set([base.id, head.id]);
      for (const f of store.listFindingsForProject(base.projectId)) {
        if (f.checkId !== ref.id || titles.has(f.key)) continue;
        const related = ref.id === CHECK_INPUT_NOT_LOGGED.id
          ? f.createdAt < (base.createdAt < head.createdAt ? base.createdAt : head.createdAt) || runIds.has(f.firstRunId)
          : f.status === 'open' || f.status === 'verification_required' || runIds.has(f.firstRunId) || runIds.has(f.lastSeenRunId) || (f.resolvedRunId !== null && runIds.has(f.resolvedRunId));
        if (!related) continue;
        keys.push(f.key);
        titles.set(f.key, f.title);
      }
      if (keys.length === 0 && (!hasVerdict(baseSide) || !hasVerdict(headSide))) {
        keys.push(WHOLE_CHECK_KEY);
        titles.set(WHOLE_CHECK_KEY, 'Whole check (no individual observations)');
      }
    }

    const observations = keys.map((key) => {
      const bObs = baseSide.result?.observations.find((o) => o.key === key) ?? null;
      const hObs = headSide.result?.observations.find((o) => o.key === key) ?? null;
      const finding = store.findFinding(base.projectId, ref.id, key);
      const knownBefore = ref.id === CHECK_MODEL_SOURCE_REVIEW.id && finding !== null && finding.createdAt < base.createdAt;
      const samples = isProblem(bObs) === isProblem(hObs) ? [] : reader.samples(ref.id, key);
      const [silent, seen] = (isProblem(bObs) ? [head, base] : [base, head]).map((run) => samples.find((sample) => sample.run.id === run.id));
      const doubt = silent && seen ? doubtAbout(silent, [seen], lookup) : null;
      const judged = judge(baseSide, headSide, bObs, hObs, relation, knownBefore, doubt);
      let { change, explanation } = judged;
      // The pairwise result never stands in for the finding's status: an open finding is not fixed.
      if (finding && (finding.status === 'open' || finding.status === 'verification_required') && (change === 'fixed' || change === 'no_longer_flagged')) {
        const inputItem = ref.id === CHECK_INPUT_NOT_LOGGED.id && hObs?.status === 'satisfied';
        explanation = stillOpenExplanation(store, reader, lookup, head, finding, change, inputItem);
        if (finding.status === 'verification_required') explanation = explanation.replace('the finding is still open', 'the finding still requires verification');
        change = change === 'fixed' ? 'passed_finding_open' : 'not_flagged_finding_open';
      }
      if (finding && (change === 'fixed' || change === 'no_longer_flagged') && finding.status !== 'open' && finding.status !== 'verification_required') {
        const projection = projectFinding(store, reader, finding, lookup);
        if (!projection.commitsKnown || commitsNotBehind(projection, head.commitSha, lookup).length > 0 ||
            !projection.candidates.some(s => s.result.id === headSide.result?.id)) {
          const assertion = change === 'fixed';
          change = assertion ? 'passed_not_newer' : 'not_flagged_not_newer';
          explanation = `The head run ${assertion ? 'reported this item satisfied' : 'did not flag this item'}, but its evidence is not known to resolve every recorded problem; the stored finding status may require review.`;
        }
      }
      return {
        key,
        title: titles.get(key) ?? key,
        change,
        base: bObs && baseSide.result ? observationReliability(baseSide.result, bObs) : null,
        head: hObs && headSide.result ? observationReliability(headSide.result, hObs) : null,
        findingId: finding?.id ?? null,
        findingStatus: finding?.status ?? null,
        findingDismissal: finding?.dismissal ?? null,
        explanation,
      };
    });

    const summarize = (side: Side) =>
      side.result ? { outcome: side.result.outcome, summary: side.result.summary, reason: side.result.reason, ...resultReliability(side.result) } : null;

    return {
      check: { id: ref.id, version: ref.version },
      title: catalogTitle(ref.id),
      base: summarize(baseSide),
      head: summarize(headSide),
      baseState: sideState(baseSide),
      headState: sideState(headSide),
      observations,
    };
  });

  return { base, head, relation, checks };
}
