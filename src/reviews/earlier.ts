import { createHash } from 'node:crypto';
import { CHECK_MODEL_SOURCE_REVIEW } from '../checks/catalog.ts';
import type { Store } from '../core/ports.ts';
import type { Finding, RunReport } from '../core/types.ts';
import { MAX_EARLIER_FINDINGS, checkRefKey, earlierFindingSchema } from '../lab/contract.ts';
import type { CheckRef, EarlierFindingV1 } from '../lab/contract.ts';
import { isUnresolved } from './dismissal.ts';
import { isProblemObservation, observationPath } from './ledger.ts';

/** The lab takes request bodies up to 64 KB, and the rest of a request is small. */
const MAX_EARLIER_BYTES = 48 * 1024;

/**
 * The findings that a model source review is asked to answer for: a model that does not mention one
 * has not said that it is gone (see speaksForItem in ledger.ts). The unresolved ones come first, in
 * an order that `turn` (the key of the request) decides: when not all of them fit, or the model
 * cannot be asked about all, each has its turn in some run. After them come those that their owner
 * marked as not a problem: a report about one must stay that finding, or it would be opened again
 * as a new one without the mark. Resolved ones are named too, so that a
 * problem that comes back is the same finding. What does not fit stays as it is.
 */
export function earlierFindings(store: Store, projectId: string, checks: readonly CheckRef[], turn: string): EarlierFindingV1[] {
  if (!checks.some((ref) => checkRefKey(ref) === checkRefKey(CHECK_MODEL_SOURCE_REVIEW))) return [];
  const reports = new Map<string, RunReport | null>();
  const reportOf = (runId: string): RunReport | null => {
    if (!reports.has(runId)) reports.set(runId, store.getRunReportUnscoped(runId));
    return reports.get(runId) ?? null;
  };
  const place = (finding: Finding): string => createHash('sha256').update(`${turn}\n${finding.id}`).digest('hex');
  const all = store.listFindingsForProject(projectId).filter((finding) => finding.checkId === CHECK_MODEL_SOURCE_REVIEW.id);
  const findings = [
    ...all.filter(isUnresolved).map((finding) => ({ finding, at: place(finding) })).sort((a, b) => Number(!!a.finding.dismissal) - Number(!!b.finding.dismissal) || a.at.localeCompare(b.at)).map(({ finding }) => finding),
    ...all.filter((finding) => !isUnresolved(finding)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)),
  ];

  const named: EarlierFindingV1[] = [];
  let bytes = 0;
  for (const finding of findings) {
    if (named.length >= MAX_EARLIER_FINDINGS) break;
    const entry = entryFor(finding, reportOf(finding.lastSeenRunId));
    if (!entry) continue;
    bytes += Buffer.byteLength(JSON.stringify(entry));
    if (bytes > MAX_EARLIER_BYTES) break;
    named.push(entry);
  }
  return named;
}

/** Null when what is stored does not say which line was flagged. */
function entryFor(finding: Finding, report: RunReport | null): EarlierFindingV1 | null {
  const seen = report?.checks
    .filter((check) => check.checkId === finding.checkId)
    .flatMap((check) => check.observations)
    .find((o) => o.key === finding.key && isProblemObservation(o));
  if (!seen || seen.location.type !== 'source') return null;
  const { text: excerpt, line_id, copies, secret } = seen.evidence.find((e) => e.type === 'source_excerpt')?.data ?? {};
  const path = observationPath(seen);
  if (typeof excerpt !== 'string' || excerpt.trim() === '' || path === null) return null;
  const entry = earlierFindingSchema.safeParse({
    key: finding.key,
    title: finding.title,
    severity: finding.severity,
    path,
    line: seen.location.line_start,
    excerpt,
    ...(typeof line_id === 'string' ? { line_id } : {}),
    ...(typeof copies === 'number' ? { copies } : {}),
    ...(secret === true ? { secret } : {}),
    ...(isUnresolved(finding) ? (seen.remediation ? { remediation: seen.remediation.length > 300 ? `${seen.remediation.slice(0, 297)}...` : seen.remediation } : {}) : { resolved: true }),
  });
  return entry.success ? entry.data : null;
}
