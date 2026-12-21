import { catalogTitle } from '../checks/catalog.ts';
import type { Store } from '../core/ports.ts';
import type { Citation, RunReport } from '../core/types.ts';

/** A run or finding id standing on its own: not glued to other word characters on either side. */
const ID_SOURCE = String.raw`(?<![A-Za-z0-9_])(?:run|fnd)_[0-9a-z]{8,40}(?![A-Za-z0-9_])`;
/** An id, optionally wrapped in square brackets (with one optional space or tab before the bracket). */
const ID_WITH_BRACKETS = new RegExp(String.raw`([ \t]?\[)?(${ID_SOURCE})(\])?`, 'g');
const ID_IN_TEXT = new RegExp(ID_SOURCE, 'g');
const TRAILING_WORD = /[A-Za-z0-9_]+$/;
const WORD_CHAR = /[A-Za-z0-9_]/;
const ELLIPSIS = '...';
export const MAX_REPLY_CHARS = 8000;

function isValid(store: Store, userId: string, projectId: string, id: string): boolean {
  if (id.startsWith('run_')) return store.getRun(userId, id)?.projectId === projectId;
  return store.getFinding(userId, id)?.finding.projectId === projectId;
}

/**
 * Clips to at most `max` characters (ellipsis included). When the cut falls inside a word,
 * the partial word is dropped too, so a cut-off id can never be left at the end.
 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = Math.max(0, max - ELLIPSIS.length);
  let head = text.slice(0, cut);
  if (WORD_CHAR.test(text.charAt(cut)) && WORD_CHAR.test(head.charAt(head.length - 1))) head = head.replace(TRAILING_WORD, '');
  return `${head.trimEnd()}${ELLIPSIS}`;
}

function idsIn(text: string): string[] {
  return [...new Set(text.match(ID_IN_TEXT) ?? [])];
}

/**
 * Keeps only references to this user's records in this project. Others are removed from
 * the text and counted in a closing note. The reply is clipped to MAX_REPLY_CHARS first,
 * and `citations` lists only the valid ids that remain in the stored text.
 */
export function checkModelCitations(store: Store, userId: string, projectId: string, reply: string): { content: string; citations: Citation[] } {
  const clipped = clip(reply.trim(), MAX_REPLY_CHARS);

  const validity = new Map<string, boolean>();
  for (const id of idsIn(clipped)) validity.set(id, isValid(store, userId, projectId, id));
  let removed = 0;
  for (const ok of validity.values()) if (!ok) removed += 1;

  let content = clipped;
  if (removed > 0) {
    content = clipped
      .replace(ID_WITH_BRACKETS, (match: string, open: string | undefined, id: string, close: string | undefined) => {
        if (validity.get(id) !== false) return match;
        return open && close ? '' : `${open ?? ''}${close ?? ''}`;
      })
      .trim();
  }

  const note = removed > 0 ? `(${removed} reference(s) removed: not found in this project's records.)` : '';
  const room = MAX_REPLY_CHARS - (note ? note.length + 2 : 0);
  content = clip(content, room);
  if (note) content = content ? `${content}\n\n${note}` : note;

  const citations: Citation[] = idsIn(content)
    .filter((id) => validity.get(id) === true)
    .map((id) => ({ type: id.startsWith('run_') ? 'run' : 'finding', id }));
  return { content, citations };
}

// ---------------------------------------------------------------------------------------
// Claims about outcomes
// ---------------------------------------------------------------------------------------

/** What a reply sentence can claim about a verdict or a resolution. */
type Claim = 'pass' | 'fail' | 'skipped' | 'resolved' | 'open';

/**
 * Words that state an outcome. Deliberately few and plain: this is a narrow rule for the
 * statements that matter most, not an attempt to understand prose.
 */
const CLAIM_WORDS: Array<[RegExp, Claim]> = [
  [/\bpass(?:es|ed|ing)?\b/i, 'pass'],
  [/\bfail(?:s|ed|ing)?\b/i, 'fail'],
  [/\bskipped\b/i, 'skipped'],
  [/\b(?:fixed|resolved)\b/i, 'resolved'],
  [/\b(?:still open|reopened|remains open|remain open|is open|are open)\b/i, 'open'],
];
/** A sentence with any of these is not read as a plain claim either way. */
const NEGATION = /\b(?:not|no|never|neither|nor|without|cannot)\b|n't\b|\bunless\b|\bif\b/i;
const SENTENCE_BREAK = /(?<=[.!?])\s+|\n+/;

