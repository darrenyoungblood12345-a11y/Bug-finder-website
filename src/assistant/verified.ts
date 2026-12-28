import { CHECK_CATALOG, catalogTitle } from '../checks/catalog.ts';
import type { RunReport } from '../core/types.ts';
import { RESOLVED_EVENTS } from '../reviews/reconcile.ts';
import { FUNCTION_WORDS } from './claim-words.ts';
import { eitherWay, shownOutcome } from './shown.ts';
import { isLegacyInputPass } from './legacy-input.ts';

/**
 * The strict half of the claim check: which clauses of a reply the records show to be true.
 *
 * It is a small grammar, not a word search. A clause is split into parts (cited runs, cited
 * findings, a check, a repository, one claim), every character of it must belong to a part, and
 * the parts must stand in one of the orders in SHAPES. There is one place for records per kind
 * in each order, so every record cited is one the claim is held against. Anything else, one
 * unknown word or two claims in a clause included, is not read, and a clause that is not read
 * is never shown as checked.
 *
 * Whether a clause is false is decided elsewhere (citations.ts), with other rules: failing to
 * be read here says nothing about that.
 */

export interface VerifiableFinding {
  id: string;
  status: string;
  resolvedRunId: string | null;
  check?: string;
  title?: string;
  firstRunId?: string;
  lastSeenRunId?: string;
  /**
   * Set while the finding is unresolved and its owner has marked it as not a problem. Two things are
   * so then: no check shows it fixed, and nobody counts it as open. So "is open" is not all of it.
   */
  markedNotAProblem?: unknown;
  /** Its whole history, oldest first. Without it nothing is known of what the finding was before. */
  events?: ReadonlyArray<{ type: string; runId: string; invalidated?: boolean }>;
}

/**
 * Whether the finding's history shows it resolved at some time, or by one of these runs. Null
 * when the history is not at hand, and when all it has is a resolution that was withdrawn because
 * the evidence did not show it: that is neither a fix nor the lack of one. The status alone never
 * says: a finding that is open can have been resolved and opened again.
 */
export function everResolved(f: VerifiableFinding, inRuns: readonly string[] = []): boolean | null {
  if (!f.events || f.events.length === 0) return null;
  const recorded = f.events.filter((e) => (RESOLVED_EVENTS as ReadonlySet<string>).has(e.type));
  const resolved = recorded.filter((e) => e.invalidated !== true);
  if (resolved.length === 0 && (recorded.length > 0 || f.status === 'verification_required')) return null;
  if (resolved.length > 0) return inRuns.length === 0 || resolved.some((e) => inRuns.includes(e.runId));
  // Resolved or opened again without an event that says by which run.
  return f.status !== 'open' || f.events.some((e) => e.type === 'reopened') ? (inRuns.length === 0 ? true : null) : false;
}

/** What a verified clause claims, and the ids of every record it was held against. */
export interface Verified {
  claim: Predicate;
  restsOn: string[];
}

type Predicate =
  | 'pass'
  | 'fail'
  | 'not_pass'
  | 'not_fail'
  | 'skipped'
  | 'flagged'
  | 'nothing_flagged'
  | 'well'
  | 'not_well'
  | 'found'
  | 'no_failures'
  | 'open'
  | 'was_open'
  /** "Has not been fixed", "not yet resolved": of all the time up to now, not of how it stands. */
  | 'never_resolved'
  | 'fixed'
  | 'resolved'
  | 'first_seen'
  | 'last_seen'
  /** "Marked as not a problem". */
  | 'set_aside'
  /** A text the cited record itself stores, word for word. */
  | 'recorded';

// Stand-ins for what is not ordinary words. A reply that holds one of these itself is not read.
const RUN = '\u0001';
const FINDING = '\u0002';
const CHECK = '\u0003';
const TITLE = '\u0004';
const REPOSITORY = '\u0005';
const CONTROL = /[\u0000-\u0008\u000b-\u001f]/;
/** What the personal agent's reader puts in place of a repository's name, alone or in its address. */
const NAMED = /(?:https?:\/\/[\w.-]+\/)?(?<![\w/.-])xx(?![\w/-]|\.\w)|https?:\/\/[\w.-]+\/xx(?![\w/-]|\.\w)/g;

