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
type Claim = 'pass' | 'fail' | 'skipped' | 'fixed' | 'resolved' | 'open';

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
 * resolution, not a negation. "Open" is a claim only after a verb ("is open", "still open"):
 * "1 open finding" states nothing.
 */
const CLAIM_TOKEN = /\b(?:no longer (?:flagged|reported)|un(?:fixed|resolved)|pass(?:es|ed|ing)?|fail(?:s|ed|ing)?|skipped|fixed|resolved|reopened|open)\b/gi;
/** Whether a piece of text may state an outcome at all: used to decide where a sentence splits. */
const MAY_CLAIM = /\b(?:no longer (?:flagged|reported)|un(?:fixed|resolved)|pass(?:es|ed|ing)?|fail(?:s|ed|ing)?|skipped|fixed|resolved|reopened|open)\b/i;
/** Simple negations read as the opposite claim: "did not pass", "hasn't been fixed", "no longer fails", "stopped passing". */
const NEGATED_BEFORE = /(?:\b(?:not|never|no longer|stopped)|n't)\s+(?:(?:yet|been|be|being|ever|verified|really|actually|have|has|had|still|was|were|is|are)\s+)*$/i;
/** "Nothing failed", "none of the checks passed", "neither check failed": the opposite claim, of every check. */
const NONE_BEFORE =
  /\b(?:nothing|(?:none|neither)(?:\s+of\s+(?:the|its|these|those|them|both|all|their))?(?:\s+[a-z-]+)?|no\s+(?:[a-z-]+\s+)?(?:checks?|assertions?|tests?))\s+(?:(?:has|have|had|was|were|did|does|do|ever|yet|been|is|are)\s+)*$/i;
/** What makes "open" a claim: "is open", "still open", "is not open", "isn't open". */
const OPEN_BEFORE = /(?:\b(?:is|are|was|were|remains?|remained|stays?|stayed|still)|n't)\s+(?:(?:still|not|no longer|never|yet|currently|now)\s+)*$/i;
const NEGATIVE = /\b(?:not|never|no longer)\b|n't/i;
/** "Was not fixed until [run]" says it was fixed then: a negation this reading would get backwards. */
const UNTIL = /\b(?:until|till|before)\b/i;
/** Any negation or condition left after the ones read above: the claims beside it cannot be read. */
const NEGATION = /\b(?:not|no|never|neither|nor|without|cannot|nothing|none)\b|n't\b|\bunless\b|\bif\b/i;
/** An answer word opening a clause ("No, it is still open."): it answers a question, it negates nothing. */
const ANSWER_WORD = /^\s*(?:yes|no|nope|partly|partially)\s*[,.:;!-]/i;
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
  /** Set when the records are of all of a user's projects. Without it no repository name is read. */
  repositories?: RepositoryNames;
}

type SuppliedFinding = SuppliedRecords['findings'][number];

/**
 * How a reply names the user's repositories, when it can be about more than one project.
 * `mark` puts `repositoryMark(i)` in place of each name, where `projects[i]` holds the ids of
 * the projects that name can stand for (several can share the part after the slash).
 */
export interface RepositoryNames {
  projects: ReadonlyArray<readonly string[]>;
  mark: (text: string) => string;
}

/**
 * What stands for a repository's name while claims are read, so that no word of the name is read
 * as a claim, a negation or a check. The private-use characters keep it apart from any real word.
 */
export function repositoryMark(index: number): string {
  return `\uE000p${index}p\uE001`;
}
const REPOSITORY_MARK = /\uE000p(\d+)p\uE001/g;
const MARK_CHARS = /[\uE000\uE001]/g;
/** A name between a comparing word and the run it cites: "unlike demo/blog's [run]", "than demo/blog in [run]". */
const MARK_BEFORE_ID = /\uE000p\d+p\uE001(?:'s)?[`*"_]*\s*(?:(?:in|on|at)\s+)?/g;
/** A repository named after these is what the statement compares with, not what it is about. */
const NAME_COMPARED = /\b(?:compared (?:with|to)|than|unlike|versus|vs\.?|relative to|against|apart from|except(?: for)?)\s+(?:(?:in|for|on|the|project|repository|repo)\s+)*[[(`*"_]*$/i;
/** A line that is only a repository's name, as a heading for what follows. */
const NAME_HEADING = /^\W*(?:(?:in|for|the|project|repository|repo)\W+)*\uE000p\d+p\uE001(?:\s+(?:project|repository|repo))?[^\w\uE000]*$/i;
/** Words that make a statement a wish, a plan or a count of none. The named project's records are not held against it. */
const NOT_ASSERTED = /\b(?:would|should|could|can|may|might|must|will|shall|needs?|once|when|whenever|until|till|unless|before|after|so that|to (?:be|pass|get|have|make|keep)|0|zero|open[ -]source)\b/i;
/** A sentence that says what was said before of another repository too: "The same goes for demo/shop." */
const SAME_AGAIN = /\bsame (?:goes|is true|applies|holds|result|story|for|with|in)\b|\b(?:likewise|similarly)\b/i;
/** With several repositories named, words that say the claim is not about each of them. */
const NOT_EACH = /\b(?:first|second|former|latter|respectively|other|only|one|either|or)\b/i;

/** The names in a clause that its claims are about, as indexes into `RepositoryNames.projects`. */
function namedIn(text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(REPOSITORY_MARK)) {
    if (!NAME_COMPARED.test(text.slice(Math.max(0, m.index - 40), m.index))) out.add(Number(m[1]));
  }
  return [...out];
}

export interface ClaimCheck {
  /** Statements about an outcome that a record they cite shows otherwise. */
  contradicted: number;
  /** Statements about an outcome that cite no record sent with this question, or none that settles it. */
  unverified: number;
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

/** Whitespace runs collapsed (lines kept, blank lines kept as one), so every pattern below sees short gaps. */
function collapseSpace(text: string): string {
  return text
    .replace(/\u2019/g, "'")
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, (gap) => (gap.indexOf('\n') !== gap.lastIndexOf('\n') ? '\n\n' : '\n'));
}

/** `named`: whether repository names in the text have been replaced by their marks. */
function citedIn(text: string, named: boolean): Cited[] {
  const out: Cited[] = [];
  const pattern = new RegExp(ID_SOURCE, 'g');
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    const before = named ? text.slice(Math.max(0, m.index - 80), m.index).replace(MARK_BEFORE_ID, '').slice(-40) : text.slice(Math.max(0, m.index - 40), m.index);
    out.push({ id: m[0], at: m.index, role: COMPARED_BEFORE.test(before) ? 'compared' : SINCE_BEFORE.test(before) ? 'since' : 'about' });
  }
  return out;
}

/** Splits a sentence into clauses (see CLAUSE_SPLIT). Linear: each piece is tested once. */
function clausesOf(sentence: string): string[] {
  const parts = sentence.split(CLAUSE_SPLIT);
  const clauses: string[] = [];
  let current = parts[0] ?? '';
  let currentClaims = MAY_CLAIM.test(current);
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const delimiter = parts[i]!;
    const piece = parts[i + 1]!;
    const pieceClaims = MAY_CLAIM.test(piece);
    const split = piece.trim() !== '' && currentClaims && (!SOFT_SPLIT.test(delimiter) || pieceClaims || ELIDED_START.test(piece) || ELIDED_END.test(piece));
    if (split) {
      clauses.push(current);
      current = piece;
      currentClaims = pieceClaims;
    } else {
      current += delimiter + piece;
      currentClaims ||= pieceClaims;
    }
  }
  clauses.push(current);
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
 * - Questions are not claims, but their ids are carried to the answer that follows.
 * - A sentence is split into clauses (CLAUSE_SPLIT); each is read alone. A clause that only
 *   repeats the claim before it ("the logging finding was too") carries that claim onto its
 *   own records. Within a clause with several claims, each id belongs to the nearest one.
 * - A finding supports what its status supports (STATUS_SUPPORTS). For "fixed" or "resolved"
 *   with a run cited too, the finding must have been resolved in that run.
 * - A run cited alone supports "fixed" or "resolved" when a finding resolved in it, with a status
 *   that supports the claim, matches the problem the clause names (or, when it names none, the
 *   finding cited just before). A run that resolved no such finding contradicts it.
 * - A run supports a verdict through the checks the clause names: by exact title or id, else by
 *   the distinctive words of a check's title or id ("the cookie check"); else the checks of the
 *   findings the clause cites; else those of the clause before. With none, a run whose checks
 *   all had one outcome supports that outcome; a run with mixed outcomes settles nothing,
 *   unless the clause speaks of every check ("both passed"), which it then contradicts.
 *
 * With `supplied.repositories`, a statement that names a repository rests on that project's records
 * only (judgeNamed); one that names none is read as above. A clause without a name of its own
 * takes the one before it in the sentence, or the heading it stands under.
 *
 * Linear in the length of the text; past MAX_CHECKED_CHARS the rest counts as one unverified
 * statement if it may state an outcome.
 */
export function checkOutcomeClaims(text: string, supplied: SuppliedRecords): ClaimCheck {
  const runs = new Map(supplied.reports.map((r) => [r.run.id, r]));
  const findings = new Map(supplied.findings.map((f) => [f.id, f]));
  const result: ClaimCheck = { contradicted: 0, unverified: 0 };
  const { repositories } = supplied;
  const marked = (t: string) => (repositories ? repositories.mark(t) : t);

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
  for (const f of supplied.findings) if (f.title) names.add(marked(f.title).toLowerCase());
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
      // Checks with different outcomes: one outcome cannot be said of them all.
      return c.every ? 'contradicts' : 'unknown';
    }
    if (!said) return 'supports';
    if (outcomes.size === 1) return 'contradicts';
    return c.every ? 'contradicts' : 'unknown';
  };

  const findingOutcome = (f: SuppliedFinding, c: ClaimAt): Verdict => {
    if (c.claim === 'skipped') return 'unknown';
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
    const cited = citedIn(clause, repositories !== undefined);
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
    const cleaned = masked.join('');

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
      else if (token.startsWith('un')) add(token === 'unfixed' ? 'fixed' : 'resolved', true, m.index);
      else if (token === 'reopened') add('open', false, m.index);
      else if (token === 'open') {
        const verb = OPEN_BEFORE.exec(before);
        if (verb) add('open', NEGATIVE.test(verb[0]), windowStart + verb.index);
      } else {
        const claim: Claim = token.startsWith('pass') ? 'pass' : token.startsWith('fail') ? 'fail' : (token as Claim);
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

  /** What each record the claim is about says of it. `resolvedIn` are the citations read for the run of a fix. */
  const verdictsOf = (c: ClaimAt, cited: Cited[], subject: Set<string> | null, said: Set<string>, before: SuppliedFinding[], resolvedIn = cited): Verdict[] => {
    const aboutRuns: RunReport[] = [];
    const inRuns: string[] = [];
    const aboutFindings: SuppliedFinding[] = [];
    for (const x of cited) {
      if (x.role === 'compared') continue;
      const report = runs.get(x.id);
      if (report) {
        const about = x.role === 'since' ? (newest.get(report.run.projectId) ?? report) : report;
        if (!aboutRuns.includes(about)) aboutRuns.push(about);
        continue;
      }
      const finding = findings.get(x.id);
      if (finding && !aboutFindings.includes(finding)) aboutFindings.push(finding);
    }
    for (const x of resolvedIn) if (x.role === 'about' && runs.has(x.id) && !inRuns.includes(x.id)) inRuns.push(x.id);
    if (c.claim === 'fixed' || c.claim === 'resolved' || c.claim === 'open') {
      if (aboutFindings.length > 0) return aboutFindings.map((f) => findingResolution(f, c, inRuns));
      return c.claim !== 'open' && !c.negated ? inRuns.map((id) => runResolution(runs.get(id)!, c, said, before)) : [];
    }
    if (aboutRuns.length > 0) return aboutRuns.map((r) => runOutcome(r, c, subject));
    return aboutFindings.map((f) => findingOutcome(f, c));
  };

  const judge = (c: ClaimAt, cited: Cited[], carried: boolean, subject: Set<string> | null, said: Set<string>, before: SuppliedFinding[]) => {
    const verdicts = verdictsOf(c, cited, subject, said, before);
    if (verdicts.includes('contradicts') && !carried) result.contradicted += 1;
    else if (verdicts.length === 0 || verdicts.some((v) => v !== 'supports')) result.unverified += 1;
  };

  const projectOf = (id: string): string | undefined => runs.get(id)?.run.projectId ?? findings.get(id)?.projectId;

  /**
   * Whether the records sent of these projects show the claim to be wrong, whatever it cites:
   * there are records that could settle it, and every one of them shows otherwise. When an
   * older run did show it, the statement may be about that run.
   */
  const shownOtherwise = (c: ClaimAt, ids: readonly string[], subject: Set<string> | null, said: Set<string>): boolean => {
    let verdicts: Verdict[];
    if (c.claim === 'fixed' || c.claim === 'resolved' || c.claim === 'open') {
      const own = supplied.findings.filter((f) => f.projectId !== undefined && ids.includes(f.projectId));
      const worded = own.filter((f) => [...problemWords.get(f)!].some((w) => said.has(w)));
      // Without words of a problem: the findings of the check spoken of, when there is one. None
      // of those among the records sent leaves nothing to hold against the claim.
      const meant = worded.length > 0 ? worded : own.filter((f) => !subject || (f.check !== undefined && subject.has(f.check)));
      verdicts = meant.map((f) => findingResolution(f, c, []));
    } else {
      const own = supplied.reports.filter((r) => ids.includes(r.run.projectId));
      const settling = own.filter((r) => r.run.state === 'failed' || r.checks.some((check) => !subject || subject.has(check.checkId)));
      verdicts = settling.map((r) => runOutcome(r, c, subject));
    }
    return verdicts.length > 0 && verdicts.every((v) => v === 'contradicts');
  };

  /**
   * Judges a claim about named repositories. Each of them needs a record of its own that
   * supports the claim. A record of a project the sentence does not name supports nothing, and
   * leaves the claim unverified even beside one that does.
   */
  const judgeNamed = (
    c: ClaimAt,
    about: { names: number[]; inSentence: number[]; inherited: boolean; clause: string },
    from: { cited: Cited[]; carried: boolean; own: boolean },
    subject: Set<string> | null,
    said: Set<string>,
    before: SuppliedFinding[],
  ) => {
    const idsOf = (name: number) => repositories!.projects[name] ?? [];
    const cited = from.cited.filter((x) => x.role !== 'compared');
    const inSentence = new Set([...about.names, ...about.inSentence].flatMap(idsOf));
    const foreign = cited.filter((x) => projectOf(x.id) !== undefined && !inSentence.has(projectOf(x.id)!));
    // A cited record that was not sent may show what is said: then nothing is held against it.
    const unsent = !from.carried && cited.some((x) => projectOf(x.id) === undefined);
    const mayContradict = !unsent && !(about.inherited && from.own) && !NOT_ASSERTED.test(about.clause) && !(about.names.length > 1 && NOT_EACH.test(about.clause));

    let contradicted = false;
    let unverified = !from.carried && foreign.length > 0;
    let anyOwn = false;
    for (const name of about.names) {
      const ids = idsOf(name);
      const own = cited.filter((x) => ids.includes(projectOf(x.id) ?? ''));
      const ownBefore = before.filter((f) => ids.includes(f.projectId ?? ''));
      // A finding said to be fixed in another project's run was not: that run is read with it.
      const resolvedIn = !from.carried && own.some((x) => findings.has(x.id)) ? cited : own;
      const verdicts = verdictsOf(c, own, subject, said, ownBefore, resolvedIn);
      if (own.length > 0) anyOwn = true;
      if (!from.carried && verdicts.includes('contradicts')) contradicted = true;
      else if (verdicts.length > 0 && verdicts.every((v) => v === 'supports')) continue;
      else {
        unverified = true;
        if ((own.length === 0 || from.carried) && mayContradict && shownOtherwise(c, ids, subject, said)) contradicted = true;
      }
    }
    // The only records cited are another project's. They cannot support the claim, but a claim
    // that they too show to be wrong is wrong whichever project it is about.
    if (!anyOwn && from.own && verdictsOf(c, cited, subject, said, before).includes('contradicts')) contradicted = true;
    if (contradicted) result.contradicted += 1;
    else if (unverified) result.unverified += 1;
  };

  let body = collapseSpace(text);
  if (repositories) body = marked(body.replace(MARK_CHARS, ' '));
  if (body.length > MAX_CHECKED_CHARS) {
    const lastBreak = Math.max(body.lastIndexOf('\n', MAX_CHECKED_CHARS), body.lastIndexOf('. ', MAX_CHECKED_CHARS) + 1);
    const cut = lastBreak > MAX_CHECKED_CHARS / 2 ? lastBreak : MAX_CHECKED_CHARS;
    if (MAY_CLAIM.test(body.slice(cut))) result.unverified += 1;
    body = body.slice(0, cut);
  }

  const findingsOf = (cited: Cited[]) => cited.map((x) => findings.get(x.id)).filter((f): f is SuppliedFinding => f !== undefined);
  let carryIntoList: Cited[] = [];
  let headingBefore: number[] = [];
  for (const paragraph of body.split('\n\n')) {
    const lines = paragraph.split('\n').filter((l) => l.trim() !== '');
    const isList = lines.length > 0 && lines.every((l) => LIST_ITEM.test(l));
    let context: Cited[] = isList ? carryIntoList : [];
    let last = '';
    let lastClaims: ClaimAt[] = [];
    let heading = headingBefore;
    headingBefore = [];
    for (const sentence of paragraph.split(SENTENCE_BREAK)) {
      if (!sentence.trim()) continue;
      last = sentence;
      headingBefore = [];
      if (repositories && NAME_HEADING.test(sentence)) headingBefore = heading = namedIn(sentence);
      const namedInSentence = repositories ? namedIn(sentence) : [];
      let names = heading;
      const own = citedIn(sentence, repositories !== undefined).filter((x) => x.role !== 'compared');
      const previous = context;
      if (own.length > 0) context = own;
      if (sentence.trim().endsWith('?')) continue; // a question is not a claim
      let subjectBefore: Set<string> | null = null;
      let findingsBefore = findingsOf(previous);
      for (const clause of clausesOf(sentence)) {
        const facts = read(clause);
        const ownNames = repositories ? namedIn(clause) : [];
        if (ownNames.length > 0) names = ownNames;
        const namesInherited = ownNames.length === 0;
        const ownFindings = findingsOf(facts.cited.filter((x) => x.role !== 'compared'));
        let subject: Set<string> | null = facts.named.size > 0 ? facts.named : null;
        if (!subject && ownFindings.some((f) => f.check)) subject = new Set(ownFindings.flatMap((f) => (f.check ? [f.check] : [])));
        if (!subject && !facts.every) subject = subjectBefore;
        const claims = facts.claims.length > 0 ? facts.claims : facts.elided || (ownNames.length > 0 && SAME_AGAIN.test(clause)) ? lastClaims.map((c) => ({ ...c, every: facts.every, at: 0 })) : [];
        if (claims.length > 0) {
          lastClaims = claims;
          let cited = facts.cited;
          let carried = false;
          if (cited.length === 0) cited = own.length > 0 ? own : ((carried = true), context);
          for (const c of claims) {
            if (facts.unread) {
              result.unverified += 1;
              continue;
            }
            // Within a clause with several claims, an id of the clause belongs to the nearest one;
            // a claim nearest to none is read against them all.
            const mine = claims.length > 1 && cited === facts.cited ? cited.filter((x) => nearest(claims, x.at) === c) : cited;
            const judged = mine.length > 0 ? mine : cited;
            if (names.length === 0) judge(c, judged, carried, subject, facts.said, findingsBefore);
            else {
              const about = { names, inSentence: namedInSentence, inherited: namesInherited, clause };
              judgeNamed(c, about, { cited: judged, carried, own: cited === facts.cited }, subject, facts.said, findingsBefore);
            }
          }
        }
        subjectBefore = subject;
        if (ownFindings.length > 0) findingsBefore = ownFindings;
      }
    }
    carryIntoList = last.trim().endsWith(':') ? context : [];
  }
  return result;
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
