import { CHECK_CATALOG, catalogTitle } from '../checks/catalog.ts';
import type { Store } from '../core/ports.ts';
import type { Citation, RunReport } from '../core/types.ts';
import {
  ABOUT_SOMETHING_ELSE,
  ADVICE,
  BESIDE_CONTRADICTED,
  BAD_MARK,
  BY_DOING,
  CLAIM_OR_LABEL,
  CLAIM_WORDS,
  COUNT_AFTER,
  COUNT_BEFORE,
  ELIDED_NOT,
  FIX_WORKS_TOKEN,
  GOOD_MARK,
  LABEL_WORDS,
  MENDED,
  NOT_YET,
  OTHER_TIME,
  OVER,
  PREDICATE,
  PRESENT_BEFORE,
  SECURE_TOKEN,
  STANDS_ALONE,
  TROUBLED_TOKEN,
  WELL_TOKEN,
  NEUTRAL_WORDS,
  neutralInTitle,
} from './claim-words.ts';
import { eitherWay, shownOutcome } from './shown.ts';
import { createVerifier, everResolved } from './verified.ts';
import type { VerifiableFinding, Verified } from './verified.ts';
import { isLegacyInputPass, legacyInputSatisfiedWarning, legacyInputWarning, legacyInputWarnings } from './legacy-input.ts';
import { hasUnconfirmedSession, SESSION_WARNING } from './weak-result.ts';

/** A run or finding id standing on its own: not glued to other word characters on either side. */
const ID_SOURCE = String.raw`(?<![A-Za-z0-9_])(?:run|fnd)_[0-9a-z]{8,40}(?![A-Za-z0-9_])`;
/** An id, optionally wrapped in square brackets (with one optional space or tab before the bracket). */
const ID_WITH_BRACKETS = new RegExp(String.raw`([ \t]?\[)?(${ID_SOURCE})(\])?`, 'g');
const ID_IN_TEXT = new RegExp(ID_SOURCE, 'g');
const TRAILING_WORD = /[A-Za-z0-9_]+$/;
const WORD_CHAR = /[A-Za-z0-9_]/;
const ELLIPSIS = '...';
export const MAX_REPLY_CHARS = 8000;

/** The project of the user's run or finding with this id. Null when there is none, or it is someone else's. */
export function projectOfRecord(store: Store, userId: string, id: string): string | null {
  if (id.startsWith('run_')) return store.getRun(userId, id)?.projectId ?? null;
  return store.getFinding(userId, id)?.finding.projectId ?? null;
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
 * Keeps only references to this user's records in this project (or, given a set, in these
 * projects). Others are removed from the text and counted in a closing note, which calls the
 * records `recordsName`. The reply is clipped to MAX_REPLY_CHARS first, and `citations` lists
 * only the valid ids that remain in the stored text.
 */