const oneOf = (words: readonly string[]) => `(?:${words.join('|')})`;
const THE = `(?:${oneOf(FUNCTION_WORDS.determiners)} )?`;
const IN = oneOf(FUNCTION_WORDS.prepositions);
const BE = oneOf(FUNCTION_WORDS.be);
const HAVE = oneOf(FUNCTION_WORDS.have);
const RUN_NOUN = `(?:${oneOf(FUNCTION_WORDS.runNouns)} )?`;
const TROUBLE = '(?:problem|issue|concern|suspicion)s?';
const JOINED = '(?: ?, and | ?, ?| and | )';
const RUNS = `${THE}${RUN_NOUN}${RUN}(?:${JOINED}${THE}${RUN_NOUN}${RUN})*`;
const FINDINGS = `(?:(both) )?(?:${THE}((?:[a-z]+ ){0,3}?)${oneOf(FUNCTION_WORDS.findingNouns)} )?${FINDING}(?:${JOINED}(?:${THE}finding )?${FINDING})*`;

interface Phrase {
  says: Predicate;
  words: RegExp;
}
const phrase = (says: Predicate, words: string): Phrase => ({ says, words: new RegExp(`(?:${words})(?![\\w'-])`, 'y') });
/** Every claim there is, the longer ones before those they start with. */
const PHRASES: readonly Phrase[] = [
  phrase('first_seen', `(?:${BE} )?first (?:seen|reported|flagged)|(?:${BE} )?opened`),
  phrase('last_seen', `(?:${BE} )?last seen`),
  phrase('never_resolved', `(?:is|are) not yet (?:fixed|resolved|closed)|(?:is|are) not (?:fixed|resolved|closed) yet|(?:has|have) not (?:yet )?been (?:fixed|resolved|closed)(?: yet)?`),
  phrase('set_aside', `(?:${BE} |${HAVE} been )?(?:marked|set aside)(?: by (?:you|the user))? as not a problem(?: by (?:you|the user))?`),
  phrase('open', `(?:is|are) not (?:fixed|resolved|closed)`),
  phrase('open', `(?:(?:is|are) )?(?:unresolved|unfixed)|(?:(?:is|are) (?:still )?|remains? |still )?open`),
  phrase('was_open', '(?:was|were) open'),
  phrase('resolved', `(?:is|are) (?:not|no longer) open|(?:${BE} )?no longer flagged`),
  phrase('fixed', `(?:${BE} |${HAVE} (?:been )?)?(?:verified )?fixed`),
  phrase('resolved', `(?:${BE} |${HAVE} (?:been )?)?(?:resolved|closed)`),
  phrase('no_failures', `(?:there (?:is|are|was|were) )?no failures|nothing failed`),
  phrase('nothing_flagged', `nothing (?:(?:is|was|has been) )?flagged|flagged (?:nothing|no (?:problems|issues|concerns|suspicions|findings))`),
  phrase('well', `(?:there (?:is|are|was|were) )?no (?:problems|issues|concerns)(?: (?:(?:is|are|was|were) )?(?:found|reported))?|(?:found|reported) (?:nothing|no (?:problems|issues|concerns))`),
  phrase('not_well', `${BE} not (?:clean|successful)`),
  phrase('well', `(?:${BE} )?(?:clean|green|fine|ok|okay|successful)`),
  phrase('flagged', `flagged (?:an? )?${TROUBLE}`),
  phrase('found', `(?:found|reported) (?:an? )?${TROUBLE}`),
  phrase('skipped', `(?:${BE} )?skipped|${BE} not run|did not run`),
  phrase('not_pass', `did not pass|${HAVE} not passed`),
  phrase('not_fail', `did not fail|${HAVE} not failed`),
  phrase('pass', `(?:${HAVE} )?passed|pass(?:es)?`),
  phrase('fail', `(?:${HAVE} )?failed|fails?`),
];

