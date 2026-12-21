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
type Claim = 'pass' | 'fail' | 'skipped' | 'fixed' | 'resolved' | 'open';

/** Said of a finding that is no longer reported. Read as "resolved", and not as a negation. */
const NO_LONGER = /\bno longer (?:flagged|reported)\b/gi;

/**
 * Words that state an outcome. Deliberately few and plain: this is a narrow rule for the
 * statements that matter most, not an attempt to understand prose.
 */
const CLAIM_WORDS: Array<[RegExp, Claim]> = [
  [/\bpass(?:es|ed|ing)?\b/i, 'pass'],
  [/\bfail(?:s|ed|ing)?\b/i, 'fail'],
  [/\bskipped\b/i, 'skipped'],
  [/\bfixed\b/i, 'fixed'],
  [/\bresolved\b|\bno longer (?:flagged|reported)\b/i, 'resolved'],
  [/\b(?:still open|reopened|remains open|remain open|is open|are open)\b/i, 'open'],
];
/** A sentence with any of these is not read as a plain claim either way. */
const NEGATION = /\b(?:not|no|never|neither|nor|without|cannot|nothing|none)\b|n't\b|\bunless\b|\bif\b/i;
/** Sentences, and lines (list items, headers) on their own. */
const SENTENCE_BREAK = /(?<=[.!?])\s+|\n+/;
const PARAGRAPH_BREAK = /\n[ \t]*\n+/;
/** Parts of a sentence that can state outcomes of different things: "A failed but B passed". */
const CLAUSE_BREAK = /\s*;\s*|,?\s+(?:but|while|whereas)\s+|,\s+and\s+/i;
const LIST_ITEM = /^\s*(?:[-*\u2022]|\d+[.)])\s+/;
/** "Both passed", "all checks failed": a statement about every check of a run. */
const EVERY = /\b(?:all|both|every|each)\b/i;
/** Words of a check's title or id that do not tell checks apart. */
const COMMON_WORDS = new Set(['is', 'in', 'of', 'out', 'not', 'the', 'a', 'stays', 'user', 'check', 'checks', 'review']);

/**
 * What each finding status supports. `verified_fixed` is a lab check that now passes where it
 * failed: the finding is fixed, resolved, and its check passed. `no_longer_flagged` is a source
 * suspicion that the source review no longer reports. That is weaker than a verified fix, so it
 * supports "resolved" and "no longer flagged", but not "fixed" or "passed".
 */
const STATUS_SUPPORTS: Record<string, readonly Claim[]> = {
  verified_fixed: ['fixed', 'resolved', 'pass'],
  no_longer_flagged: ['resolved'],
  open: ['open', 'fail'],
};

/** The records sent to the model with this question: the only ones an answer can rest on. */
export interface SuppliedRecords {
  reports: RunReport[];
  findings: Array<{ id: string; status: string; resolvedRunId: string | null }>;
}

export interface ClaimCheck {
  /** Statements about an outcome that the records they cite show otherwise. */
  contradicted: number;
  /** Statements about an outcome that cite no record sent with this question, or none that settles it. */
  unverified: number;
}

type Verdict = 'supports' | 'contradicts' | 'unknown';

function stem(word: string): string {
  return word.replace(/(?:ging|ged|ing|ed|s)$/, (end, offset: number) => (offset >= 3 ? '' : end));
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0);
}

/**
 * Checks each statement of a verdict (passed, failed, skipped) or a resolution (fixed, resolved,
 * no longer flagged, still open) against the records it cites, among those sent with the question.
 *
 * - Citations: a sentence's own ids; for a sentence or list item without any, the ids of the
 *   last sentence before it in the same paragraph (or of the header line ending with ":" just
 *   before a list). Carried citations can support a claim but never contradict it: the
 *   sentence may be about something else, so a mismatch only makes the claim unverified.
 * - Questions are not claims, but their ids are carried to the answer that follows.
 * - A sentence is split into clauses ("A failed but B passed"); each clause is read alone.
 * - A finding supports what its status supports (STATUS_SUPPORTS). When a statement cites a
 *   finding, the findings decide whether it is fixed, resolved or open.
 * - A run supports "fixed" or "resolved" when a supplied finding with a status that supports
 *   the claim was resolved in it.
 * - A run supports a verdict through the checks the clause names: by exact title or id, else by
 *   the distinctive words of a check's title or id ("the cookie check"). With no check named, a
 *   run whose checks all had one outcome supports that outcome; a run with mixed outcomes
 *   settles nothing, unless the clause speaks of every check ("both passed"), which it then
 *   contradicts. A failed run supports "failed".
 *
 * A claim is contradicted when its own citations include a record that contradicts it and none
 * that supports it, and unverified when nothing cited settles it. Negated or conditional
 * sentences are not read as claims.
 */