export function checkModelCitations(
  store: Store,
  userId: string,
  projects: string | ReadonlySet<string>,
  reply: string,
  recordsName = "this project's records",
): { content: string; citations: Citation[] } {
  const allowed = typeof projects === 'string' ? new Set([projects]) : projects;
  const clipped = clip(reply.trim(), MAX_REPLY_CHARS);

  const validity = new Map<string, boolean>();
  for (const id of idsIn(clipped)) {
    const projectId = projectOfRecord(store, userId, id);
    validity.set(id, projectId !== null && allowed.has(projectId));
  }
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

  const note = removed > 0 ? `(${removed} reference(s) removed: not found in ${recordsName}.)` : '';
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
type Claim =
  | 'pass'
  | 'fail'
  | 'skipped'
  | 'flagged'
  | 'nothing_flagged'
  | 'fixed'
  | 'resolved'
  | 'open'
  /** "Clean", "successful", "no issues"; and the opposite, "broke", "found a problem", "still present". */
  | 'good'
  | 'bad'
  /** "Safe", "secure": no record here can show it, but a failed check shows otherwise. */
  | 'secure'
  /** "Opened in", "first seen in"; "last seen in". */
  | 'opened'
  | 'last_seen';

/** One claim in a clause: what it says, whether it says the opposite ("did not pass"), and where. */
interface ClaimAt {
  claim: Claim;
  negated: boolean;
  /** Said of every check: "both passed", "nothing failed". */
  every: boolean;
  at: number;
  /** It may be about another moment or another thing than its records show: they can support it, not contradict it. */
  doubtful?: boolean;
  /** Not a statement of what is so: advice, a plan, a count of checks. Never checked, never contradicted. */
  unread?: boolean;
}

const CLAIM_TOKEN = new RegExp(CLAIM_OR_LABEL, 'giu');
/** Whether a piece of text may state an outcome at all: used to decide where a sentence splits. */
const MAY_CLAIM = new RegExp(CLAIM_WORDS, 'i');
/** The words that make "no issues ..." about something done to issues. */
const FIRST_CLAIM = /\b(?:fixed|resolved|closed|addressed|solved|patched|corrected|mitigated|repaired|reopened|open|skipped)\b/;
/** A status as the records spell it, or an underscore that is only emphasis ("_passed_"). */
const RECORD_SPELLING = /\b(?:verified_fixed|no_longer_flagged|nothing_flagged)\b|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/gi;
/** Simple negations read as the opposite claim: "did not pass", "hasn't been fixed", "no longer fails", "stopped passing". */
const NEGATED_BEFORE = /(?:\b(?:not|never|no longer|stopped)|n't)\s+(?:(?:yet|been|be|being|ever|verified|really|actually|have|has|had|still|was|were|is|are)\s+)*$/i;
/** "Nothing failed", "none of the checks passed", "neither check failed": the opposite claim, of every check. */
const NONE_BEFORE =
  /\b(?:nothing|(?:none|neither)(?:\s+of\s+(?:the|its|these|those|them|both|all|their))?(?:\s+[a-z-]+)?|no\s+(?:[a-z-]+\s+)?(?:checks?|assertions?|tests?))\s+(?:(?:has|have|had|was|were|did|does|do|ever|yet|been|is|are)\s+)*$/i;
/** What makes "open" a claim: "is open", "still open", "is not open", "isn't open". */
const OPEN_BEFORE = /(?:\b(?:is|are|was|were|remains?|remained|stays?|stayed|still)|n't)\s+(?:(?:still|not|no longer|never|yet|currently|now)\s+)*$/i;
/** "[fnd_...]: open", "| open |", "(open)": a status given as a label. Ids are masked with x's here. */
const OPEN_LABEL_BEFORE = /x\W*(?:[:|(=\u2013\u2014]|\s-)\W*$/i;
const OPEN_LABEL_AFTER = /^\W*$|^\s*[|)]/;
/** "Patched: [fnd_...]": a label before the record. */
const LEADING_LABEL_BEFORE = /^\W*$/;
const LEADING_LABEL_AFTER = /^[*_`]*\s*:\W*x{8,}/i;
/** "Open finding [fnd_...]", "open findings: [fnd_...]". */
const OPEN_FINDING_AFTER = /^\s+(?:findings?|issues?|problems?)\b(?:\s+(?:is|are))?[\s:([`*]*(?=fnd_)/i;
/** What makes "closed" a claim: a finding (not a connection) that "is closed", "has been closed", "was not closed". */
const CLOSABLE = /fnd_|^(?!.*\brun_).*\bit\b|\b(?:findings?|issues?|problems?|bugs?|suspicions?)\b/i;
const CLOSED_BEFORE = /(?:\b(?:is|are|was|were|has|have|had|remains?|stays?|got)|n't)\s+(?:(?:still|not|no longer|never|yet|currently|now|already|been|since|[a-z]+ly)\s+){0,6}$/i;
/** "Was open": what a finding was, which its present status does not deny. */
const PAST = /\b(?:was|were|remained|stayed)\b/i;
/** The same sentence says it came back: "was fixed in [run] and reopened in [run]". */
const CAME_BACK = /\b(?:reopened|regressed|came back|returned)\b/i;
/** What makes "succeeded" a verdict: a check did ("the check has succeeded"), not a request or a sign-in. */
const SUCCEEDED_BEFORE = /\bchecks?\s+(?:(?:all|both|has|have|had|did|does|do|not|never|didn't|doesn't|don't|also|now)\s+)*$/i;
/** "[run_...] succeeded", "the run has succeeded". */
const RUN_BEFORE = /(?:\brun|\brun_[0-9a-z]+\W*)\s*(?:(?:has|have|had|did|does|do|not|never|didn't|also|now)\s+)*$/i;
const NEGATIVE = /\b(?:not|never|no longer)\b|n't/i;
/** "Was not fixed until [run]" says it was fixed then: a negation this reading would get backwards. */
const UNTIL = /\b(?:until|till|before)\b/i;
/** Any negation or condition left after the ones read above: the claims beside it cannot be read. */
const NEGATION = /\b(?:not|no|never|neither|nor|without|cannot|nothing|none)\b|n't\b|\bunless\b|\bif\b/i;
/** An answer word opening a clause ("No, it is still open."): it answers a question, it negates nothing. */
const ANSWER_WORD = /^\s*(?:yes|no|nope|partly|partially)\s*[,.:;!-]/i;
/** The word that opens an answer to a yes-or-no question. */
export const OPENING_ANSWER = /^\W*(yes|yep|yeah|correct|no|nope)\b/i;
/** A whole "yes" or "no" to the question before it, or "Yes it is". */
const YES_NO = new RegExp(`${OPENING_ANSWER.source}(?:\\s*(?:[,.:;!-]|$)|\\s+(?:it|that|this|they|both)\\s+(?:is|are|was|were|has|have|did|does|do)\\W*$)`, 'i');
/** Questions a "yes" to which states no outcome: "Can it be fixed?", "How was it fixed?". */
const NOT_ABOUT_STATE = /\b(?:can|could|should|would|will|may|might|must|how|why|what|which|when|who|if)\b/i;
/** A clause that repeats the claim before it about something else: "the input check did too", "and so did X". */
const ELIDED_END = /\b(?:too|as well|likewise)\W*$/i;
const ELIDED_START = /^\W*(?:(?:and|but)\s+)?(?:so|as|nor|neither)\s+(?:did|does|do|was|were|is|are|has|have|had)\b/i;
/** Sentences, and lines (list items, headers) on their own. Whitespace is collapsed before this is used. */
const SENTENCE_BREAK = /(?<=[.!?][*_"')\]]{0,3}) |\n/;
/** A blank line, a rule, or the line under a table's header: nothing is said in it. */
const NO_WORDS = /^[\s|:*_#>-]*$/;
const QUESTION = /\?[*_"')\]]{0,3}\s*$/;
/** The address of a repository, whose name the personal agent's reader has replaced. */
const NAMED_ADDRESS = /https?:\/\/[\w.-]+\/x{2,}(?![\w/])/g;
/** Everything a statement may hold besides words. A mark such as a tick says something, so it is not here. */
const PLAIN_MARKS = /^[\s\w.,;:!?'"()[\]{}<>/|*`#&\-\u2013\u2014\u2022\u201c\u201d\u2018\u2026\ufe0f]*$/;
/** Claims read from loose words. Without any record cited they are left alone. */
const SOFT_CLAIMS: ReadonlySet<Claim> = new Set<Claim>(['good', 'bad', 'secure', 'flagged', 'opened', 'last_seen']);
/** "Ran", "completed": shown by the run itself. */
const RAN = new Set(['ran', 'completed', 'finished']);
/**
 * Where a sentence can split into clauses that state outcomes of different things. ";" and the
 * contrast words always split after a clause that states an outcome; ",", "and" and a dash only
 * where the next part says something of its own ("the cookie check passed and the input check
 * failed"), so "Both A and B were fixed" stays one claim about A and B.
 */
const CLAUSE_SPLIT = /(\s*;\s*|,?\s+(?:but|while|whereas|although|though|because)\s+|,?\s*\bhowever\b,?\s*|,\s+and\s+|,\s+|\s+and\s+|\s+[-\u2013\u2014]\s+)/i;
const SOFT_SPLIT = /^,?\s*(?:and|[-\u2013\u2014])?\s*$/i;
/** The flag called Secure, and a flag that is missing: names here, not states. */
const FLAG_NAME = /\b(?:missing )?(?:secure|httponly|samesite)(?: and (?:secure|httponly|samesite))? (?:cookie )?(?:flags?|attributes?|settings?|values?)\b|\bmissing (?=httponly|samesite|flag|attribute)/g;
const LIST_ITEM = /^\s*(?:[-*\u2022]|\d+[.)])\s+/;
/** "Both passed", "all checks failed": a statement about every check of a run. */
const EVERY = /\b(?:all|both|every|each)\b/i;
/** A run cited after these is what the claim is compared with, not what it is about. */
const COMPARED_BEFORE = /\bunlike\b[^,;.[\]]*[[(`*]*$|\b(?:compared (?:with|to)|than|unlike|versus|vs\.?|relative to|against)\s+(?:(?:the|run|commit|review|earlier|previous|older|first|last)\s+)*[[(`*]*$/i;
const UNLIKE_BEFORE = /\bunlike\b[^,;.[\]]*[[(`*]*$/i;
/** "(see also [run_...])" */
const SEE_BEFORE = /\bsee\s+(?:(?:also|the|run|finding)\s+)*[[(`*]*$/i;
/** "From [run] to [run]", "from [run] on": the claim covers both ends, and all that lies between. */
const RANGE_AFTER = /^[^\w]*(?:to|until|till|through|up to|on|onwards?)\b/i;
/** The words of a range, beside which its claim is still certain: "passed in every run from". */
const RANGE_WORDS = new Set(['from', 'to', 'until', 'till', 'through', 'every', 'each', 'all']);
const FROM_BEFORE = /\bfrom\s+(?:(?:the|run|commit|review|earlier|previous|older|first|last)\s+)*[[(`*]*$/i;
/** "Between [run] and [run]": what happened in between is true of neither. */
const BETWEEN = /\bbetween\b[^,;]*x{8,}\W+and\b/;
/** "See [run]", which is no part of the claim before it. */
const POINTER_START = /^(?:see|cf)\b/i;
/** "Since [run]": the claim is about the newest run, not the one named. */
const SINCE_BEFORE = /\bsince\s+(?:(?:the|run|commit|review)\s+)*[[(`*]*$/i;
/** Words of a check's title or id that do not tell checks apart. */
const COMMON_WORDS = new Set(['is', 'in', 'of', 'out', 'not', 'the', 'a', 'stays', 'user', 'check', 'checks', 'review', 'flags']);
/** Words of a finding's title that do not tell problems apart. */
const PROBLEM_COMMON = new Set([...COMMON_WORDS, 'app', 'js', 'ts', 'set', 'lack', 'lacks', 'without', 'with', 'and', 'to', 'for', 'on', 'by', 'from', 'finding', 'problem', 'issue']);
/** How much of the sentence after a bare "yes" or "no" is read for the records it cites. */
const MAX_NEXT_SENTENCE = 1000;
/** The part of a reply read for claims. A longer reply's rest counts as one unchecked statement. */
const MAX_CHECKED_CHARS = MAX_REPLY_CHARS * 2;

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
  verification_required: ['open'],
};

/** The records sent to the model with this question: the only ones an answer can rest on. */
export interface SuppliedRecords {
  /** Newest first. */
  reports: RunReport[];
  /** `projectId` is needed only when the records are of more than one project. */
  findings: Array<VerifiableFinding & { projectId?: string; weakResolutions?: Array<{ runId: string; warning: string }> }>;
}

type SuppliedFinding = SuppliedRecords['findings'][number];

export interface ClaimCheck {
  /** Statements about an outcome that a record they cite shows otherwise. */
  contradicted: number;
  /** Statements about an outcome that cite no record sent with this question or none that settles it, and statements that cite a record but could not be read. */
  unverified: number;
}

/** One claim of a statement: how it was read, what was decided, and the records that decided it. */
export interface StatedClaim extends ClaimAt {
  result: 'checked' | 'contradicted' | 'unverified';
  /** Ids of the runs or findings the claim was held against. Empty when nothing cited could settle it. */
  restsOn: string[];
}

/** One clause of a reply, as `readStatements` read it. `from` and `to` are its place in the collapsed text. */
export interface Statement {
  from: number;
  to: number;
  claims: StatedClaim[];
  /**
   * It belongs to a reply that cites a record, and was not positively checked (verified.ts).
   */
  unread: boolean;
  /** Ids of the checks the clause names. */
  checks: string[];
  /** Ids cited for the clause, its own or carried over, without those it is only compared with. */
  cited: string[];
}

type Verdict = 'supports' | 'contradicts' | 'unknown';

/** A cited id, and whether the claim is about it, compared with it, or about the runs since it. */
interface Cited {
  id: string;
  at: number;
  /**
   * `compared` and `since` records are not held against the claim here, because they cannot
   * contradict it. A clause that cites one is never shown as checked: verified.ts does not read it.
   */
  role: 'about' | 'compared' | 'since';
  /** One end of a range of runs. */
  range?: boolean;
  /** Cited after "unlike": the claim says that it does not hold there. */
  unlike?: boolean;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
}

function opposite(v: Verdict): Verdict {
  return v === 'supports' ? 'contradicts' : v === 'contradicts' ? 'supports' : 'unknown';
}

function stem(word: string): string {
  return word.replace(/(?:ging|ged|ing|ed|s)$/, (end, offset: number) => (offset >= 3 ? '' : end));
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0);
}

/**
 * Whitespace runs collapsed (lines kept, blank lines kept as one), so every pattern below sees
 * short gaps. Collapsing twice changes nothing more.
 */
export function collapseSpace(text: string): string {
  return text
    .replace(/\u2019/g, "'")
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, (gap) => (gap.indexOf('\n') !== gap.lastIndexOf('\n') ? '\n\n' : '\n'));
}

/** Record spellings read as the words they stand for. Never changes the length, so places stay the same. */
function plainWords(text: string): string {
  return text.replace(RECORD_SPELLING, (found) => found.replace(/_/g, ' '));
}

function citedIn(text: string): Cited[] {
  const out: Cited[] = [];
  const pattern = new RegExp(ID_SOURCE, 'g');
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    const before = text.slice(Math.max(0, m.index - 80), m.index);
    out.push({ id: m[0], at: m.index, role: COMPARED_BEFORE.test(before) ? 'compared' : SINCE_BEFORE.test(before) ? 'since' : 'about', unlike: UNLIKE_BEFORE.test(before) });
  }
  for (const [i, x] of out.entries()) {
    const after = x.at + x.id.length;
    x.range = x.id.startsWith('run_') && FROM_BEFORE.test(text.slice(Math.max(0, x.at - 40), x.at)) && RANGE_AFTER.test(text.slice(after, after + 20));
    if (x.range && out[i + 1]) out[i + 1]!.role = 'about';
  }
  // "[fnd_...] from [run_...]", "(see also [run_...])": where something comes from, or more to
  // read, which cannot contradict the claim. Cited alone, it is what the statement is about.
  const aside = out.filter((x) => {
    const before = text.slice(Math.max(0, x.at - 40), x.at);
    return x.role === 'about' && (SEE_BEFORE.test(before) || (x.id.startsWith('run_') && !x.range && FROM_BEFORE.test(before)));
  });
  if (out.some((x) => x.role === 'about' && !aside.includes(x))) for (const x of aside) x.role = 'compared';
  return out;
}

/** Splits a sentence into clauses (see CLAUSE_SPLIT), each with its place in it. Linear: each piece is tested once. */
function clausesOf(sentence: string): Array<{ text: string; at: number; joinedBy: string }> {
  const parts = sentence.split(CLAUSE_SPLIT);
  const clauses: Array<{ text: string; at: number; joinedBy: string }> = [];
  let joinedBy = '';
  let current = parts[0] ?? '';
  let at = 0;
  let end = current.length;
  let currentClaims = MAY_CLAIM.test(plainWords(current));
  // A part after a claim that says something of its own must be read on its own, claim or not.
  const ownStatement = (piece: string) => PREDICATE.test(piece) || POINTER_START.test(piece) || ELIDED_START.test(piece) || ELIDED_END.test(piece);
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const delimiter = parts[i]!;
    const piece = parts[i + 1]!;
    const pieceClaims = MAY_CLAIM.test(plainWords(piece));
    const split = piece.trim() !== '' && (currentClaims ? !SOFT_SPLIT.test(delimiter) || pieceClaims || ownStatement(piece) : pieceClaims && PREDICATE.test(current));
    if (split) {
      clauses.push({ text: current, at, joinedBy });
      joinedBy = delimiter;
      current = piece;
      at = end + delimiter.length;
      currentClaims = pieceClaims;
    } else {
      current += delimiter + piece;
      currentClaims ||= pieceClaims;
    }
    end += delimiter.length + piece.length;
  }
  clauses.push({ text: current, at, joinedBy });
  return clauses;
}

/**
 * Checks each statement of a verdict (passed, failed, skipped) or a resolution (fixed, resolved,
 * no longer flagged, still open), and their simple negations ("did not pass", "is not open
 * anymore", "no longer fails"), against the records it cites, among those sent with the question.
 *
 * Two readers share the work. This one looks for contradictions: loosely worded statements that
 * a cited record shows to be wrong. The one in verified.ts looks for the opposite, and strictly:
 * clauses it can read whole and that every record they cite supports. What neither can decide is
 * unverified. So a statement this reader finds supported is still unverified when verified.ts
 * does not read it, and no word list here decides what is shown without the note.
 *
 * In a reply that cites a record, every sentence must be verified, whether it cites one itself
 * or not: pointers, questions, headings and bare citations are not, and each counts as
 * unverified. "The app is bulletproof. See [run]." would otherwise pass for checked. In a reply
 * that cites none, only the statements of an outcome count.
 *
 * How contradictions are found:

 * - Citations: a clause's own ids; for a clause without any, its sentence's; for a sentence or
 *   list item without any, the ids of the last sentence before it in the same paragraph (or of
 *   the header line ending with ":" just before a list). Carried citations can support a claim
 *   but never contradict it: the sentence may be about something else, so a mismatch only makes
 *   the claim unverified. A run cited after "compared with", "than" or "unlike" is not what the
 *   claim is about; a claim "since" a run is about the newest run sent. "From [run] to [run]"
 *   claims the outcome for both.
 * - Questions are not claims, but their ids are carried to the answer that follows. A bare
 *   "yes" or "no" states what was asked, by the reply itself or by the user (`question`).
 * - A cited record that was not sent with the question settles nothing: the claim is then
 *   unverified even when the other records it cites support it.
 * - A sentence is split into clauses (CLAUSE_SPLIT); each is read alone. A clause that only
 *   repeats the claim before it ("the logging finding was too") carries that claim onto its
 *   own records. Within a clause with several claims, each id belongs to the nearest one.
 * - A finding supports what its status supports (STATUS_SUPPORTS). For "fixed" or "resolved"
 *   with a run cited too, the finding must have been resolved in that run. A finding of
 *   another check than the one the clause names supports nothing.
 * - A finding that its owner marked as not a problem is unresolved, and yet not counted as open:
 *   "still open" or "not open any more" by itself is unverified. The mark is no fix either, so
 *   "fixed" and "resolved" stay contradicted.
 * - A run cited alone supports "fixed" or "resolved" when a finding resolved in it, with a status
 *   that supports the claim, matches the problem the clause names (or, when it names none, the
 *   finding cited just before). A run that resolved no such finding contradicts it.
 * - A run supports a verdict through the checks the clause names: by exact title or id, else by
 *   the distinctive words of a check's title or id ("the cookie check"); else the checks of the
 *   findings the clause cites; else those of the clause before. With none, a run whose checks
 *   all had one outcome supports that outcome; a run with mixed outcomes settles nothing,
 *   unless the clause speaks of every check ("both passed"), which it then contradicts.
 * - A contradiction must be certain. Where a clause has several claims and several records and
 *   it cannot be told which belongs to which, or where it speaks of another time, of advice or
 *   of a count, the claim is unverified at most.
 *
 * Linear in the length of the text; past MAX_CHECKED_CHARS the rest counts as one unverified
 * statement if the reply cites a record or the rest may state an outcome.
 */
export function checkOutcomeClaims(text: string, supplied: SuppliedRecords, question = ''): ClaimCheck {
  const result: ClaimCheck = { contradicted: 0, unverified: 0 };
  for (const s of readStatements(text, supplied, question)) {
    const contradicted = s.claims.filter((c) => c.result === 'contradicted').length;
    const unverified = s.claims.filter((c) => c.result === 'unverified').length;
    result.contradicted += contradicted;
    // A statement that is partly unread is one unchecked statement, however much of it is unread.
    result.unverified += unverified === 0 && s.unread && contradicted === 0 ? 1 : unverified;
  }
  return result;
}

/**
 * The reading behind `checkOutcomeClaims`, clause by clause: what each one claims, what was
 * decided and on which records. Clauses that claim nothing are listed too, and the questions of a
 * reply that cites a record.
 */
export function readStatements(text: string, supplied: SuppliedRecords, question = ''): Statement[] {
  const runs = new Map(supplied.reports.map((r) => [r.run.id, r]));
  const findings = new Map(supplied.findings.map((f) => [f.id, f]));
  const statements: Statement[] = [];

  // Per project: "since [run]" is about the newest run of that run's own project.
  const newest = new Map<string, RunReport>();
  for (const r of supplied.reports) {
    const known = newest.get(r.run.projectId);
    if (!known || r.run.createdAt > known.run.createdAt) newest.set(r.run.projectId, r);
  }
  const openIds = new Set(supplied.findings.filter((f) => (f.status === 'open' || f.status === 'verification_required') && !f.markedNotAProblem).map((f) => f.id));

  const checkIds = new Set<string>(CHECK_CATALOG.map((e) => e.ref.id));
  for (const r of supplied.reports) for (const c of r.checks) checkIds.add(c.checkId);
  // Names that may contain "not", "without" and the like: never read as a negation.
  const names = new Set<string>();
  for (const id of checkIds) names.add(id.toLowerCase()).add(catalogTitle(id).toLowerCase());
  for (const f of supplied.findings) if (f.title) names.add(f.title.toLowerCase());
  const nameList = [...names].filter((n) => n.length >= 4);
  const problemWords = new Map<string, Set<string>>();
  for (const f of supplied.findings) {
    const words = wordsOf(`${f.title ?? ''} ${f.check ?? ''} ${f.check ? catalogTitle(f.check) : ''}`).filter((w) => w.length > 1 && !PROBLEM_COMMON.has(w));
    problemWords.set(f.id, new Set(words.map(stem)));
  }

  const titleWords = new Set<string>();
  for (const name of names) for (const w of wordsOf(name)) if (neutralInTitle(w)) titleWords.add(w);
  const verifier = createVerifier(supplied.reports, supplied.findings);
  const allCompleted = (cited: Cited[]) => cited.some((x) => runs.has(x.id)) && cited.every((x) => !x.id.startsWith('run_') || runs.get(x.id)?.run.state === 'complete');

  /** Check ids the clause names: by exact title or id, else by distinctive words. */
  const namedChecks = (lower: string, said: Set<string>): Set<string> => {
    // Titles are taken out first, so that the words of one do not name another check. A clause with
    // a title and another check's name speaks of both: neither is the subject of the other's claim.
    const exact = [...checkIds].filter((id) => lower.includes(id.toLowerCase()) || lower.includes(catalogTitle(id).toLowerCase()));
    if (exact.length === 0) return new Set([...checkIds].filter((id) => wordsOf(`${id} ${catalogTitle(id)}`).some((w) => !COMMON_WORDS.has(w) && said.has(stem(w)))));
    let others = lower;
    for (const id of exact) others = others.replaceAll(id.toLowerCase(), ' ').replaceAll(catalogTitle(id).toLowerCase(), ' ');
    const left = new Set(wordsOf(others).map(stem));
    return new Set([...exact, ...[...checkIds].filter((id) => /\bchecks?\b/.test(others) && wordsOf(`${id} ${catalogTitle(id)}`).some((w) => !COMMON_WORDS.has(w) && left.has(stem(w))))]);
  };

  const runOutcome = (report: RunReport, c: ClaimAt, subject: Set<string> | null, historical = false): Verdict => {
    // A pass that proves nothing contradicts only what would be wrong of a check without a verdict too.
    const unconfirmed = new Set(report.checks.filter((check) => shownOutcome(check) === 'unconfirmed'));
    if (unconfirmed.size > 0) {
      const as = (outcome: 'pass' | 'skipped') => ({ ...report, checks: report.checks.map((check) => (unconfirmed.has(check) ? { ...check, outcome, observations: [] } : check)) });
      return eitherWay<Verdict>(runOutcome(as('pass'), c, subject, historical), runOutcome(as('skipped'), c, subject, historical), 'unknown');
    }
    let group = report.checks;
    if (subject && subject.size > 0) {
      group = report.checks.filter((check) => subject.has(check.checkId));
      // Only an assertion passes or fails: "the cookie check failed" is not about the source review.
      if (c.claim === 'pass' || c.claim === 'fail') group = group.filter((check) => check.kind === 'assertion');
      if (group.length === 0) return 'unknown';
    }
    // Historical legacy passes are not evidence of successful checks.
    if (group.some(isLegacyInputPass) && ((!c.negated && (c.claim === 'pass' || c.claim === 'good')) || (c.claim === 'fail' && c.negated && c.every))) {
      return historical && c.claim === 'pass' ? 'unknown' : 'contradicts';
    }
    if (c.claim === 'nothing_flagged') {
      // Only source reviews flag.
      group = group.filter((check) => check.kind === 'source_review');
      if (group.length === 0) return 'unknown';
    }
    if (c.claim === 'flagged') {
      group = group.filter((check) => check.kind === 'source_review');
      if (group.length === 0 || report.run.state === 'failed') return 'unknown';
      const flagged = group.filter((check) => check.outcome === 'flagged').length;
      if (c.negated) return flagged === 0 ? 'unknown' : flagged === group.length ? 'contradicts' : 'unknown';
      if (flagged === group.length || (flagged > 0 && !subject?.size)) return 'supports';
      return group.every((check) => check.outcome === 'nothing_flagged') ? 'contradicts' : 'unknown';
    }
    if (c.claim === 'good' || c.claim === 'bad' || c.claim === 'secure') {
      if (report.run.state !== 'complete' && report.run.state !== 'failed') return 'unknown';
      const wrong = group.filter((check) => check.outcome === 'fail' || check.outcome === 'flagged').length;
      const allWell = group.length > 0 && group.every((check) => check.outcome === 'pass' || check.outcome === 'nothing_flagged');
      // Of a named check, which can be several ("the cookie check"), only what holds of each is certain.
      const wentWrong = report.run.state === 'failed' || (subject?.size ? wrong > 0 && wrong === group.length : wrong > 0);
      const well: Verdict = wentWrong ? 'contradicts' : allWell && report.run.state === 'complete' ? 'supports' : 'unknown';
      if (c.claim === 'secure') return !c.negated && well === 'contradicts' ? 'contradicts' : 'unknown';
      return (c.claim === 'good') !== c.negated ? well : opposite(well);
    }
    if (report.run.state === 'failed') {
      if (c.claim === 'fail') return c.negated ? 'contradicts' : 'supports';
      if (c.claim === 'pass') return c.negated ? 'supports' : 'contradicts';
      return c.negated ? 'unknown' : 'contradicts';
    }
    const outcomes = new Set<string>(group.map((check) => check.outcome));
    if (outcomes.size === 0) return 'unknown';
    const said = outcomes.has(c.claim);
    if (!c.negated) {
      if (outcomes.size === 1 && said) return 'supports';
      // "Passed" is loosely said of a source review that flagged nothing, and "failed" of one that
      // flagged something. Neither is what the record says, and neither is certainly wrong.
      const loosely = c.claim === 'pass' ? ['pass', 'nothing_flagged'] : c.claim === 'fail' ? ['fail', 'flagged'] : [];
      if ([...outcomes].every((o) => loosely.includes(o))) return 'unknown';
      if (outcomes.size === 1) return 'contradicts';
      // Whichever of the named checks is meant ("the cookie check" can be two), none had this outcome.
      if (!said && subject && subject.size > 0) return 'contradicts';
      // Checks with different outcomes: one outcome cannot be said of them all.
      return c.every ? 'contradicts' : 'unknown';
    }
    if (!said) return 'supports';
    if (outcomes.size === 1) return 'contradicts';
    return c.every ? 'contradicts' : 'unknown';
  };

  /** What a finding's status says of "fine", "safe" or "still a problem". */
  const findingState = (f: SuppliedFinding, c: ClaimAt, inRuns: string[]): Verdict => {
    // "Not a problem" is what the owner says of it, and a check says otherwise.
    if (f.markedNotAProblem && c.claim !== 'secure') return 'unknown';
    const well: Verdict = f.status === 'open' ? 'contradicts' : f.status === 'verified_fixed' ? 'supports' : 'unknown';
    if (c.claim === 'secure') return !c.negated && well === 'contradicts' ? 'contradicts' : 'unknown';
    if ((c.claim === 'good') !== c.negated) return well;
    return findingResolution(f, { ...c, claim: 'open', negated: false }, inRuns);
  };

  const findingOutcome = (f: SuppliedFinding, c: ClaimAt): Verdict => {
    if (c.claim === 'skipped' || c.claim === 'nothing_flagged' || c.claim === 'flagged') return 'unknown';
    if (f.status === 'verification_required' && c.claim === 'fail') return 'unknown';
    const supports = STATUS_SUPPORTS[f.status]?.includes(c.claim) ?? false;
    if (!c.negated) return supports ? 'supports' : 'contradicts';
    // "Did not pass": an open finding's check still fails; a no-longer-flagged suspicion says nothing either way.
    const opposite: Claim = c.claim === 'pass' ? 'fail' : 'pass';
    if (STATUS_SUPPORTS[f.status]?.includes(opposite)) return 'supports';
    return supports ? 'contradicts' : 'unknown';
  };

  const findingResolution = (f: SuppliedFinding, c: ClaimAt, inRuns: string[]): Verdict => {
    const holds = STATUS_SUPPORTS[f.status]?.includes(c.claim) ?? false;
    if (c.claim === 'open') {
      // By the evidence it is, and nobody counts it as open. verified.ts reads whether both are said.
      if (f.markedNotAProblem) return 'unknown';
      if (f.status === 'verification_required' && inRuns.length > 0) return 'unknown';
      if (holds !== c.negated) return 'supports';
      if (c.negated || inRuns.length === 0) return 'contradicts';
      // "Open in [run]", said of a finding resolved in another run: it was, if that run saw it.
      if (inRuns.every((id) => id === f.firstRunId || id === f.lastSeenRunId)) return c.doubtful ? 'supports' : 'unknown';
      return f.resolvedRunId !== null && inRuns.includes(f.resolvedRunId) ? 'contradicts' : 'unknown';
    }
    const inRun = inRuns.length === 0 || (f.resolvedRunId !== null && inRuns.includes(f.resolvedRunId));
    // "Was fixed in [run]" and "has not been fixed" can be about what was so before it is what it
    // is now: a finding is opened again, and resolved by another run.
    const before = everResolved(f, inRuns) === true;
    if (!c.negated) return holds && inRun ? 'supports' : before && inRuns.length > 0 ? 'unknown' : 'contradicts';
    return holds && inRun ? 'contradicts' : before ? 'unknown' : 'supports';
  };

  /** A finding of another check cannot support a claim about the check named, unless its title shares the words. */
  const ofNamedCheck = (f: SuppliedFinding, subject: Set<string> | null, said: Set<string>): boolean =>
    !subject || subject.size === 0 || !f.check || subject.has(f.check) || [...problemWords.get(f.id)!].some((w) => said.has(w));

  const runResolution = (report: RunReport, c: ClaimAt, said: Set<string>, before: SuppliedFinding[]): Verdict => {
    // Findings of another project say nothing about what this run resolved.
    const ofProject = supplied.findings.filter((f) => f.projectId === undefined || f.projectId === report.run.projectId);
    const here = ofProject.filter((f) => f.resolvedRunId === report.run.id && STATUS_SUPPORTS[f.status]?.includes(c.claim));
    if (here.length === 0) return ofProject.some((f) => everResolved(f, [report.run.id])) ? 'unknown' : 'contradicts';
    const named = ofProject.filter((f) => [...problemWords.get(f.id)!].some((w) => said.has(w)));
    if (named.length > 0) return named.some((f) => here.includes(f)) ? 'supports' : 'unknown';
    // "Every finding was fixed in [run]": so must every finding sent be.
    if (c.every) return ofProject.every((f) => here.includes(f)) ? 'supports' : ofProject.some((f) => f.status === 'open' || f.status === 'verification_required') ? 'contradicts' : 'unknown';
    if (before.length > 0) return before.every((f) => here.includes(f)) ? 'supports' : 'unknown';
    return 'supports';
  };

  /** Reads a clause: its claims, whether a negation beside them is left unread, its cited ids and the words it says. */
  const read = (clause: string) => {
    const cited = citedIn(clause);
    const idMasked = clause.replace(new RegExp(ID_SOURCE, 'g'), (id) => 'x'.repeat(id.length));
    const lower = idMasked.toLowerCase();
    const masked = lower.split('');
    const mask = (from: number, to: number) => {
      for (let i = Math.max(0, from); i < to && i < masked.length; i++) masked[i] = 'x';
    };
    for (const name of nameList) for (let at = lower.indexOf(name); at !== -1; at = lower.indexOf(name, at + name.length)) mask(at, at + name.length);
    const answer = ANSWER_WORD.exec(lower);
    if (answer) mask(0, answer[0].length);
    const elidedStart = ELIDED_START.exec(lower);
    const cleaned = plainWords(masked.join(''));

    const claims: ClaimAt[] = [];
    // "1 open finding [fnd_...]" counts the records it lists.
    const ids = new Set(cited.map((x) => x.id)).size;
    const countsCited = new RegExp(`\\b${ids === 1 ? '(?:1|one)' : ids}\\s+$`, 'i');
    const onlyOnes = openIds.size === ids && cited.every((x) => openIds.has(x.id));
    const openHere = onlyOnes ? /\bonly\s+$/ : /(?!)/;
    const every = EVERY.test(lower);
    let noneOf = false;
    // Claims read from words that can also mean something else ("addressed", "done").
    const loose = new Set<ClaimAt>();
    const pattern = new RegExp(CLAIM_TOKEN.source, CLAIM_TOKEN.flags);
    for (let m = pattern.exec(cleaned); m !== null; m = pattern.exec(cleaned)) {
      const token = m[0];
      const end = m.index + token.length;
      const windowStart = Math.max(0, m.index - 60);
      const before = cleaned.slice(windowStart, m.index);
      const after = cleaned.slice(end, end + 60);
      // "No issues were fixed" is not "no issues".
      const joined = noneOf;
      noneOf = /^(?:no|without)\b/.test(token) && /^\s+(?:(?:were|was|are|is|have|has|been|got)\s+)*$/.test(after.slice(0, Math.max(0, after.search(FIRST_CLAIM))));
      const add = (claim: Claim, negated: boolean, from: number, all = every, doubtful = false) => {
        const stated: ClaimAt = { claim, negated, every: all, at: m!.index };
        const lead = cleaned.slice(Math.max(0, m!.index - 120), m!.index);
        const notSo =
          NOT_YET.test(before) || NOT_YET.test(cleaned.slice(Math.max(0, from - 60), from)) || ADVICE.test(lead) || (BY_DOING.test(after) && PRESENT_BEFORE.test(before)) || (COUNT_BEFORE.test(before) && !(claim === 'open' && countsCited.test(before))) || COUNT_AFTER.test(after);
        if (notSo || noneOf || joined) stated.unread = true;
        else if (doubtful || OTHER_TIME.test(lead)) stated.doubtful = true;
        claims.push(stated);
        mask(from, end);
      };
      const none = NONE_BEFORE.exec(before);
      const not = none ? null : NEGATED_BEFORE.exec(before);
      const isLabel = () => (OPEN_LABEL_BEFORE.test(before) && OPEN_LABEL_AFTER.test(cleaned.slice(end))) || (LEADING_LABEL_BEFORE.test(cleaned.slice(0, m!.index)) && LEADING_LABEL_AFTER.test(cleaned.slice(end)));
      /** A claim about how things stand: denied by a negation before it or in it, and doubtful unless it stands by itself. */
      const addState = (claim: Claim, denied: boolean) => {
        const from = none ? windowStart + none.index : not ? windowStart + not.index : m!.index;
        add(claim, denied !== (none !== null || not !== null), from, every, !STANDS_ALONE.test(cleaned.slice(end)) || ABOUT_SOMETHING_ELSE.test(before));
      };
      if (GOOD_MARK.test(token)) add('good', false, m.index);
      else if (BAD_MARK.test(token)) add('bad', false, m.index);
      else if (FIX_WORKS_TOKEN.test(token)) {
        add('fixed', false, m.index);
        // "The fix has not worked", "the fix would be verified once ...", "the fix works by ...".
        if (NEGATION.test(token) || OTHER_TIME.test(token) || /\b(?:should|would|will|could|can|may|might|must)\b/.test(token) || /^\s+(?:by|only|when|once|for)\b/.test(after)) claims.at(-1)!.unread = true;
      } else if (token.startsWith('no longer')) add('resolved', false, m.index, every, !/flagged|reported/.test(token) && !STANDS_ALONE.test(cleaned.slice(end)));
      else if (token.startsWith('still ')) addState('bad', false);
      // "No errors" and "completed without issues" can be said of a run that ran well and found problems.
      else if (/^(?:no|without)\b/.test(token) && token !== 'no failures') {
        addState('good', false);
        if (/errors?|findings?/.test(token) || /\b(?:completed|finished|ended|ran)\b/.test(before)) claims.at(-1)!.doubtful = true;
      } else if (SECURE_TOKEN.test(token)) addState('secure', NEGATIVE.test(token));
      else if (token.startsWith('flagged ') && TROUBLED_TOKEN.test(token)) add('flagged', not !== null, not ? windowStart + not.index : m.index);
      else if (TROUBLED_TOKEN.test(token)) addState('bad', NEGATIVE.test(token));
      else if (WELL_TOKEN.test(token)) addState('good', NEGATIVE.test(token));
      else if (LABEL_WORDS.test(token)) {
        if (isLabel()) add('good', false, m.index);
      } else if (/ run$/.test(token)) add('skipped', false, m.index);
      else if (token === 'opened' || token.startsWith('first ')) add('opened', false, m.index);
      else if (token === 'last seen') add('last_seen', false, m.index);
      else if (token === 'failed to pass') add('fail', false, m.index);
      else if (token.startsWith('remain')) {
        if (CLOSABLE.test(clause)) add('open', false, m.index);
      } else if (token === 'flagged') {
        if (/^\s+(?:nothing|no|none)\b/.test(after) || /\b(?:the|a|an|this|that|these|those|each|every|any)\s+$/.test(before)) continue;
        add('flagged', none !== null || not !== null, none ? windowStart + none.index : not ? windowStart + not.index : m.index, every, !/^\s*(?:$|[^\w\s]|(?:in|by|on|an?|one|some|it|there|as)\b)/.test(after));
      } else if (/^nothing|^flagged/.test(token)) add('nothing_flagged', false, m.index, every || token.startsWith('nothing'));
      else if (token === 'no failures') add('fail', true, m.index, true);
      else if (token.startsWith('un')) add(token === 'unfixed' ? 'fixed' : 'resolved', true, m.index);
      else if (token === 'reopened') add('open', false, m.index, every, true);
      else if (token === 'open') {
        const verb = OPEN_BEFORE.exec(before);
        if (verb) add('open', NEGATIVE.test(verb[0]), windowStart + verb.index, every, PAST.test(verb[0]));
        else if (openHere.test(before) && OPEN_FINDING_AFTER.test(clause.slice(end))) {
          // "The only open finding is [fnd_...]", when that is what the records sent show.
          add('open', false, windowStart + openHere.exec(before)!.index);
        } else if (isLabel() || OPEN_FINDING_AFTER.test(clause.slice(end))) add('open', false, m.index);
      } else if (OVER.test(token) || MENDED.test(token)) {
        const claim: Claim = OVER.test(token) ? 'resolved' : 'fixed';
        const verb = CLOSABLE.test(clause) ? CLOSED_BEFORE.exec(before) : null;
        const aside = !STANDS_ALONE.test(cleaned.slice(end)) || ABOUT_SOMETHING_ELSE.test(verb ? before.slice(0, verb.index) : before);
        if (none) add(claim, true, windowStart + none.index, true, aside);
        else if (verb) add(claim, NEGATIVE.test(verb[0]), windowStart + verb.index, every, aside);
        else if (isLabel()) add(claim, false, m.index);
        if (none || verb) loose.add(claims.at(-1)!);
      } else {
        if (token.startsWith('succeed') && !SUCCEEDED_BEFORE.test(before)) {
          // Said of a run, it is a claim about all of its checks. Of anything else (a sign-in), it is not read.
          if (RUN_BEFORE.test(clause.slice(windowStart, m.index))) addState('good', false);
          continue;
        }
        const claim: Claim = /^(?:pass|succeed)/.test(token) ? 'pass' : token.startsWith('fail') ? 'fail' : token === 'remediated' ? 'fixed' : (token as Claim);
        if (none) add(claim, true, windowStart + none.index, true);
        else if (not) add(claim, true, windowStart + not.index);
        else add(claim, false, m.index);
      }
    }
    if (elidedStart) mask(0, elidedStart[0].length);
    const denied = claims.length === 0 && !elidedStart ? ELIDED_NOT.exec(lower) : null;
    if (denied) mask(denied.index, lower.length);
    const unread = NEGATION.test(masked.join('')) || (claims.some((c) => c.negated) && UNTIL.test(lower));
    const said = new Set(wordsOf(idMasked).map(stem));
    const elided = claims.length === 0 && (elidedStart !== null || denied !== null || ELIDED_END.test(lower));

    // What is left once claims, names and ids are taken out: words that state nothing, or words not known.
    const rest = plainWords(masked.join('')).replace(LIST_ITEM, ' ').replace(FLAG_NAME, ' ').replace(NAMED_ADDRESS, ' ').replace(/\bas well\b/g, ' ');
    const left = (rest.match(/[a-z0-9']+/g) ?? []).map((w) => w.replace(/x{3,}/g, '').replace(/^'+|'s?$|'+$/g, '')).filter((w) => !/^x{0,2}$/.test(w));
    const known = (w: string) =>
      NEUTRAL_WORDS.has(w) || BESIDE_CONTRADICTED.has(w) || titleWords.has(w) || w === String(ids) || (ids === 1 && w === 'one') || /^(?=.*\d)[0-9a-f]{7,40}$/.test(w) || (RAN.has(w) && allCompleted(cited));
    // A ticked box says that something is done.
    const plain = PLAIN_MARKS.test(rest) && !/\[x\]/.test(lower);
    const understood = plain && left.every(known);
    // "The check started passing from [run] to [run]" is not that it passed in both.
    if (cited.some((x) => x.range) && !(plain && left.every((w) => known(w) || RANGE_WORDS.has(w)) && claims.every((c) => !['fixed', 'resolved', 'open'].includes(c.claim)))) for (const c of claims) c.doubtful = true;
    // "How the clause says it well, badly or safely" is certain only of a check it names or of a
    // whole run, not of something it mentions in words not known here.
    if (!understood) for (const c of claims) if (loose.has(c)) c.doubtful = true;
    if (BETWEEN.test(lower)) for (const c of claims) if (!['fixed', 'resolved', 'open'].includes(c.claim)) c.doubtful = true;
    if (!understood || claims.length > 1) for (const c of claims) if ((c.claim === 'good' || c.claim === 'bad' || c.claim === 'secure') && (claims.length > 1 || namedChecks(lower, said).size === 0)) c.doubtful = true;
    return { claims, unread, cited, said, named: namedChecks(lower, said), every, elided, denied: denied !== null };
  };

  const judge = (c: ClaimAt, cited: Cited[], carried: boolean, subject: Set<string> | null, said: Set<string>, before: SuppliedFinding[], certain = true, historical = false): StatedClaim => {
    if (c.unread) return { ...c, result: 'unverified', restsOn: [] };
    const aboutRuns: RunReport[] = [];
    const inRuns: string[] = [];
    const aboutFindings: SuppliedFinding[] = [];
    // Cited, but not sent with the question.
    const unsentRuns: string[] = [];
    let unsentFinding = false;
    for (const x of cited) {
      if (x.role === 'compared') continue;
      const report = runs.get(x.id);
      if (report) {
        const about = x.role === 'since' ? (newest.get(report.run.projectId) ?? report) : report;
        if (!aboutRuns.includes(about)) aboutRuns.push(about);
        if (x.role === 'about' && !inRuns.includes(x.id)) inRuns.push(x.id);
        continue;
      }
      const finding = findings.get(x.id);
      if (finding) {
        if (!aboutFindings.includes(finding)) aboutFindings.push(finding);
      } else if (x.id.startsWith('run_')) unsentRuns.push(x.id);
      else unsentFinding = true;
    }
    let verdicts: Verdict[] = [];
    let restsOn: string[] = [];
    const byFindings = (verdict: (f: SuppliedFinding) => Verdict) => {
      verdicts = aboutFindings.map((f) => {
        const v = verdict(f);
        return !ofNamedCheck(f, subject, said) ? 'unknown' : v;
      });
      if (unsentFinding) verdicts.push('unknown');
      restsOn = aboutFindings.map((f) => f.id);
    };
    if (c.claim === 'opened' || c.claim === 'last_seen') {
      // History, not state: shown when the finding's record names that run, never contradicted.
      const allRuns = [...inRuns, ...unsentRuns];
      byFindings((f) => (allRuns.every((id) => id === (c.claim === 'opened' ? f.firstRunId : f.lastSeenRunId)) ? 'supports' : 'unknown'));
      if (c.negated) verdicts.push('unknown');
    } else if (c.claim === 'good' || c.claim === 'bad' || c.claim === 'secure') {
      byFindings((f) => findingState(f, c, inRuns));
      const ofRuns = aboutRuns.map((r) => runOutcome(r, c, subject, historical));
      // A finding and a run cited together that say different things: which one is meant is not known.
      if (verdicts.length > 0 && ofRuns.length > 0 && verdicts.includes('contradicts') !== ofRuns.includes('contradicts')) verdicts = ['unknown'];
      verdicts.push(...ofRuns);
      if (verdicts[0] === 'unknown') verdicts = ['unknown'];
      if (unsentRuns.length > 0) verdicts.push('unknown');
      restsOn = [...restsOn, ...aboutRuns.map((r) => r.run.id)];
    } else if (c.claim === 'fixed' || c.claim === 'resolved' || c.claim === 'open') {
      if (aboutFindings.length > 0) {
        byFindings((f) => {
          const verdict = findingResolution(f, c, inRuns);
          if (unsentRuns.length === 0 || c.claim === 'open') return verdict;
          // The finding's own record names the run that resolved it, also when that run was not sent.
          if (findingResolution(f, c, [...inRuns, ...unsentRuns]) === 'supports') return 'supports';
          return verdict === 'contradicts' ? verdict : 'unknown';
        });
      } else if (c.claim !== 'open' && !c.negated) {
        verdicts = inRuns.map((id) => runResolution(runs.get(id)!, c, said, before));
        // "The problem in [run] was fixed in [run]": one of the runs did it.
        if (verdicts.includes('supports') && verdicts.includes('contradicts')) verdicts = ['unknown'];
        if (unsentRuns.length > 0 || unsentFinding) verdicts.push('unknown');
        restsOn = inRuns;
      }
    } else if (aboutRuns.length > 0) {
      verdicts = aboutRuns.map((r) => runOutcome(r, c, subject, historical));
      if (unsentRuns.length > 0) verdicts.push('unknown');
      restsOn = aboutRuns.map((r) => r.run.id);
    } else {
      byFindings((f) => findingOutcome(f, c));
      if (unsentRuns.length > 0) verdicts.push('unknown');
    }

    if (verdicts.includes('contradicts') && !carried && certain && !c.doubtful) return { ...c, result: 'contradicted', restsOn };
    return { ...c, result: verdicts.length === 0 || verdicts.some((v) => v !== 'supports') ? 'unverified' : 'checked', restsOn };
  };

  let body = collapseSpace(text);
  const replyCites = new RegExp(ID_SOURCE).test(body);
  if (body.length > MAX_CHECKED_CHARS) {
    const lastBreak = Math.max(body.lastIndexOf('\n', MAX_CHECKED_CHARS), body.lastIndexOf('. ', MAX_CHECKED_CHARS) + 1);
    const cut = lastBreak > MAX_CHECKED_CHARS / 2 ? lastBreak : MAX_CHECKED_CHARS;
    const beyond = body.slice(cut);
    const rest = MAY_CLAIM.exec(plainWords(beyond)) ?? new RegExp(ID_SOURCE).exec(beyond);
    if (rest || (replyCites && beyond.trim() !== '')) {
      // Read as no claim in particular: only that something here was not checked.
      const claims: StatedClaim[] = [{ claim: 'pass', negated: false, every: false, at: rest?.index ?? 0, result: 'unverified', restsOn: [] }];
      statements.push({ from: cut, to: body.length, claims, unread: false, checks: [], cited: [] });
    }
    body = body.slice(0, cut);
  }

  const findingsOf = (cited: Cited[]) => cited.map((x) => findings.get(x.id)).filter((f): f is SuppliedFinding => f !== undefined);
  // The question a bare "yes" or "no" would answer: at first the user's own, then the reply's.
  const askedBy = (sentence: string) => {
    // "Do you know whether [fnd_...] is fixed?" asks what follows.
    const state = sentence.replace(/^.*\b(?:if|whether)\s/i, '');
    return NOT_ABOUT_STATE.test(state) ? null : read(state);
  };
  // "Is [fnd_...] fixed? Thanks!" and "Tell me whether [fnd_...] is fixed." can be answered with
  // "yes" too, but what that answers is not certain enough to check it.
  const askedEarlier = (sentences: string[]) => {
    const asking = sentences.findLast((s) => QUESTION.test(s) || /\b(?:if|whether)\b/i.test(s));
    const about = asking === undefined ? null : askedBy(asking);
    return about && { ...about, unread: true };
  };
  const userAsked = collapseSpace(question).trim();
  const lastAsked = userAsked.split(SENTENCE_BREAK).at(-1) ?? '';
  let asked = /[.!][*_"')\]]{0,3}$/.test(lastAsked) ? askedEarlier(userAsked.split(SENTENCE_BREAK)) : askedBy(lastAsked); // people leave out the question mark
  // The same question for the verifier, which reads it only when it is all the user wrote.
  let verifiable: string | undefined = QUESTION.test(userAsked) && !SENTENCE_BREAK.test(userAsked) ? userAsked : undefined;
  let carryIntoList: Cited[] = [];
  let nextParagraph = 0;
  for (const paragraph of body.split('\n\n')) {
    let nextSentence = nextParagraph;
    nextParagraph += paragraph.length + 2;
    const lines = paragraph.split('\n').filter((l) => l.trim() !== '');
    const isList = lines.length > 0 && lines.every((l) => LIST_ITEM.test(l));
    let context: Cited[] = isList ? carryIntoList : [];
    let last = '';
    let lastClaims: ClaimAt[] = [];
    for (const sentence of paragraph.split(SENTENCE_BREAK)) {
      const sentenceAt = nextSentence;
      nextSentence += sentence.length + 1; // SENTENCE_BREAK is always one character
      if (NO_WORDS.test(sentence)) continue;
      last = sentence;
      const own = citedIn(sentence).filter((x) => x.role !== 'compared');
      const previous = context;
      if (own.length > 0) context = own;
      if (QUESTION.test(sentence)) {
        asked = askedBy(sentence);
        verifiable = undefined;
        // It is not a claim, but it can take one for granted ("When was [fnd_...] fixed?").
        if (replyCites) statements.push({ from: sentenceAt, to: sentenceAt + sentence.length, claims: [], unread: true, checks: [], cited: own.map((x) => x.id) });
        continue;
      }
      let answering = asked;
      asked = null;
      let subjectBefore: Set<string> | null = null;
      let findingsBefore = findingsOf(previous);
      const clauses = clausesOf(sentence).map((c) => ({ ...c, facts: read(c.text) }));
      const verified = verifier.sentence(clauses, verifiable);
      const wasAsked = verifiable;
      verifiable = undefined;
      const citing = citedIn(sentence);
      const cites = citing.length > 0;
      const several = (ids: Cited[]) => new Set(ids.filter((x) => x.role !== 'compared').map((x) => x.id)).size > 1;
      const claiming = clauses.filter((c) => c.facts.claims.length > 0 || c.facts.elided).length;
      // "X failed and Y passed ([run_...], [run_...])": one list of records for several clauses.
      const sharesIds = clauses.some((c) => c.facts.claims.length > 0 && c.facts.cited.length === 0);
      const cameBack = CAME_BACK.test(sentence);
      for (const [i, { text: clause, at, facts }] of clauses.entries()) {
        const shown = verified[i] ?? null;
        const ownFindings = findingsOf(facts.cited.filter((x) => x.role !== 'compared'));
        let subject: Set<string> | null = facts.named.size > 0 ? facts.named : null;
        if (!subject && ownFindings.some((f) => f.check)) subject = new Set(ownFindings.flatMap((f) => (f.check ? [f.check] : [])));
        if (!subject && !facts.every) subject = subjectBefore;
        // A question that names a record asks for a claim, also one whose words are not read here.
        const yesNo = answering && facts.claims.length === 0 && (answering.claims.length > 0 || answering.cited.length > 0) ? YES_NO.exec(clause) : null;
        if (yesNo && answering) {
          const about = answering;
          const no = /^no/i.test(yesNo[1]!);
          // It rests on the records cited beside it, else on those of the question, else on those
          // of the sentence after it ("Yes. [fnd_...] was fixed."), which can support it only.
          let restOn = own.length > 0 ? own : about.cited;
          const fromNext = restOn.length === 0;
          if (fromNext) restOn = citedIn(body.slice(nextSentence, nextSentence + MAX_NEXT_SENTENCE).trimStart().split(SENTENCE_BREAK)[0]!);
          const plain = about.claims.length === 1 && !about.claims[0]!.negated && !about.unread && !facts.unread;
          const shownBy = i === 0 && wasAsked !== undefined && clauses.length === 1 && new RegExp(`^\\W*${yesNo[1]!}\\W*$`, 'i').test(clause) ? verifier.answer(wasAsked, !no) : null;
          const unread: ClaimAt = { claim: 'pass', negated: false, every: false, at: 0, unread: true };
          const stated = (about.claims.length > 0 ? about.claims : [unread]).map((c): StatedClaim => {
            const said = { ...c, negated: c.negated !== no, at: 0 };
            const judged: StatedClaim = plain ? judge(said, restOn, fromNext, about.named.size > 0 ? about.named : subject, about.said, findingsBefore) : { ...said, result: 'unverified', restsOn: [] };
            return judged.result === 'contradicted' ? judged : shownBy ? { ...judged, result: 'checked', restsOn: shownBy.restsOn } : { ...judged, result: 'unverified' };
          });
          const from = sentenceAt + at;
          statements.push({ from, to: from + clause.length, claims: stated, unread: replyCites && !shownBy, checks: [...about.named], cited: restOn.filter((x) => x.role !== 'compared').map((x) => x.id) });
          lastClaims = stated;
          answering = null;
          continue;
        }
        answering = null; // only the first words of the next sentence can answer it
        // "All good." with no record cited here or before it is not presented as resting on any.
        const kept = facts.claims.filter((c) => cites || context.length > 0 || !SOFT_CLAIMS.has(c.claim));
        const claims = facts.claims.length > 0 ? kept : facts.elided ? lastClaims.map((c) => ({ ...c, negated: c.negated !== facts.denied, every: facts.every, at: 0 })) : [];
        if (claims.length > 0) lastClaims = claims;
        let cited = facts.cited;
        let carried = false;
        if (cited.length === 0) cited = own.length > 0 ? own : ((carried = true), context);
        // Which claim is about which record must be clear before a record can contradict one.
        const oneToOne = cited === facts.cited ? (claims.length === 1 && !(sharesIds && several(cited))) || !several(cited) : claiming === 1 || !several(cited);
        const relative = ownFindings.length > 1 && /\b(?:which|that|who)\b/i.test(clause);
        const owners = claims.length > 1 && cited === facts.cited ? nearestClaims(claims, cited) : null;
        const stated = claims.map((c): StatedClaim => {
          if (facts.unread) return { ...c, result: 'unverified', restsOn: [] };
          // Within a clause with several claims, an id of the clause belongs to the nearest one;
          // a claim nearest to none is read against them all.
          const mine = owners ? cited.filter((_, n) => owners[n] === c) : cited;
          const nextLimitation = body.slice(nextSentence, nextSentence + 160).match(/^\s*(?:this|the) (?:result|pass|report) (?:is|was) (?:unreliable|untrustworthy|not reliable)\b/i) !== null;
          const historical = /\b(?:reported|recorded|historically)\b/i.test(clause) && (/\b(?:unreliable|untrustworthy|not reliable|cannot (?:prove|establish)|does not (?:prove|establish))\b/i.test(sentence) || nextLimitation) && !/\b(?:proves?|establishes?|demonstrates?|reliable evidence)\b/i.test(clause);
          const result = judge(c, mine.length > 0 ? mine : cited, carried, subject, facts.said, findingsBefore, oneToOne && !relative && !(cameBack && (c.claim === 'fixed' || c.claim === 'resolved')), historical);
          // "[run_...] passed, unlike [run_...]" also says that the other one did not.
          const others = facts.cited.filter((x) => x.unlike).map((x): Cited => ({ ...x, role: 'about' }));
          const otherwise = others.every((x) => judge(c, [x], false, subject, facts.said, findingsBefore).result === 'contradicted');
          return result.result === 'checked' && !otherwise ? { ...result, result: 'unverified' } : result;
        });
        const from = sentenceAt + at;
        statements.push({ from, to: from + clause.length, claims: shown ? asVerified(stated, shown) : stated, unread: replyCites && !shown, checks: [...facts.named], cited: cited.filter((x) => x.role !== 'compared').map((x) => x.id) });
        // A check only mentioned, in a clause that claims nothing of it, is not what the next claim is about.
        if (claims.length > 0) subjectBefore = subject;
        if (ownFindings.length > 0) findingsBefore = ownFindings;
      }
    }
    carryIntoList = last.trim().endsWith(':') ? context : [];
  }
  return statements;
}

/** For each cited record, the claim nearest to it. Both lists are in the order of the text. */
function nearestClaims(claims: ClaimAt[], cited: Cited[]): ClaimAt[] {
  let i = 0;
  return cited.map(({ at }) => {
    while (i + 1 < claims.length && Math.abs(claims[i + 1]!.at - at) < Math.abs(claims[i]!.at - at)) i += 1;
    return claims[i]!;
  });
}

/** The claims of a verified clause. One that was read as contradicted all the same stays so. */
function asVerified(claims: StatedClaim[], { claim, restsOn }: Verified): StatedClaim[] {
  if (claims.length === 0) return [{ claim: claim === 'fail' || claim === 'not_pass' ? 'fail' : 'pass', negated: false, every: false, at: 0, result: 'checked', restsOn }];
  return claims.map((c) => (c.result === 'contradicted' ? c : { ...c, result: 'checked', restsOn }));
}

/** The note markUnverified adds, so it can be left out where the reply is reused. */
const NOTE = '(Not checked against the records: this reply says things this check could not confirm from records it cites. Open any record it links to see what that record shows.)';
/** The note in its present words, and as earlier replies were stored with it. */
const UNVERIFIED_NOTE = new RegExp(
  String.raw`\n*(?:${escapeRegExp(NOTE)}|\(Not checked against the records: \d+ statement\(s\) (?:that cite no record sent with this question, or that say something this check could not settle from the records they cite|about a verdict or a resolution cite no record sent with this question)\.\))$`,
);

/** The reply as the model or agent wrote it, without the note markUnverified added for the reader. */
export function withoutUnverifiedNote(content: string): string {
  return content.replace(UNVERIFIED_NOTE, '');
}

/**
 * A reply as it came from the model or agent, trimmed, with any copy of the "not checked" note
 * taken off. Such a copy is the model's, not the checker's: the stored reply carries the note
 * only when the checker adds it.
 */
export function withoutCopiedNotes(content: string): string {
  let reply = content.trim();
  for (let before = ''; before !== reply; ) {
    before = reply;
    reply = withoutUnverifiedNote(reply).trimEnd();
  }
  return reply;
}

/**
 * Adds a plain closing line when statements could not be checked against the records, keeping
 * the whole reply within MAX_REPLY_CHARS. Citations to ids cut off by the clip are dropped.
 */
export function markUnverified(checked: { content: string; citations: Citation[] }, unverified: number): { content: string; citations: Citation[] } {
  if (unverified === 0) return checked;
  const body = clip(checked.content, MAX_REPLY_CHARS - NOTE.length - 2);
  const content = body ? `${body}\n\n${NOTE}` : NOTE;
  const kept = new Set(idsIn(content));
  return { content, citations: checked.citations.filter((c) => kept.has(c.id)) };
}

/** Disclose legacy limitations independently of whatever the model says about cited runs. */
export function markLegacyInputLimitations(checked: { content: string; citations: Citation[] }, supplied: SuppliedRecords): { content: string; citations: Citation[] } {
  const cited = new Set(checked.citations.filter((c) => c.type === 'run').map((c) => c.id));
  const warnings = supplied.reports.filter((r) => cited.has(r.run.id)).flatMap((r) => {
    const own = legacyInputWarnings(r.checks);
    return own.length > 0 ? [`Input-not-logged [${r.run.id}]: ${own.join(' ')}`] : [];
  });
  for (const report of supplied.reports) if (cited.has(report.run.id) && hasUnconfirmedSession(report)) warnings.push(`Session-cookie [${report.run.id}]: ${SESSION_WARNING}`);
  const citedFindings = new Set(checked.citations.filter((c) => c.type === 'finding').map((c) => c.id));
  for (const finding of supplied.findings) if (citedFindings.has(finding.id)) for (const weak of finding.weakResolutions ?? []) warnings.push(`Finding [${finding.id}], resolution in ${weak.runId}: ${weak.warning}`);
  if (!warnings.length) return checked;
  const note = warnings.join('\n');
  // With many cited runs, a common warning covers all of them without losing any limitation.
  const suffix = note.length <= MAX_REPLY_CHARS / 2 ? note : `Cited historical results: ${['2', '3'].flatMap((version) => [legacyInputWarning(version), legacyInputSatisfiedWarning(version)]).join(' ')} ${SESSION_WARNING}`;
  const body = clip(checked.content, MAX_REPLY_CHARS - suffix.length - 2);
  const content = body ? `${body}\n\n${suffix}` : suffix;
  const ids = new Set(idsIn(content));
  return { content, citations: checked.citations.filter((c) => ids.has(c.id)) };
}
