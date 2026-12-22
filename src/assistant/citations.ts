import { CHECK_CATALOG, catalogTitle } from '../checks/catalog.ts';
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
type Claim = 'pass' | 'fail' | 'skipped' | 'nothing_flagged' | 'fixed' | 'resolved' | 'open';

/** One claim in a clause: what it says, whether it says the opposite ("did not pass"), and where. */
interface ClaimAt {
  claim: Claim;
  negated: boolean;
  /** Said of every check: "both passed", "nothing failed". */
  every: boolean;
  at: number;
}

/**
 * Words that state an outcome. Deliberately few and plain: this is a narrow rule for the
 * statements that matter most, not an attempt to understand prose. "No longer flagged" is a
 * resolution, not a negation. "Open" is a claim only after a verb ("is open", "still open"),
 * as a label ("[fnd_...]: open") or right before a cited finding ("open finding [fnd_...]"):
 * "1 open finding" states nothing. "Closed" needs a verb too, and "succeeded" a check that did.
 */
const CLAIM_WORDS = String.raw`\b(?:no longer (?:flagged|reported)|nothing (?:(?:was|is|has been) )?flagged|flagged (?:nothing|no (?:findings|issues|problems|suspicions))(?! (?:new|else|more|other)\b)|no failures|un(?:fixed|resolved)|pass(?:es|ed|ing)?|fail(?:s|ed|ing)?|succeed(?:s|ed)?|skipped|fixed|remediated|resolved|reopened|open|closed)\b`;
const CLAIM_TOKEN = new RegExp(CLAIM_WORDS, 'gi');
/** Whether a piece of text may state an outcome at all: used to decide where a sentence splits. */
const MAY_CLAIM = new RegExp(CLAIM_WORDS, 'i');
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
/** "Open finding [fnd_...]", "open findings: [fnd_...]". */
const OPEN_FINDING_AFTER = /^\s+(?:findings?|issues?|problems?)\b[\s:([`*]*(?=fnd_)/i;
/** What makes "closed" a claim: a finding (not a connection) that "is closed", "has been closed", "was not closed". */
const CLOSABLE = /fnd_|\b(?:findings?|issues?|problems?|bugs?|suspicions?)\b/i;
const CLOSED_BEFORE = /(?:\b(?:is|are|was|were|has|have|had|remains?|stays?)|n't)\s+(?:(?:still|not|no longer|never|yet|currently|now|already|been)\s+)*$/i;
/** What makes "succeeded" a verdict: a check did ("the check has succeeded"), not a request or a sign-in. */
const SUCCEEDED_BEFORE = /\bchecks?\s+(?:(?:all|both|has|have|had|did|does|do|not|never|didn't|doesn't|don't|also|now)\s+)*$/i;
const NEGATIVE = /\b(?:not|never|no longer)\b|n't/i;
/** "Was not fixed until [run]" says it was fixed then: a negation this reading would get backwards. */
const UNTIL = /\b(?:until|till|before)\b/i;
/** Any negation or condition left after the ones read above: the claims beside it cannot be read. */
const NEGATION = /\b(?:not|no|never|neither|nor|without|cannot|nothing|none)\b|n't\b|\bunless\b|\bif\b/i;
/** An answer word opening a clause ("No, it is still open."): it answers a question, it negates nothing. */
const ANSWER_WORD = /^\s*(?:yes|no|nope|partly|partially)\s*[,.:;!-]/i;
/** A whole "yes" or "no" to the question before it. */
const YES_NO = /^\W*(yes|no|nope)\s*(?:[,.:;!-]|$)/i;
/** Questions a "yes" to which states no outcome: "Can it be fixed?", "How was it fixed?". */
const NOT_ABOUT_STATE = /\b(?:can|could|should|would|will|may|might|must|how|why|what|which|when|who|if)\b/i;
/** A clause that repeats the claim before it about something else: "the input check did too", "and so did X". */
const ELIDED_END = /\b(?:too|as well|likewise)\W*$/i;
const ELIDED_START = /^\W*(?:(?:and|but)\s+)?(?:so|as|nor|neither)\s+(?:did|does|do|was|were|is|are|has|have|had)\b/i;
/** Sentences, and lines (list items, headers) on their own. Whitespace is collapsed before this is used. */
const SENTENCE_BREAK = /(?<=[.!?]) |\n/;
/**
 * Where a sentence can split into clauses that state outcomes of different things. ";" and the
 * contrast words always split after a clause that states an outcome; "," and "and" only between
 * two parts that each state one ("the cookie check passed and the input check failed"), so
 * "Both A and B were fixed" stays one claim about A and B.
 */
const CLAUSE_SPLIT = /(\s*;\s*|,?\s+(?:but|while|whereas|although|though|because)\s+|,?\s*\bhowever\b,?\s*|,\s+and\s+|,\s+|\s+and\s+)/i;
const SOFT_SPLIT = /^,?\s*(?:and)?\s*$/i;
const LIST_ITEM = /^\s*(?:[-*\u2022]|\d+[.)])\s+/;
/** "Both passed", "all checks failed": a statement about every check of a run. */
const EVERY = /\b(?:all|both|every|each)\b/i;
/** A run cited after these is what the claim is compared with, not what it is about. */
const COMPARED_BEFORE = /\b(?:compared (?:with|to)|than|unlike|versus|vs\.?|relative to|against)\s+(?:(?:the|run|commit|review|earlier|previous|older|first|last)\s+)*[[(`*]*$/i;
/** "Since [run]": the claim is about the newest run, not the one named. */
const SINCE_BEFORE = /\bsince\s+(?:(?:the|run|commit|review)\s+)*[[(`*]*$/i;
/** Words of a check's title or id that do not tell checks apart. */
const COMMON_WORDS = new Set(['is', 'in', 'of', 'out', 'not', 'the', 'a', 'stays', 'user', 'check', 'checks', 'review']);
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
};

/** The records sent to the model with this question: the only ones an answer can rest on. */
export interface SuppliedRecords {
  /** Newest first. */
  reports: RunReport[];
  /** `projectId` is needed only when the records are of more than one project. */
  findings: Array<{ id: string; status: string; resolvedRunId: string | null; check?: string; title?: string; projectId?: string }>;
}

type SuppliedFinding = SuppliedRecords['findings'][number];

export interface ClaimCheck {
  /** Statements about an outcome that a record they cite shows otherwise. */
  contradicted: number;
  /** Statements about an outcome that cite no record sent with this question, or none that settles it. */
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
  role: 'about' | 'compared' | 'since';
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
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    out.push({ id: m[0], at: m.index, role: COMPARED_BEFORE.test(before) ? 'compared' : SINCE_BEFORE.test(before) ? 'since' : 'about' });
  }
  return out;
}

/** Splits a sentence into clauses (see CLAUSE_SPLIT), each with its place in it. Linear: each piece is tested once. */
function clausesOf(sentence: string): Array<{ text: string; at: number }> {
  const parts = sentence.split(CLAUSE_SPLIT);
  const clauses: Array<{ text: string; at: number }> = [];
  let current = parts[0] ?? '';
  let at = 0;
  let end = current.length;
  let currentClaims = MAY_CLAIM.test(plainWords(current));
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const delimiter = parts[i]!;
    const piece = parts[i + 1]!;
    const pieceClaims = MAY_CLAIM.test(plainWords(piece));
    const split = piece.trim() !== '' && currentClaims && (!SOFT_SPLIT.test(delimiter) || pieceClaims || ELIDED_START.test(piece) || ELIDED_END.test(piece));
    if (split) {
      clauses.push({ text: current, at });
      current = piece;
      at = end + delimiter.length;
      currentClaims = pieceClaims;
    } else {
      current += delimiter + piece;
      currentClaims ||= pieceClaims;
    }
    end += delimiter.length + piece.length;
  }
  clauses.push({ text: current, at });
  return clauses;
}

/**
 * Checks each statement of a verdict (passed, failed, skipped) or a resolution (fixed, resolved,
 * no longer flagged, still open), and their simple negations ("did not pass", "is not open
 * anymore", "no longer fails"), against the records it cites, among those sent with the question.
 *
 * A claim is shown as checked only when every cited record it is about supports it. It is
 * contradicted when any of them shows otherwise, and unverified in every other case: nothing
 * cited settles it, it cannot be told which record it is about, or a negation or condition
 * beside it cannot be read.
 *
 * - Citations: a clause's own ids; for a clause without any, its sentence's; for a sentence or
 *   list item without any, the ids of the last sentence before it in the same paragraph (or of
 *   the header line ending with ":" just before a list). Carried citations can support a claim
 *   but never contradict it: the sentence may be about something else, so a mismatch only makes
 *   the claim unverified. A run cited after "compared with", "than" or "unlike" is not what the
 *   claim is about; a claim "since" a run is about the newest run sent.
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
 * - A run cited alone supports "fixed" or "resolved" when a finding resolved in it, with a status
 *   that supports the claim, matches the problem the clause names (or, when it names none, the
 *   finding cited just before). A run that resolved no such finding contradicts it.
 * - A run supports a verdict through the checks the clause names: by exact title or id, else by
 *   the distinctive words of a check's title or id ("the cookie check"); else the checks of the
 *   findings the clause cites; else those of the clause before. With none, a run whose checks
 *   all had one outcome supports that outcome; a run with mixed outcomes settles nothing,
 *   unless the clause speaks of every check ("both passed"), which it then contradicts.
 *
 * Linear in the length of the text; past MAX_CHECKED_CHARS the rest counts as one unverified
 * statement if it may state an outcome.
 */
export function checkOutcomeClaims(text: string, supplied: SuppliedRecords, question = ''): ClaimCheck {
  const claims = readStatements(text, supplied, question).flatMap((s) => s.claims);
  const count = (result: StatedClaim['result']) => claims.filter((c) => c.result === result).length;
  return { contradicted: count('contradicted'), unverified: count('unverified') };
}

/**
 * The reading behind `checkOutcomeClaims`, clause by clause: what each one claims, what was
 * decided and on which records. Clauses that claim nothing are listed too; questions are not.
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

  const checkIds = new Set<string>(CHECK_CATALOG.map((e) => e.ref.id));
  for (const r of supplied.reports) for (const c of r.checks) checkIds.add(c.checkId);
  // Names that may contain "not", "without" and the like: never read as a negation.
  const names = new Set<string>();
  for (const id of checkIds) names.add(id.toLowerCase()).add(catalogTitle(id).toLowerCase());
  for (const f of supplied.findings) if (f.title) names.add(f.title.toLowerCase());
  const nameList = [...names].filter((n) => n.length >= 4);
  const problemWords = new Map<SuppliedFinding, Set<string>>();
  for (const f of supplied.findings) {
    const words = wordsOf(`${f.title ?? ''} ${f.check ?? ''} ${f.check ? catalogTitle(f.check) : ''}`).filter((w) => w.length > 1 && !PROBLEM_COMMON.has(w));
    problemWords.set(f, new Set(words.map(stem)));
  }

  /** Check ids the clause names: by exact title or id, else by distinctive words. */
  const namedChecks = (lower: string, said: Set<string>): Set<string> => {
    const exact = [...checkIds].filter((id) => lower.includes(id.toLowerCase()) || lower.includes(catalogTitle(id).toLowerCase()));
    if (exact.length > 0) return new Set(exact);
    return new Set([...checkIds].filter((id) => wordsOf(`${id} ${catalogTitle(id)}`).some((w) => !COMMON_WORDS.has(w) && said.has(stem(w)))));
  };

  const runOutcome = (report: RunReport, c: ClaimAt, subject: Set<string> | null): Verdict => {
    let group = report.checks;
    if (subject && subject.size > 0) {
      group = report.checks.filter((check) => subject.has(check.checkId));
      if (group.length === 0) return 'unknown';
    }
    if (c.claim === 'nothing_flagged') {
      // Only source reviews flag.
      group = group.filter((check) => check.kind === 'source_review');
      if (group.length === 0) return 'unknown';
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
      if (outcomes.size === 1) return said ? 'supports' : 'contradicts';
      // Whichever of the named checks is meant ("the cookie check" can be two), none had this outcome.
      if (!said && subject && subject.size > 0) return 'contradicts';
      // Checks with different outcomes: one outcome cannot be said of them all.
      return c.every ? 'contradicts' : 'unknown';
    }
    if (!said) return 'supports';
    if (outcomes.size === 1) return 'contradicts';
    return c.every ? 'contradicts' : 'unknown';
  };

  const findingOutcome = (f: SuppliedFinding, c: ClaimAt): Verdict => {
    if (c.claim === 'skipped' || c.claim === 'nothing_flagged') return 'unknown';
    const supports = STATUS_SUPPORTS[f.status]?.includes(c.claim) ?? false;
    if (!c.negated) return supports ? 'supports' : 'contradicts';
    // "Did not pass": an open finding's check still fails; a no-longer-flagged suspicion says nothing either way.
    const opposite: Claim = c.claim === 'pass' ? 'fail' : 'pass';
    if (STATUS_SUPPORTS[f.status]?.includes(opposite)) return 'supports';
    return supports ? 'contradicts' : 'unknown';
  };

  const findingResolution = (f: SuppliedFinding, c: ClaimAt, inRuns: string[]): Verdict => {
    const holds = STATUS_SUPPORTS[f.status]?.includes(c.claim) ?? false;
    if (c.claim === 'open') return holds !== c.negated ? 'supports' : 'contradicts';
    const inRun = inRuns.length === 0 || (f.resolvedRunId !== null && inRuns.includes(f.resolvedRunId));
    if (!c.negated) return holds && inRun ? 'supports' : 'contradicts';
    return holds && inRun ? 'contradicts' : 'supports';
  };

  /** A finding of another check cannot support a claim about the check named, unless its title shares the words. */
  const ofNamedCheck = (f: SuppliedFinding, subject: Set<string> | null, said: Set<string>): boolean =>
    !subject || subject.size === 0 || !f.check || subject.has(f.check) || [...problemWords.get(f)!].some((w) => said.has(w));

  const runResolution = (report: RunReport, c: ClaimAt, said: Set<string>, before: SuppliedFinding[]): Verdict => {
    // Findings of another project say nothing about what this run resolved.
    const ofProject = supplied.findings.filter((f) => f.projectId === undefined || f.projectId === report.run.projectId);
    const here = ofProject.filter((f) => f.resolvedRunId === report.run.id && STATUS_SUPPORTS[f.status]?.includes(c.claim));
    if (here.length === 0) return 'contradicts';
    const named = ofProject.filter((f) => [...problemWords.get(f)!].some((w) => said.has(w)));
    if (named.length > 0) return named.some((f) => here.includes(f)) ? 'supports' : 'unknown';
    // "Every finding was fixed in [run]": so must every finding sent be.
    if (c.every) return ofProject.every((f) => here.includes(f)) ? 'supports' : ofProject.some((f) => f.status === 'open') ? 'contradicts' : 'unknown';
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
    const every = EVERY.test(lower);
    const pattern = new RegExp(CLAIM_TOKEN.source, 'gi');
    for (let m = pattern.exec(cleaned); m !== null; m = pattern.exec(cleaned)) {
      const token = m[0];
      const end = m.index + token.length;
      const windowStart = Math.max(0, m.index - 60);
      const before = cleaned.slice(windowStart, m.index);
      const add = (claim: Claim, negated: boolean, from: number, all = every) => {
        claims.push({ claim, negated, every: all, at: m!.index });
        mask(from, end);
      };
      if (token.startsWith('no longer')) add('resolved', false, m.index);
      else if (/^nothing|^flagged/.test(token)) add('nothing_flagged', false, m.index, every || token.startsWith('nothing'));
      else if (token === 'no failures') add('fail', true, m.index, true);
      else if (token.startsWith('un')) add(token === 'unfixed' ? 'fixed' : 'resolved', true, m.index);
      else if (token === 'reopened') add('open', false, m.index);
      else if (token === 'open') {
        const verb = OPEN_BEFORE.exec(before);
        if (verb) add('open', NEGATIVE.test(verb[0]), windowStart + verb.index);
        else if ((OPEN_LABEL_BEFORE.test(before) && OPEN_LABEL_AFTER.test(cleaned.slice(end))) || OPEN_FINDING_AFTER.test(clause.slice(end))) add('open', false, m.index);
      } else if (token === 'closed') {
        const verb = CLOSABLE.test(clause) ? CLOSED_BEFORE.exec(before) : null;
        if (verb) add('resolved', NEGATIVE.test(verb[0]), windowStart + verb.index);
      } else {
        if (token.startsWith('succeed') && !SUCCEEDED_BEFORE.test(before)) continue;
        const claim: Claim = /^(?:pass|succeed)/.test(token) ? 'pass' : token.startsWith('fail') ? 'fail' : token === 'remediated' ? 'fixed' : (token as Claim);
        const none = NONE_BEFORE.exec(before);
        const not = none ? null : NEGATED_BEFORE.exec(before);
        if (none) add(claim, true, windowStart + none.index, true);
        else if (not) add(claim, true, windowStart + not.index);
        else add(claim, false, m.index);
      }
    }
    if (elidedStart) mask(0, elidedStart[0].length);
    const unread = NEGATION.test(masked.join('')) || (claims.some((c) => c.negated) && UNTIL.test(lower));
    const said = new Set(wordsOf(idMasked).map(stem));
    const elided = claims.length === 0 && (elidedStart !== null || ELIDED_END.test(lower));
    return { claims, unread, cited, said, named: namedChecks(lower, said), every, elided };
  };

  const judge = (c: ClaimAt, cited: Cited[], carried: boolean, subject: Set<string> | null, said: Set<string>, before: SuppliedFinding[]): StatedClaim => {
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
        return v === 'supports' && !ofNamedCheck(f, subject, said) ? 'unknown' : v;
      });
      if (unsentFinding) verdicts.push('unknown');
      restsOn = aboutFindings.map((f) => f.id);
    };
    if (c.claim === 'fixed' || c.claim === 'resolved' || c.claim === 'open') {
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
        if (unsentRuns.length > 0 || unsentFinding) verdicts.push('unknown');
        restsOn = inRuns;
      }
    } else if (aboutRuns.length > 0) {
      verdicts = aboutRuns.map((r) => runOutcome(r, c, subject));
      if (unsentRuns.length > 0) verdicts.push('unknown');
      restsOn = aboutRuns.map((r) => r.run.id);
    } else {
      byFindings((f) => findingOutcome(f, c));
      if (unsentRuns.length > 0) verdicts.push('unknown');
    }

    if (verdicts.includes('contradicts') && !carried) return { ...c, result: 'contradicted', restsOn };
    return { ...c, result: verdicts.length === 0 || verdicts.some((v) => v !== 'supports') ? 'unverified' : 'checked', restsOn };
  };

  let body = collapseSpace(text);
  if (body.length > MAX_CHECKED_CHARS) {
    const lastBreak = Math.max(body.lastIndexOf('\n', MAX_CHECKED_CHARS), body.lastIndexOf('. ', MAX_CHECKED_CHARS) + 1);
    const cut = lastBreak > MAX_CHECKED_CHARS / 2 ? lastBreak : MAX_CHECKED_CHARS;
    const rest = MAY_CLAIM.exec(plainWords(body.slice(cut)));
    if (rest) {
      // Read as no claim in particular: only that something here was not checked.
      const claims: StatedClaim[] = [{ claim: 'pass', negated: false, every: false, at: rest.index, result: 'unverified', restsOn: [] }];
      statements.push({ from: cut, to: body.length, claims, checks: [], cited: [] });
    }
    body = body.slice(0, cut);
  }

  const findingsOf = (cited: Cited[]) => cited.map((x) => findings.get(x.id)).filter((f): f is SuppliedFinding => f !== undefined);
  // The question a bare "yes" or "no" would answer: at first the user's own, then the reply's.
  const askedBy = (sentence: string) => (sentence.trim().endsWith('?') && !NOT_ABOUT_STATE.test(sentence) ? read(sentence) : null);
  let asked = askedBy(collapseSpace(question).trim().split(SENTENCE_BREAK).at(-1) ?? '');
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
      if (!sentence.trim()) continue;
      last = sentence;
      const own = citedIn(sentence).filter((x) => x.role !== 'compared');
      const previous = context;
      if (own.length > 0) context = own;
      if (sentence.trim().endsWith('?')) {
        asked = askedBy(sentence);
        continue; // a question is not a claim
      }
      let answering = asked;
      asked = null;
      let subjectBefore: Set<string> | null = null;
      let findingsBefore = findingsOf(previous);
      for (const { text: clause, at } of clausesOf(sentence)) {
        const facts = read(clause);
        const ownFindings = findingsOf(facts.cited.filter((x) => x.role !== 'compared'));
        let subject: Set<string> | null = facts.named.size > 0 ? facts.named : null;
        if (!subject && ownFindings.some((f) => f.check)) subject = new Set(ownFindings.flatMap((f) => (f.check ? [f.check] : [])));
        if (!subject && !facts.every) subject = subjectBefore;
        const yesNo = answering && facts.claims.length === 0 ? YES_NO.exec(clause) : null;
        if (yesNo && answering && answering.claims.length > 0) {
          const about = answering;
          const no = yesNo[1]!.toLowerCase() !== 'yes';
          // It rests on the records cited beside it, else on those of the question, else on those
          // of the sentence after it ("Yes. [fnd_...] was fixed."), which can support it only.
          let restOn = own.length > 0 ? own : about.cited;
          const fromNext = restOn.length === 0;
          if (fromNext) restOn = citedIn(body.slice(nextSentence, nextSentence + MAX_NEXT_SENTENCE).trimStart().split(SENTENCE_BREAK)[0]!);
          const plain = about.claims.length === 1 && !about.claims[0]!.negated && !about.unread && !facts.unread;
          const stated = about.claims.map((c): StatedClaim => {
            const said = { ...c, negated: c.negated !== no, at: 0 };
            return plain ? judge(said, restOn, fromNext, about.named.size > 0 ? about.named : subject, about.said, findingsBefore) : { ...said, result: 'unverified', restsOn: [] };
          });
          const from = sentenceAt + at;
          statements.push({ from, to: from + clause.length, claims: stated, checks: [...about.named], cited: restOn.filter((x) => x.role !== 'compared').map((x) => x.id) });
          lastClaims = stated;
          answering = null;
          continue;
        }
        answering = null; // only the first words of the next sentence can answer it
        const claims = facts.claims.length > 0 ? facts.claims : facts.elided ? lastClaims.map((c) => ({ ...c, every: facts.every, at: 0 })) : [];
        if (claims.length > 0) lastClaims = claims;
        let cited = facts.cited;
        let carried = false;
        if (cited.length === 0) cited = own.length > 0 ? own : ((carried = true), context);
        const stated = claims.map((c): StatedClaim => {
          if (facts.unread) return { ...c, result: 'unverified', restsOn: [] };
          // Within a clause with several claims, an id of the clause belongs to the nearest one;
          // a claim nearest to none is read against them all.
          const mine = claims.length > 1 && cited === facts.cited ? cited.filter((x) => nearest(claims, x.at) === c) : cited;
          return judge(c, mine.length > 0 ? mine : cited, carried, subject, facts.said, findingsBefore);
        });
        const from = sentenceAt + at;
        statements.push({ from, to: from + clause.length, claims: stated, checks: [...facts.named], cited: cited.filter((x) => x.role !== 'compared').map((x) => x.id) });
        subjectBefore = subject;
        if (ownFindings.length > 0) findingsBefore = ownFindings;
      }
    }
    carryIntoList = last.trim().endsWith(':') ? context : [];
  }
  return statements;
}

function nearest(claims: ClaimAt[], at: number): ClaimAt {
  let best = claims[0]!;
  for (const c of claims) if (Math.abs(c.at - at) < Math.abs(best.at - at)) best = c;
  return best;
}

/** The note markUnverified adds, so it can be left out where the reply is reused. */
const UNVERIFIED_NOTE = /\n*\(Not checked against the records: \d+ statement\(s\) about a verdict or a resolution cite no record sent with this question\.\)$/;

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