/** The records sent to the model with this question: the only ones an answer can rest on. */
export interface SuppliedRecords {
  reports: RunReport[];
  findings: Array<{ id: string; status: string; resolvedRunId: string | null }>;
}

export interface ClaimCheck {
  /** Statements about an outcome that the records they cite show otherwise. */
  contradicted: number;
  /** Statements about an outcome that cite no record sent with this question. */
  unverified: number;
}

/**
 * Checks each sentence that states a verdict (passed, failed, skipped) or a resolution (fixed,
 * resolved, still open) against the records it cites, among those sent with the question.
 * A run supports a verdict when one of its checks has that outcome (only the checks the
 * sentence names, when it names any by title or id); a failed run also supports "failed". A
 * finding supports "fixed" or "resolved" when it is resolved, "open" and "failed" when it is
 * open, and "passed" when it is resolved; a run supports "fixed" when a supplied finding was
 * resolved in it. A claim is contradicted when it cites records and none of them supports it,
 * and unverified when it cites none that were sent. Negated or conditional sentences are not
 * read as claims.
 */
export function checkOutcomeClaims(text: string, supplied: SuppliedRecords): ClaimCheck {
  const runs = new Map(supplied.reports.map((r) => [r.run.id, r]));
  const findings = new Map(supplied.findings.map((f) => [f.id, f]));
  const resolvingRuns = new Set(supplied.findings.map((f) => f.resolvedRunId).filter((id): id is string => id !== null));
  const result: ClaimCheck = { contradicted: 0, unverified: 0 };

  for (const sentence of text.split(SENTENCE_BREAK)) {
    const claims = CLAIM_WORDS.filter(([pattern]) => pattern.test(sentence)).map(([, claim]) => claim);
    if (claims.length === 0 || NEGATION.test(sentence)) continue;
    const ids = idsIn(sentence);
    const citedRuns = ids.map((id) => runs.get(id)).filter((r): r is RunReport => r !== undefined);
    const citedFindings = ids.map((id) => findings.get(id)).filter((f): f is SuppliedRecords['findings'][number] => f !== undefined);
    const lower = sentence.toLowerCase();

    const outcomesOf = (report: RunReport): Set<string> => {
      const named = report.checks.filter((c) => lower.includes(c.checkId.toLowerCase()) || lower.includes(catalogTitle(c.checkId).toLowerCase()));
      const outcomes = new Set<string>((named.length > 0 ? named : report.checks).map((c) => c.outcome));
      if (report.run.state === 'failed') outcomes.add('fail');
      return outcomes;
    };

    for (const claim of claims) {
      let relevant = 0;
      let supported = false;
      if (claim === 'pass' || claim === 'fail' || claim === 'skipped') {
        for (const report of citedRuns) {
          relevant += 1;
          if (outcomesOf(report).has(claim)) supported = true;
        }
        if (claim !== 'skipped') {
          for (const finding of citedFindings) {
            relevant += 1;
            if (finding.status === (claim === 'pass' ? 'resolved' : 'open')) supported = true;
          }
        }
      } else {
        for (const finding of citedFindings) {
          relevant += 1;
          if (finding.status === claim) supported = true;
        }
        if (claim === 'resolved') {
          for (const report of citedRuns) {
            relevant += 1;
            if (resolvingRuns.has(report.run.id)) supported = true;
          }
        }
      }
      if (relevant === 0) result.unverified += 1;
      else if (!supported) result.contradicted += 1;
    }
  }
  return result;
}

/**
 * Adds a plain closing line when statements about an outcome could not be checked against the
 * records, keeping the whole reply within MAX_REPLY_CHARS. Citations to ids cut off by the
 * clip are dropped.
 */
export function markUnverified(checked: { content: string; citations: Citation[] }, unverified: number): { content: string; citations: Citation[] } {
  if (unverified === 0) return checked;
  const note = `(Not checked against the records: ${unverified} statement(s) about a verdict or a resolution cite no record sent with this question.)`;
  const body = clip(checked.content, MAX_REPLY_CHARS - note.length - 2);
  const content = body ? `${body}\n\n${note}` : note;
  const kept = new Set(idsIn(content));
  return { content, citations: checked.citations.filter((c) => kept.has(c.id)) };
}