const EVERY_CHECK = `(?:(all|both|every|each)(?: of)? ${THE}(lab )?checks?|(none of|neither|no) ${THE}checks?)`;
const NAMED_CHECK = `${THE}(?:"?${CHECK}"?(?: check)?|((?:[a-z]+ ){1,3}?)(?:check|review))`;
const sticky = (source: string) => new RegExp(`${source}(?![\\w'-])`, 'y');
/** The parts of a clause besides its claim, by the letter they have in SHAPES. */
const PARTS: ReadonlyArray<[string, RegExp]> = [
  ['F', sticky(FINDINGS)],
  ['L', sticky(`${IN} ${RUNS}`)],
  ['R', sticky(RUNS)],
  ['i', sticky('it')],
  ['b', sticky('by')],
  ['Q', sticky(EVERY_CHECK)],
  ['C', sticky(NAMED_CHECK)],
  ['N', sticky(REPOSITORY)],
  ['T', new RegExp(`"?${TITLE}"?`, 'y')],
  [':', /:|[-\u2013\u2014](?= )/y],
  [',', /,/y],
];

/** The orders a clause may have. V is the claim. L is "in [run_...]", R a run without the "in". */
const OF_FINDINGS = new Set(['FV', 'FVL', 'FVR', 'LFV', 'L,FV', 'F:V', 'F:VL', 'V:F', 'RVF', 'FT', 'F:T']);
const OF_CHECKS = new Set(['CVL', 'CVR', 'LCV', 'L,CV', 'R:CV', 'CLV', 'CV', 'C:V', 'C:VL', 'RVC', 'NVC', 'NVCL', 'NVCR', 'LNVC', 'L,NVC', 'VC', 'VCL', 'VbCL', 'VbC']);
const OF_RUNS = new Set(['RV', 'R:V', 'NVL', 'NVR', 'LNV', 'L,NV']);
/** Without a subject of its own: "nothing failed in [run_...]", or the subject of the clause before it. */
const WITHOUT_SUBJECT = new Set(['V', 'VL', 'VR', 'iV', 'iVL', 'iVR', 'LV', 'L,V', 'LiV', 'L,iV']);
const STANDS_WITHOUT_SUBJECT: ReadonlySet<Predicate> = new Set<Predicate>(['no_failures', 'nothing_flagged', 'well']);

