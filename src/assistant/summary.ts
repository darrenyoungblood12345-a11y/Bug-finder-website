import { catalogTitle, CHECK_INPUT_NOT_LOGGED } from '../checks/catalog.ts';
import { inputEvidence } from '../checks/input-evidence.ts';
import type { ChangeSummary, CheckComparison, ReviewService, Store } from '../core/ports.ts';
import type { Citation, Finding, FindingDismissal, Run } from '../core/types.ts';
import { shownOutcome } from './shown.ts';
import { checkTitle, cite, describeOutcome, describeRunState, isNonVerdict, isSourceReviewCheck, relationPhrase, shortSha } from './wording.ts';
import { hasLegacyInputSatisfaction, isLegacyInputPass, legacyInputSatisfiedWarning, legacyInputWarning, legacyInputWarnings } from './legacy-input.ts';
import { hasUnconfirmedSession, SESSION_WARNING } from './weak-result.ts';
import { reasonLabel } from '../reviews/dismissal.ts';
import { isUnconfirmedSession, speaksForItem } from '../reviews/ledger.ts';

export type SummaryLine = ChangeSummary['lines'][number];

const RUN_SCAN_LIMIT = 200;

function runCitation(id: string): Citation {
  return { type: 'run', id };
}

function findingCitation(id: string): Citation {
  return { type: 'finding', id };
}

export function openFindingLine(finding: Finding): SummaryLine {
  const kind = finding.kind === 'source_suspicion' ? 'source suspicion' : 'failed assertion';
  if (finding.status === 'verification_required') return {
    text: `Verification required for unresolved finding ${cite(finding.id)}: "${finding.title}" (${catalogTitle(finding.checkId)}, ${kind}, ${finding.severity} severity). A previous verification was withdrawn; this does not indicate a new observation. Last seen on commit ${shortSha(finding.lastSeenCommitSha)} in ${cite(finding.lastSeenRunId)}.`,
    citations: [findingCitation(finding.id), runCitation(finding.lastSeenRunId)],
  };
  return {
    text: `Open finding ${cite(finding.id)}: "${finding.title}" (${catalogTitle(finding.checkId)}, ${kind}, ${finding.severity} severity), last seen on commit ${shortSha(finding.lastSeenCommitSha)} in ${cite(finding.lastSeenRunId)}.`,
    citations: [findingCitation(finding.id), runCitation(finding.lastSeenRunId)],
  };
}

/** What the user set aside, for a list of what is open: it is neither open for them nor resolved. */
export function setAsideLine(finding: Finding, dismissal: FindingDismissal): SummaryLine {
  return {
    text: `You marked finding ${cite(finding.id)} as not a problem: "${finding.title}" (${catalogTitle(finding.checkId)}, ${finding.severity} severity). Your reason: ${reasonLabel(dismissal.reason)}${dismissal.note ? ` ("${dismissal.note.replace(/\s+/g, ' ')}")` : ''}. No check has shown that it is fixed.`,
    citations: [findingCitation(finding.id)],
  };
}

export function runOutcomeLine(store: Store, userId: string, run: Run, lead: string): SummaryLine {
  const report = store.getRunReport(userId, run.id);
  const outcomes = (report?.checks ?? []).map((c) => `${catalogTitle(c.checkId)}: ${describeOutcome(shownOutcome(c), c.reason)}${legacyInputWarnings([c]).map((warning) => ` (${warning})`).join('')}`);
  const results = (outcomes.length > 0 ? ` Results: ${outcomes.join('; ')}.` : ' It has no stored check results.') + (report && hasUnconfirmedSession(report) ? ` ${SESSION_WARNING}` : '');
  return {
    text: `${lead} run ${cite(run.id)} on commit ${shortSha(run.commitSha)} ("${run.commitSummary}").${results}`,
    citations: [runCitation(run.id)],
  };
}