export function checkOutcomeClaims(text: string, supplied: SuppliedRecords): ClaimCheck {
  const runs = new Map(supplied.reports.map((r) => [r.run.id, r]));
  const findings = new Map(supplied.findings.map((f) => [f.id, f]));
  const result: ClaimCheck = { contradicted: 0, unverified: 0 };

  const runVerdict = (report: RunReport, claim: Claim, clause: string): Verdict => {
    if (claim === 'fixed' || claim === 'resolved') {
      const resolved = supplied.findings.filter((f) => f.resolvedRunId === report.run.id);
      return resolved.some((f) => STATUS_SUPPORTS[f.status]?.includes(claim)) ? 'supports' : 'contradicts';
    }
    if (claim === 'open') return 'unknown';
    if (claim === 'fail' && report.run.state === 'failed') return 'supports';
    const lower = clause.toLowerCase();
    const exact = report.checks.filter((c) => lower.includes(c.checkId.toLowerCase()) || lower.includes(catalogTitle(c.checkId).toLowerCase()));
    let named = exact;
    if (named.length === 0) {
      const said = new Set(wordsOf(clause).map(stem));
      named = report.checks.filter((c) => wordsOf(`${c.checkId} ${catalogTitle(c.checkId)}`).some((w) => !COMMON_WORDS.has(w) && said.has(stem(w))));
    }
    const outcomes = new Set<string>((named.length > 0 ? named : report.checks).map((c) => c.outcome));
    if (report.run.state === 'failed') return 'contradicts'; // and the claim is not "failed"
    if (outcomes.size === 0) return 'unknown';
    if (outcomes.size === 1) return outcomes.has(claim) ? 'supports' : 'contradicts';
    // Checks with different outcomes: one outcome cannot be said of them all.
    return named.length === 0 && EVERY.test(clause) ? 'contradicts' : 'unknown';
  };

  const findingVerdict = (finding: SuppliedRecords['findings'][number], claim: Claim): Verdict => {
    if (claim === 'skipped') return 'unknown';
    return STATUS_SUPPORTS[finding.status]?.includes(claim) ? 'supports' : 'contradicts';
  };

  const judge = (clause: string, ids: string[], carried: boolean) => {
    const claims = CLAIM_WORDS.filter(([pattern]) => pattern.test(clause)).map(([, claim]) => claim);
    if (claims.length === 0 || NEGATION.test(clause.replace(NO_LONGER, ''))) return;
    const citedRuns = ids.map((id) => runs.get(id)).filter((r): r is RunReport => r !== undefined);
    const citedFindings = ids.map((id) => findings.get(id)).filter((f): f is SuppliedRecords['findings'][number] => f !== undefined);
    for (const claim of claims) {
      const resolution = claim === 'fixed' || claim === 'resolved' || claim === 'open';
      const verdicts: Verdict[] = citedFindings.map((f) => findingVerdict(f, claim));
      if (!(resolution && citedFindings.length > 0)) verdicts.push(...citedRuns.map((r) => runVerdict(r, claim, clause)));
      if (verdicts.includes('supports')) continue;
      if (verdicts.includes('contradicts') && !carried) result.contradicted += 1;
      else result.unverified += 1;
    }
  };

  let carryIntoList: string[] = [];
  for (const paragraph of text.split(PARAGRAPH_BREAK)) {
    const lines = paragraph.split('\n').filter((l) => l.trim() !== '');
    const isList = lines.length > 0 && lines.every((l) => LIST_ITEM.test(l));
    let context: string[] = isList ? carryIntoList : [];
    let last = '';
    for (const sentence of paragraph.split(SENTENCE_BREAK)) {
      if (!sentence.trim()) continue;
      last = sentence;
      const own = idsIn(sentence);
      if (own.length > 0) context = own;
      if (sentence.trim().endsWith('?')) continue; // a question is not a claim
      for (const clause of sentence.split(CLAUSE_BREAK)) {
        const clauseIds = idsIn(clause);
        if (clauseIds.length > 0) judge(clause, clauseIds, false);
        else if (own.length > 0) judge(clause, own, false);
        else judge(clause, context, true);
      }
    }
    carryIntoList = last.trim().endsWith(':') ? context : [];
  }
  return result;
}

/** The note markUnverified adds, so it can be left out where the reply is reused. */
const UNVERIFIED_NOTE = /\n*\(Not checked against the records: \d+ statement\(s\) about a verdict or a resolution cite no record sent with this question\.\)$/;

/** The reply as the model or agent wrote it, without the note markUnverified added for the reader. */
export function withoutUnverifiedNote(content: string): string {
  return content.replace(UNVERIFIED_NOTE, '');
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