/** Words that would say something of a record if a check's name were built from them. */
const NO_NAME = new Set(['is', 'in', 'of', 'out', 'not', 'the', 'a', 'stays', 'user', 'check', 'checks', 'review']);
const CONTRACTED: ReadonlyArray<[RegExp, string]> = [[/\b(is|are|was|were|has|have|had|did)n't\b/g, '$1 not']];
const ID = /\[?(?<![a-z0-9_])((?:run|fnd)_[0-9a-z]{8,40})(?![a-z0-9_])\]?/g;
/** The shortest recorded text a reply can be said to repeat. */
const MIN_RECORDED = 12;

function stem(word: string): string {
  return word.replace(/(?:ging|ged|ing|ed|s)$/, (end, offset: number) => (offset >= 3 ? '' : end));
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== '' && !NO_NAME.has(w));
}

interface Parsed {
  shape: string;
  says: Predicate | null;
  /** The claim as written, to tell "fixes" said of a run from "was fixed". */
  said: string;
  runs: string[];
  findings: string[];
  /** The check named: its exact id, or the words it is called by. */
  check: { id: string } | { words: string[] } | null;
  every: { of: 'all' | 'none'; lab: boolean; two: boolean } | null;
  title: string | null;
}

/** What a clause of the same sentence leaves for the ones after it. */
interface Before {
  subject: Pick<Parsed, 'findings' | 'check' | 'every'> & { ofRun: boolean };
  says: Predicate | null;
  /** The check that the subject turned out to be, so that "it" cannot become another one. */
  checkId: string | null;
}

export interface SentenceClause {
  text: string;
  /** What stands between this clause and the one before it. */
  joinedBy: string;
}

export interface Verifier {
  /** For each clause of a sentence, what it was verified to say, or null. */
  sentence(clauses: readonly SentenceClause[], question?: string): Array<Verified | null>;
  /** Whether the records show that this is the right answer to a question asked in one sentence. */
  answer(question: string, yes: boolean): Verified | null;
}

const JOINS = new RegExp(`^(?:\\s*;\\s*|,?\\s+${oneOf(FUNCTION_WORDS.joins)}\\s+|,\\s+|\\s+[-\u2013\u2014]\\s+)$`, 'i');
const BECAUSE = /^,?\s+because\s+$/i;

export function createVerifier(reports: readonly RunReport[], findingList: readonly VerifiableFinding[]): Verifier {
  const runs = new Map(reports.map((r) => [r.run.id, r]));
  const findings = new Map(findingList.map((f) => [f.id, f]));
  const checkIds = new Set<string>(CHECK_CATALOG.map((e) => e.ref.id));
  for (const r of reports) for (const c of r.checks) checkIds.add(c.checkId);
  // Longest first, so that no name is read as a shorter one inside it.
  const checkNames = [...checkIds].flatMap((id) => [...new Set([id.toLowerCase(), catalogTitle(id).toLowerCase()])].map((name) => ({ name, id }))).sort((a, b) => b.name.length - a.name.length);
  const nameWords = new Map([...checkIds].map((id) => [id, new Set(wordsOf(`${id} ${catalogTitle(id)}`).map(stem))]));

  const parse = (raw: string): Parsed | null => {
    if (CONTROL.test(raw)) return null;
    const ids: string[] = [];
    let text = ` ${raw.toLowerCase()} `.replace(ID, (_, id: string) => {
      ids.push(id);
      return id.startsWith('run_') ? RUN : FINDING;
    });
    const row = /^\s*\|([^|]+)\|([^|]+)\|\s*$/.exec(text);
    // A record listed twice says nothing more, so such a list is not a plain statement.
    if (new Set(ids).size !== ids.length) return null;
    if (row) text = `${row[1]!.trim()}: ${row[2]!.trim()}`;
    text = text.replace(/[*`]/g, '').replace(/\b(verified|no|nothing)_(fixed|longer|flagged)(?:_(flagged))?\b/g, (all) => all.replace(/_/g, ' '));
    text = text.replace(/(?<![a-z0-9])_|_(?![a-z0-9])/g, '').replace(/^\s*[-\u2022]\s+/, '');
    for (const [from, to] of CONTRACTED) text = text.replace(from, to);
    const cited = ids.map((id) => findings.get(id)).filter((f) => f !== undefined);
    const titles = [...new Set(cited.map((f) => f.title?.toLowerCase() ?? '').filter((t) => t.length >= 4))];
    let title: string | null = null;
    // A title is a name only beside its own finding, at the end; SHAPES says where.
    for (const t of titles) if (text.includes(t)) [title, text] = [t, text.replace(t, TITLE)];
    let check: Parsed['check'] = null;
    for (const { name, id } of checkNames) {
      const at = text.indexOf(name);
      if (at === -1 || /[\w-]/.test(text.charAt(at - 1)) || /[\w-]/.test(text.charAt(at + name.length))) continue;
      text = text.slice(0, at) + CHECK + text.slice(at + name.length);
      check = { id };
      break;
    }
    text = text.replace(NAMED, REPOSITORY);
    // "In demo/shop, ...", "demo/shop: ...", "... for demo/shop": whose records are cited is held against the name in claims.ts.
    text = text
      .replace(new RegExp(`^\\s*(?:(?:in|for) ${REPOSITORY},?|${REPOSITORY} ?:)(?= )`), ' ')
      .replace(new RegExp(`,? (?:in|for|of) ${REPOSITORY}(?=[ ,.:]|$)`, 'g'), '')
      .replace(new RegExp(`${REPOSITORY}'s `, 'g'), 'the ');
    text = text.replace(new RegExp(`\\(\\s*((?:in )?[${RUN}${FINDING}](?:${JOINED}[${RUN}${FINDING}])*)\\s*\\)`, 'g'), '$1');
    text = text.replace(/\s+/g, ' ').trim().replace(/\s*[.!]$/, '');

    const out: Parsed = { shape: '', says: null, said: '', runs: ids.filter((id) => id.startsWith('run_')), findings: ids.filter((id) => id.startsWith('fnd_')), check: null, every: null, title };
    for (let at = 0; at < text.length; ) {
      if (text.charAt(at) === ' ') {
        at += 1;
        continue;
      }
      if (out.shape.length > 5) return null;
      let next = 0;
      for (const { says, words } of PHRASES) {
        words.lastIndex = at;
        const m = words.exec(text);
        if (!m) continue;
        if (out.says !== null) return null;
        [out.says, out.said, next] = [says, m[0], m[0].length];
        out.shape += 'V';
        break;
      }
      for (const [letter, pattern] of next > 0 ? [] : PARTS) {
        pattern.lastIndex = at;
        const m = pattern.exec(text);
        if (!m) continue;
        next = m[0].length;
        out.shape += letter === 'Q' ? 'C' : letter;
        if (letter === 'F') {
          if (m[1] && new Set(out.findings).size !== 2) return null;
          const called = (m[2] ?? '').split(' ').filter((w) => w !== '').map(stem);
          // "The cookie finding [fnd_...]": words of the check that found it, or nothing.
          if (!out.findings.every((id) => called.every((w) => nameWords.get(findings.get(id)?.check ?? '')?.has(w)))) return null;
        } else if (letter === 'Q') out.every = { of: m[3] ? 'none' : 'all', lab: m[2] !== undefined, two: m[1] === 'both' || m[3] === 'neither' };
        else if (letter === 'C') out.check = m[1] === undefined ? check : { words: m[1].trim().split(' ') };
        break;
      }
      if (next === 0) return null;
      at += next;
    }
    return out;
  };

  /** Said of how a finding stands, without a word that is only about a fix. */
  const saysOnlyOpen = (p: Parsed) => ['open', 'never_resolved'].includes(p.says!) && !/fixed/.test(p.said);

  /** Whether the finding's record shows this. Null when it settles neither yes nor no. `setAsideToo`: the same sentence says that these are marked as not a problem. */
  const ofFinding = (f: VerifiableFinding, p: Parsed, inRuns: readonly string[], setAsideToo: ReadonlySet<string> | 'all'): boolean | null => {
    if (f.markedNotAProblem) {
      // "Still open" alone reads as something left to do, and "not open any more" as a fix.
      if (saysOnlyOpen(p) && setAsideToo !== 'all' && !setAsideToo.has(f.id)) return null;
      if (p.says === 'resolved' && /open/.test(p.said)) return null;
    }
    /** Not so now. That it never was is another matter, which the past tense and a named run ask about. */
    const notNow = () => ((inRuns.length === 0 && /^(?:is|are) /.test(p.said)) || everResolved(f, inRuns) === false ? false : null);
    const everyRunIs = (...ids: Array<string | null | undefined>) => inRuns.every((id) => ids.includes(id));
    switch (p.says) {
      case 'open':
        if (f.status === 'verification_required') return inRuns.length === 0 ? true : null;
        if (f.status !== 'open') return false;
        return everyRunIs(f.firstRunId, f.lastSeenRunId) ? true : null;
      case 'was_open':
        // Without a run it would say that the finding is not open now.
        return inRuns.length > 0 && everyRunIs(f.firstRunId, f.lastSeenRunId) ? true : null;
      case 'never_resolved':
        return f.status === 'open' && everResolved(f, inRuns) === false && everyRunIs(f.firstRunId, f.lastSeenRunId) ? true : null;
      case 'fixed':
        if (f.status === 'no_longer_flagged') return null;
        return (f.status === 'verified_fixed' && everyRunIs(f.resolvedRunId)) || notNow();
      case 'resolved':
        return ((f.status === 'verified_fixed' || f.status === 'no_longer_flagged') && everyRunIs(f.resolvedRunId)) || notNow();
      case 'first_seen':
        return inRuns.length === 1 ? (everyRunIs(f.firstRunId) ? true : null) : null;
      case 'last_seen':
        return inRuns.length === 1 ? (everyRunIs(f.lastSeenRunId) ? true : null) : null;
      case 'set_aside':
        // The owner marks a finding, not a run. One that is resolved can have been marked before.
        return inRuns.length > 0 ? null : f.markedNotAProblem ? true : f.status === 'open' || f.status === 'verification_required' ? false : null;
      default:
        return null;
    }
  };

  const ofOutcome = (says: Predicate, outcome: string, kind: string): boolean | null => {
    if (outcome === 'unconfirmed') return eitherWay(ofOutcome(says, 'pass', kind), ofOutcome(says, 'skipped', kind), null);
    // Only an assertion can pass or fail, and only a source review flags.
    if (['pass', 'fail', 'not_pass', 'not_fail'].includes(says) && kind !== 'assertion') return null;
    if ((says === 'flagged' || says === 'nothing_flagged') && kind !== 'source_review') return null;
    switch (says) {
      case 'pass':
      case 'fail':
      case 'skipped':
      case 'flagged':
      case 'nothing_flagged':
        return outcome === says;
      case 'not_pass':
        return outcome !== 'pass';
      case 'not_fail':
        return outcome === 'pass' ? true : outcome === 'fail' ? false : null;
      case 'well':
        return outcome === 'pass' || outcome === 'nothing_flagged' ? true : outcome === 'fail' || outcome === 'flagged' ? false : null;
      case 'found':
      case 'not_well':
        return outcome === 'fail' || outcome === 'flagged' ? true : outcome === 'pass' || outcome === 'nothing_flagged' ? false : null;
      default:
        return null;
    }
  };

  /** All true is true, one false is false, and anything unsettled in between settles nothing. */
  const together = (all: ReadonlyArray<boolean | null>): boolean | null => (all.length === 0 || all.includes(null) ? null : all.every((v) => v === true));

  /** The one check of this run that is called this and can have such an outcome. */
  const theCheck = (report: RunReport, called: NonNullable<Parsed['check']>, says: Predicate) => {
    const matching = report.checks.filter((c) => {
      if (ofOutcome(says, 'pass', c.kind) === null && ofOutcome(says, 'flagged', c.kind) === null) return false;
      if ('id' in called) return c.checkId === called.id;
      return called.words.every((w) => (w === 'lab' ? c.kind === 'assertion' : nameWords.get(c.checkId)!.has(stem(w)))) && called.words.some((w) => w !== 'lab');
    });
    return matching.length === 1 ? matching[0]! : null;
  };

  const ofWholeRun = (report: RunReport, says: Predicate): boolean | null => {
    if (report.checks.some(isLegacyInputPass) && ['pass', 'well', 'no_failures'].includes(says)) return null;
    const outcomes = report.checks.map(shownOutcome);
    switch (says) {
      case 'pass':
      case 'fail':
        return outcomes.length > 0 && outcomes.every((o) => o === says) ? true : null;
      case 'well':
      case 'no_failures':
        return together(report.checks.map((c) => ofOutcome('well', shownOutcome(c), c.kind)));
      case 'not_well':
      case 'found':
        return outcomes.some((o) => o === 'fail' || o === 'flagged') ? true : together(report.checks.map((c) => ofOutcome('found', shownOutcome(c), c.kind)));
      case 'nothing_flagged':
        return together(report.checks.filter((c) => c.kind === 'source_review').map((c) => ofOutcome(says, c.outcome, c.kind)));
      default:
        return null;
    }
  };

  /** Decides a parsed clause, given what the sentence said before it and the runs it cites. */
  const decide = (p: Parsed, before: Before | null, sentenceRuns: readonly string[], scope: readonly string[], setAsideToo: ReadonlySet<string> | 'all' = new Set()): { truth: boolean; restsOn: string[]; next: Before } | null => {
    const known = p.runs.every((id) => runs.has(id)) && p.findings.every((id) => findings.has(id));
    if (!known) return null;
    let { findings: about, check, every } = p;
    let ofRun = OF_RUNS.has(p.shape);
    let mustBe: string | null = null;
    if (p.shape === 'FT' || p.shape === 'F:T') {
      // The finding's own title, which says of a resolved one what no longer is so.
      const f = findings.get(p.findings[0]!)!;
      if (p.findings.length !== 1 || f.status !== 'open' || f.markedNotAProblem || f.title?.toLowerCase() !== p.title) return null;
      return { truth: true, restsOn: [f.id], next: { subject: { findings: [f.id], check: null, every: null, ofRun: false }, says: p.says, checkId: null } };
    }
    if (p.says === null) return null;
    if (WITHOUT_SUBJECT.has(p.shape)) {
      if (!p.shape.includes('i') && STANDS_WITHOUT_SUBJECT.has(p.says) && /^(?:there|no\b|nothing)/.test(p.said)) ofRun = true;
      else if (before) ({ findings: about, check, every, ofRun } = before.subject), (mustBe = before.checkId);
      else return null;
      // "The check failed in [run_...], and failed" is no plain statement.
      if (about.length === 0 && before?.says === p.says && p.runs.length === 0) return null;
      // "[run_...] is clean; clean [run_...]": the second run is no part of the first one's statement.
      if (before && ofRun && p.shape.endsWith('R')) return null;
    } else if (!OF_FINDINGS.has(p.shape) && !OF_CHECKS.has(p.shape) && !ofRun) return null;
    // "Nothing failed" and "there were no problems" have a subject already.
    else if (/^(?:there|no |nothing)/.test(p.said) && !p.shape.startsWith('Vb')) return null;
    if (p.shape.startsWith('Vb') && p.said.startsWith('there')) return null;

    if (about.length > 0) {
      // "[run_...] fixed [fnd_...]", but not "[run_...] is fixed [fnd_...]".
      if (p.shape === 'RVF' && !/^(?:has |have )?(?:fixed|resolved)$/.test(p.said)) return null;
      const inRuns = p.runs.length > 0 ? p.runs : scope;
      if (inRuns.some((id) => !runs.has(id))) return null;
      const truth = together(about.map((id) => ofFinding(findings.get(id)!, p, inRuns, setAsideToo)));
      return truth === null ? null : { truth, restsOn: [...about, ...p.runs], next: { subject: { findings: about, check: null, every: null, ofRun: false }, says: p.says, checkId: null } };
    }

    const inRuns = p.runs.length > 0 ? p.runs : sentenceRuns;
    // "The check fails [run_...]" speaks of now; "fails in [run_...]" of that run.
    if (/^(?:pass(?:es)?|fails?|is|are)\b/.test(p.said) && /[VC]R$/.test(p.shape)) return null;
    if (/^(?:NV|L,?NV|R:?V|VC)/.test(p.shape) && check !== null && !['pass', 'fail', 'not_pass', 'not_fail'].includes(p.says)) return null;
    let checkId: string | null = null;
    const verdicts = inRuns.map((id): boolean | null => {
      const report = runs.get(id);
      if (!report) return null;
      const says = p.says!;
      if (ofRun && report.run.state === 'failed' && says === 'fail') return true;
      if (report.run.state !== 'complete') return null;
      if (ofRun) return ofWholeRun(report, says);
      if (every) {
        const group = every.lab ? report.checks.filter((c) => c.kind === 'assertion') : report.checks;
        if (every.two && group.length !== 2) return null;
        const shown = (c: (typeof group)[number]) => (isLegacyInputPass(c) ? 'unconfirmed' : shownOutcome(c));
        const each = group.map((c) => ofOutcome(says, shown(c), c.kind));
        // "None passed" is said to be so only when every one of them was seen not to, and "none
        // failed" only when every one of them came to a verdict that is not a failure.
        if (every.of === 'none' && says === 'fail') return together(group.map((c) => ofOutcome('not_fail', shown(c), c.kind)));
        return every.of === 'all' ? together(each) : each.length > 0 && each.every((v) => v === false) ? true : null;
      }
      const found = check ? theCheck(report, check, says) : null;
      if (!found || (mustBe ?? found.checkId) !== found.checkId || (checkId ?? found.checkId) !== found.checkId) return null;
      checkId = found.checkId;
      return ofOutcome(says, isLegacyInputPass(found) ? 'unconfirmed' : shownOutcome(found), found.kind);
    });
    const truth = together(verdicts);
    return truth === null ? null : { truth, restsOn: [...inRuns], next: { subject: { findings: [], check, every, ofRun }, says: p.says, checkId } };
  };

  const plain = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  /** Whether a text is, whole and word for word, the summary or the reason a check of each of these runs recorded. */
  const recorded = (text: string, ids: readonly string[], ofCheck: string | null): boolean => {
    const said = plain(text);
    if (said.length < MIN_RECORDED || ids.length === 0) return false;
    return ids.every((id) => runs.get(id)?.checks.some((c) => shownOutcome(c) !== 'unconfirmed' && !isLegacyInputPass(c) && (ofCheck === null || c.checkId === ofCheck) && [c.summary, c.reason ?? ''].some((t) => plain(t) === said)));
  };
  const recordedIn = (text: string): string[] | null => {
    const m = /^(?:- )?in \[?(run_[0-9a-z]+)\]?[,:]? (.+)$/i.exec(text.trim()) ?? /^(?:- )?\[?(run_[0-9a-z]+)\]?: (.+)$/i.exec(text.trim());
    return m && recorded(m[2]!, [m[1]!], null) ? [m[1]!] : null;
  };

  /** A question as the statement a "yes" to it makes: "Is [fnd_...] fixed?" as "[fnd_...] is fixed". */
  const asStatement = (question: string): string | null => {
    const text = question.trim().replace(/[*`]/g, '').replace(/\s*\?$/, '');
    const m = /^(is|are|was|were|has|have|did) (.+)$/i.exec(text);
    if (!m) return null;
    const [, aux, rest] = m;
    const said = /\s(?=(?:(?:still|not|no longer|first|last|been|verified|fixed|resolved|closed|open|opened|clean|successful|skipped|pass|fail)\b))/i.exec(rest!);
    if (!said) return null;
    const subject = rest!.slice(0, said.index);
    const claim = rest!.slice(said.index + 1);
    if (aux!.toLowerCase() !== 'did') return `${subject} ${aux} ${claim}`;
    return /^(?:pass|fail)\b/i.test(claim) ? `${subject} ${claim.replace(/^(pass|fail)\b/i, '$1ed')}` : null;
  };

  const answer = (question: string, yes: boolean): Verified | null => {
    const statement = asStatement(question);
    const p = statement === null ? null : parse(statement);
    if (!p || p.says === null) return null;
    const decided = decide(p, null, p.runs, []);
    if (!decided || decided.truth !== yes) return null;
    // "Is it not fixed?" can be answered either way for the same thing, and "no" to a question
    // about several records does not say of which.
    if (/\bno(?:t|thing)?\b/.test(p.said) || (!yes && (p.findings.length > 1 || p.runs.length > 1 || p.every))) return null;
    return { claim: p.says, restsOn: decided.restsOn };
  };

  return {
    answer,
    sentence(clauses, question) {
      const parsed = clauses.map(({ text }, i) => {
        // "Yes, [fnd_...] is fixed.": the "yes" is true or not by itself.
        const opening = i === 0 ? /^(?:- )?(yes|no)[,:] /i.exec(text) : null;
        if (!opening) return parse(text);
        return question !== undefined && answer(question, opening[1]!.toLowerCase() === 'yes') ? parse(text.slice(opening[0].length)) : null;
      });
      const sentenceRuns = [...new Set(clauses.flatMap((c) => c.text.match(/(?<![A-Za-z0-9_])run_[0-9a-z]{8,40}(?![A-Za-z0-9_])/g) ?? []))];
      const read = (setAsideToo: ReadonlySet<string> | 'all'): Array<Verified | null> => {
        let before: Before | null = null;
        let scope: string[] = [];
        return clauses.map(({ text, joinedBy }, i): Verified | null => {
          if (i > 0 && BECAUSE.test(joinedBy)) {
            const of: string | null = before?.checkId ?? null;
            before = null;
            return of !== null && recorded(text, sentenceRuns, of) ? { claim: 'recorded', restsOn: sentenceRuns } : null;
          }
          const p = parsed[i];
          const decided = p && (i === 0 || JOINS.test(joinedBy)) ? decide(p, before, sentenceRuns, scope, setAsideToo) : null;
          before = decided?.next ?? null;
          // "In [run_...], X failed and Y was fixed": both are said of that run.
          if (p && /^(?:L|R:)/.test(p.shape)) scope = p.runs;
          if (decided?.truth) return { claim: p!.says ?? 'recorded', restsOn: decided.restsOn };
          const repeated = clauses.length === 1 ? recordedIn(text) : null;
          return repeated ? { claim: 'recorded', restsOn: repeated } : null;
        });
      };
      // "[fnd_...] is open, but marked as not a problem": the second part says what the first leaves out.
      if (!parsed.some((p) => p?.says === 'set_aside')) return read(new Set());
      const setAside = read('all').flatMap((v) => (v?.claim === 'set_aside' ? v.restsOn : []));
      return read(new Set(setAside));
    },
  };
}