function observationLine(cc: CheckComparison, o: CheckComparison['observations'][number], base: Run, head: Run): SummaryLine | null {
  if (o.change === 'unchanged_ok') return null;
  const source = isSourceReviewCheck(cc);
  const label = `"${o.title}" (${checkTitle(cc)})`;
  const b = cite(base.id);
  const h = cite(head.id);

  let text: string;
  switch (o.change) {
    case 'fixed':
      text = source
        ? `${label} is no longer flagged: the source check completed in ${h} on a newer commit without flagging it. A source flag is a suspicion, so this is not an observed fix.`
        : cc.check.id === CHECK_INPUT_NOT_LOGGED.id
          ? `${label} is verified fixed: it was violated in ${b}, and in ${h}, on a newer commit, ${inputEvidence(o.key, cc.check.version, shortSha(head.commitSha), o.head?.evidence ?? [])}`
          : `${label} is verified fixed: it was violated in ${b} and the same item was satisfied in ${h} on a newer commit.`;
      break;
    case 'passed_not_newer':
      text = source
        ? `${label} was flagged in ${b} and not flagged in ${h}, but this does not count as a fix: ${sentence(o.explanation)}`
        : `${label} was violated in ${b} and the same item was satisfied in ${h}, but this does not count as a fix: ${sentence(o.explanation)}`;
      break;
    case 'still_present':
      text = source ? `${label} is still flagged in both ${b} and ${h}.` : `${label} is still failing: violated in both ${b} and ${h}.`;
      break;
    case 'new':
      text = source ? `${label} is newly flagged in ${h}; it was not flagged in ${b}.` : `${label} is new: violated in ${h} and not in ${b}.`;
      break;
    case 'no_longer_flagged':
      text = `${label} is no longer flagged: the source check completed in ${h} on a newer commit without flagging it. A source flag is a suspicion, so this is not an observed fix.`;
      break;
    case 'not_flagged_not_newer':
      text = `${label} was flagged in ${b} and not flagged in ${h}, but this does not count as a fix: ${sentence(o.explanation)}`;
      break;
    case 'passed_finding_open':
    case 'not_flagged_finding_open':
      text = `${label} ${o.change === 'passed_finding_open' ? `was violated in ${b} and the same item was satisfied` : `was flagged in ${b} and not flagged`} in ${h} on a newer commit, but its finding remains unresolved: ${sentence(o.explanation)}`;
      break;
    case 'not_evaluated':
      text = `${label} could not be compared between ${b} and ${h}, so this does not count as a fix: ${notEvaluatedWhy(cc, o, base, head)}`;
      break;
  }
  const citations: Citation[] = [runCitation(base.id), runCitation(head.id)];
  if (o.findingId) {
    text += ` Finding ${cite(o.findingId)}${o.findingDismissal ? ', which you marked as not a problem' : ''}.`;
    citations.push(findingCitation(o.findingId));
  }
  return { text, citations };
}

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** Why a side has no result, from the state the review service reports for it. */
function noResultWhy(state: CheckComparison['headState'], run: Run): string {
  switch (state) {
    case 'pending':
      return `the check was requested in ${cite(run.id)}, but that run has not finished yet`;
    case 'incomplete':
      return `the check was requested in ${cite(run.id)}, but that run did not finish`;
    case 'missing':
      return `the check was requested in ${cite(run.id)}, but that finished run has no result for it`;
    default:
      return `the check was not part of ${cite(run.id)}`;
  }
}

function notEvaluatedWhy(cc: CheckComparison, o: CheckComparison['observations'][number], base: Run, head: Run): string {
  if (!cc.head) return `${noResultWhy(cc.headState, head)}.`;
  if (isNonVerdict(cc.head.outcome)) return `the check did not produce a verdict in ${cite(head.id)} (${cc.head.outcome}${cc.head.reason ? `: ${cc.head.reason}` : ''}).`;
  if (!cc.base) return `${noResultWhy(cc.baseState, base)}.`;
  if (isNonVerdict(cc.base.outcome)) return `the check did not produce a verdict in ${cite(base.id)} (${cc.base.outcome}${cc.base.reason ? `: ${cc.base.reason}` : ''}).`;
  const explanation = o.explanation.trim();
  return explanation ? (/[.!?]$/.test(explanation) ? explanation : `${explanation}.`) : 'one of the runs has no verdict for it.';
}

function checkLines(cc: CheckComparison, head: Run): SummaryLine[] {
  if (!cc.head) {
    const requested = cc.headState !== undefined && cc.headState !== 'not_requested';
    const text = requested
      ? `${checkTitle(cc)} has no result: ${noResultWhy(cc.headState, head)}, so nothing is known about it for that commit. This is not a pass.`
      : `${checkTitle(cc)} was not part of ${cite(head.id)}, so nothing is known about it for that commit.`;
    return [{ text, citations: [runCitation(head.id)] }];
  }
  if (isNonVerdict(cc.head.outcome)) {
    return [
      {
        text: `${checkTitle(cc)} did not produce a verdict in ${cite(head.id)} (${cc.head.outcome}${cc.head.reason ? `: ${cc.head.reason}` : ''}). This is not a pass.`,
        citations: [runCitation(head.id)],
      },
    ];
  }
  return [];
}

