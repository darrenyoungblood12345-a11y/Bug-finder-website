import type { EvidenceRecord } from '../core/types.ts';

/**
 * Evidence as it leaves the site, on a page, in an export or through the API: without what only the
 * lab needs to recognize a flagged line by. Two equal fingerprints would tell that a guessed value is the hidden one.
 */
export function shownEvidence(evidence: EvidenceRecord): EvidenceRecord {
  if (evidence.type !== 'source_excerpt') return evidence;
  const { line_id: _lineId, copies: _copies, secret: _secret, ...data } = evidence.data;
  return { ...evidence, data };
}
