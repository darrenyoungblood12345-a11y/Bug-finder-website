import { createHash } from 'node:crypto';
import { CHECK_MODEL_SOURCE_REVIEW } from '../checks/catalog.ts';
import type { Store } from '../core/ports.ts';
import type { Finding, RunReport } from '../core/types.ts';
import { MAX_EARLIER_FINDINGS, MAX_OTHER_LINES, checkRefKey, earlierFindingSchema, flaggedLineSchema } from '../lab/contract.ts';
import type { CheckRef, EarlierFindingV1, FlaggedLineV1 } from '../lab/contract.ts';
import { isUnresolved } from './dismissal.ts';
import { evidenceReader, flaggedLineOf, isProblemObservation, observationPath, sameLine } from './ledger.ts';
import type { EvidenceReader } from './ledger.ts';

/** The lab takes request bodies up to 64 KB, and the rest of a request is small. */
const MAX_EARLIER_BYTES = 48 * 1024;

/**
 * The findings that a model source review is asked to answer for: a model that does not mention one
 * has not said that it is gone (see speaksForItem in ledger.ts). The unresolved ones come first, in
 * an order that `turn` (the key of the request) decides: when not all of them fit, or the model
 * cannot be asked about all, each has its turn in some run. After them come those that their owner
 * marked as not a problem: a report about one must stay that finding, or it would be opened again
 * as a new one without the mark. Resolved ones are named too, so that a
 * problem that comes back is the same finding. What does not fit stays as it is, so the finding that
 * the review is about (`about`), if there is one, comes before all others.
 */
export function earlierFindings(store: Store, projectId: string, checks: readonly CheckRef[], turn: string, about: Finding | null = null): EarlierFindingV1[] {
  if (!checks.some((ref) => checkRefKey(ref) === checkRefKey(CHECK_MODEL_SOURCE_REVIEW))) return [];
  const reports = new Map<string, RunReport | null>();
  const reportOf = (runId: string): RunReport | null => {
    if (!reports.has(runId)) reports.set(runId, store.getRunReportUnscoped(runId));
    return reports.get(runId) ?? null;
  };
  const reader = evidenceReader(store, projectId);
  const place = (finding: Finding): string => createHash('sha256').update(`${turn}\n${finding.id}`).digest('hex');
  const all = store.listFindingsForProject(projectId).filter((finding) => finding.checkId === CHECK_MODEL_SOURCE_REVIEW.id);
  const findings = [
    ...all.filter(isUnresolved).map((finding) => ({ finding, at: place(finding) })).sort((a, b) => Number(!!a.finding.dismissal) - Number(!!b.finding.dismissal) || a.at.localeCompare(b.at)).map(({ finding }) => finding),
    ...all.filter((finding) => !isUnresolved(finding)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)),
  ].sort((a, b) => Number(b.id === about?.id) - Number(a.id === about?.id));

  const named: EarlierFindingV1[] = [];
  let bytes = 0;
  for (const finding of findings) {
    if (named.length >= MAX_EARLIER_FINDINGS) break;
    const entry = entryFor(finding, reportOf(finding.lastSeenRunId), reader);
    if (!entry) continue;
    bytes += Buffer.byteLength(JSON.stringify(entry));
    if (bytes > MAX_EARLIER_BYTES) break;
    named.push(entry);
  }
  return named;
}

/** Whether a review can be asked about a finding: only when it is on record which line was flagged. */
export function canBeAskedAbout(store: Store, finding: Finding): boolean {
  return entryFor(finding, store.getRunReportUnscoped(finding.lastSeenRunId), evidenceReader(store, finding.projectId)) !== null;
}

/** Whether the request of a run asks about a finding as it is known now: about every line that a new request would name. */
export function asksAbout(store: Store, runId: string, finding: Finding): boolean {
  const named = store.getRunLabRequest(runId)?.earlier_findings?.find(({ key }) => key === finding.key);
  if (!named || named.resolved) return false;
  const asked = [named, ...(named.other_lines ?? [])];
  const reader = evidenceReader(store, finding.projectId);
  const [last] = linesOf(finding, reader);
  return last !== undefined && [last, ...otherLines(finding, last, reader)].every((line) => asked.some((other) => sameLine(line, other)));
}

/** The lines that reviews flagged a finding on, each once, those stored last first. */
function linesOf(finding: Finding, reader: EvidenceReader): FlaggedLineV1[] {
  const lines: FlaggedLineV1[] = [];
  for (const observation of [...(reader.observations(finding.checkId).get(finding.key)?.values() ?? [])].reverse()) {
    const line = isProblemObservation(observation) ? flaggedLineOf(observation) : null;
    if (line !== null && !lines.some((other) => sameLine(line, other))) lines.push(line);
  }
  return lines;
}

/**
 * The lines to ask about besides the one that a finding was `last` flagged on: its earlier ones, and
 * those of other findings that may be its own. It is not known to be gone while one of them is there.
 */
function otherLines(finding: Finding, last: FlaggedLineV1, reader: EvidenceReader): FlaggedLineV1[] {
  const usable = (line: FlaggedLineV1): boolean => !sameLine(line, last) && flaggedLineSchema.safeParse(line).success;
  // With another secret in it, a line at such a place is not known to have been this finding's.
  const lookalikes = reader.lookalikes(finding.checkId, finding.key).map(({ line: { secret: _, ...line } }) => line).filter(usable).slice(0, MAX_OTHER_LINES);
  // When they do not all fit, the oldest of its own are left out: a result is not taken for an answer about those (see doubtAboutLine in ledger.ts).
  return [...linesOf(finding, reader).filter(usable).slice(0, MAX_OTHER_LINES - lookalikes.length), ...lookalikes];
}

/** Null when what is stored does not say which line was flagged. */
function entryFor(finding: Finding, report: RunReport | null, reader: EvidenceReader): EarlierFindingV1 | null {
  const seen = report?.checks
    .filter((check) => check.checkId === finding.checkId)
    .flatMap((check) => check.observations)
    .find((o) => o.key === finding.key && isProblemObservation(o));
  if (!seen || seen.location.type !== 'source') return null;
  const { text: excerpt, line_id, copies, secret } = seen.evidence.find((e) => e.type === 'source_excerpt')?.data ?? {};
  const path = observationPath(seen);
  if (typeof excerpt !== 'string' || excerpt.trim() === '' || path === null) return null;
  const line = flaggedLineSchema.safeParse({
    path,
    line: seen.location.line_start,
    excerpt,
    ...(typeof line_id === 'string' ? { line_id } : {}),
    ...(typeof copies === 'number' ? { copies } : {}),
    ...(secret === true ? { secret } : {}),
  });
  if (!line.success) return null;
  // A resolved finding is named only so that the problem is known when it comes back.
  const others = isUnresolved(finding) ? otherLines(finding, line.data, reader) : [];
  const entry = earlierFindingSchema.safeParse({
    ...line.data,
    key: finding.key,
    title: finding.title,
    severity: finding.severity,
    ...(others.length > 0 ? { other_lines: others } : {}),
    ...(isUnresolved(finding) ? (seen.remediation ? { remediation: seen.remediation.length > 300 ? `${seen.remediation.slice(0, 297)}...` : seen.remediation } : {}) : { resolved: true }),
  });
  return entry.success ? entry.data : null;
}