export function buildChangeSummary(
  store: Store,
  reviews: Pick<ReviewService, 'compareRuns'>,
  userId: string,
  projectId: string,
): ChangeSummary {
  const runs = store.listRuns(userId, projectId, { limit: RUN_SCAN_LIMIT });
  const required = store.listFindings(userId, projectId, { status: 'verification_required' }).map(openFindingLine);
  if (runs.length === 0) {
    return { baseRun: null, headRun: null, lines: [...required, { text: 'No reviews have run yet for this project.', citations: [] }] };
  }

  const complete = runs.filter((r) => r.state === 'complete');
  const headRun = complete[0] ?? null;
  const baseRun = complete[1] ?? null;
  const newer = headRun ? runs.slice(0, runs.indexOf(headRun)) : runs;
  const unfinished: SummaryLine[] = newer
    .filter((r) => r.state !== 'complete')
    .map((r) => ({
      text: `A newer run ${cite(r.id)} on commit ${shortSha(r.commitSha)} ${describeRunState(r)}.`,
      citations: [runCitation(r.id)],
    }));

  if (!headRun) {
    return { baseRun: null, headRun: null, lines: [...required, { text: 'No review has finished yet for this project.', citations: [] }, ...unfinished] };
  }

  if (!baseRun) {
    const open = store.listFindings(userId, projectId, { status: 'open' }).map(openFindingLine);
    return {
      baseRun: null,
      headRun,
      lines: [...required, runOutcomeLine(store, userId, headRun, 'Only one review has finished so far:'), ...unfinished, ...open],
    };
  }

  const comparison = reviews.compareRuns(userId, baseRun.id, headRun.id);
  const header: SummaryLine = {
    text: `Comparing the earlier run ${cite(baseRun.id)} on commit ${shortSha(baseRun.commitSha)} with the latest finished run ${cite(headRun.id)} on commit ${shortSha(headRun.commitSha)}: ${relationPhrase(comparison?.relation ?? 'unknown')}.`,
    citations: [runCitation(baseRun.id), runCitation(headRun.id)],
  };
  const legacyWarnings: SummaryLine[] = [baseRun, headRun].flatMap((run) =>
    (store.getRunReport(userId, run.id)?.checks ?? []).filter(isLegacyInputPass).map((check) => ({
      text: `${catalogTitle(check.checkId)} historically reported pass in ${cite(run.id)}. ${legacyInputWarning(check.checkVersion)}`,
      citations: [runCitation(run.id)],
    })),
  );
  for (const run of [baseRun, headRun]) for (const check of store.getRunReport(userId, run.id)?.checks ?? []) {
    if (hasLegacyInputSatisfaction(check)) legacyWarnings.push({ text: `${catalogTitle(check.checkId)} in ${cite(run.id)}: ${legacyInputSatisfiedWarning(check.checkVersion)}`, citations: [runCitation(run.id)] });
  }
  if (!comparison) {
    return {
      baseRun,
      headRun,
      lines: [...required, header, ...legacyWarnings, ...unfinished, { text: 'The two runs could not be compared.', citations: [runCitation(baseRun.id), runCitation(headRun.id)] }],
    };
  }

  const changes: SummaryLine[] = [];
  const headReport = store.getRunReport(userId, headRun.id);
  for (const cc of comparison.checks) {
    for (const o of cc.observations) {
      const line = observationLine(cc, o, baseRun, headRun);
      if (line) {
        const result = headReport?.checks.find((c) => c.checkId === cc.check.id);
        const own = result?.observations.find((item) => item.key === o.key);
        if (o.change === 'fixed' && result && own?.status === 'satisfied' && !speaksForItem(result, own, null)) {
          line.text = `The result in ${cite(headRun.id)} reported "${o.title}" satisfied, but does not establish a fix. ${isUnconfirmedSession(result, own) ? SESSION_WARNING : legacyInputSatisfiedWarning(result.checkVersion)}`;
        }
        changes.push(line);
      }
    }
    changes.push(...checkLines(cc, headRun));
  }
  if (changes.length === 0) {
    changes.push({ text: 'Nothing observed changed between the two runs.', citations: [runCitation(baseRun.id), runCitation(headRun.id)] });
  }
  return { baseRun, headRun, lines: [...required, header, ...legacyWarnings, ...unfinished, ...changes] };
}
