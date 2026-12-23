import { OPENING_ANSWER, collapseSpace, readStatements } from '../assistant/citations.ts';
import type { ClaimCheck, Statement } from '../assistant/citations.ts';
import type { Project } from '../core/types.ts';
import { mentionsIn } from './names.ts';
import type { Mention } from './names.ts';
import type { PersonalPrompt } from './prompt.ts';

/**
 * What a name is replaced with before the claim reader sees the text. Always the same few
 * characters: the reader ties an id to the nearest claim by distance, so a stand-in as long
 * as the name would let a long repository name move an id from one claim to another.
 */
const STAND_IN = 'xx';

/**
 * The text with each of these mentions replaced by STAND_IN, and a way back from a place in
 * that text to the place in the original. A place inside a stand-in is the end of its name.
 */
function neutral(text: string, mentions: readonly Mention[]): { text: string; back(at: number): number } {
  const swaps: Array<{ at: number; from: number; to: number }> = [];
  let out = '';
  let at = 0;
  for (const m of mentions) {
    out += text.slice(at, m.from);
    swaps.push({ at: out.length, from: m.from, to: m.to });
    out += STAND_IN;
    at = m.to;
  }
  out += text.slice(at);
  const back = (place: number): number => {
    let before: (typeof swaps)[number] | undefined;
    for (const swap of swaps) {
      if (swap.at > place) break;
      before = swap;
    }
    if (!before) return place;
    if (place === before.at) return before.from;
    const end = before.at + STAND_IN.length;
    return place < end ? before.to : before.to + (place - end);
  };
  return { text: out, back };
}

/** The statements of a text with stand-ins, with their places given in the original text. */
function readNeutral(text: string, mentions: readonly Mention[], supplied: PersonalPrompt['supplied'], question: string): Statement[] {
  const swapped = neutral(text, mentions);
  return readStatements(swapped.text, supplied, question).map((s) => ({ ...s, from: swapped.back(s.from), to: swapped.back(s.to) }));
}

/** Whether a statement is the "yes" or "no" a reply opens with, so that it is about what the question names. */
function answersQuestion(body: string, s: Statement): boolean {
  return body.slice(0, s.from).trim() === '' && OPENING_ANSWER.test(body.slice(s.from, s.to));
}

/**
 * Checks the outcome claims of a reply about several projects. Each claim is judged as in the
 * per-project assistant, by the records it cites. Which repository a sentence is about cannot
 * be read reliably, so names are never used to support or contradict a claim. They only add doubt:
 *
 * - A claim that would count as checked is unverified when a project named in its statement (or,
 *   when it names none, the nearest one named earlier in the reply) owns none of the records
 *   the claim rests on, or when one of those records belongs to a project that is not named.
 * - What is not positively checked is unverified, as in the per-project assistant and with no
 *   exceptions of its own: in a reply that cites a record, every statement must be shown by the
 *   records it cites.
 * - The words of a repository's full name are not read as claims. A short name can also be an
 *   ordinary word ("passed", "latest"), so a statement must be checked both as it stands and
 *   with the short names replaced; one that reads differently is unverified.
 *
 * `question` is what the user asked, so that a bare "Yes." is held to it.
 *
 * A true sentence can get a needless "not checked" note this way. That is still truthful.
 */
export function checkPersonalClaims(text: string, supplied: PersonalPrompt['supplied'], projects: readonly Project[], question = ''): ClaimCheck {
  const body = collapseSpace(text);
  const mentions = mentionsIn(body, projects);
  const fullOnly = mentions.filter((m) => m.full);
  // Two readings, both with places in `body`: full names replaced, and every name replaced.
  const asked = collapseSpace(question);
  const askedOf = mentionsIn(asked, projects);
  const statements = readNeutral(body, fullOnly, supplied, neutral(asked, askedOf.filter((m) => m.full)).text);
  const withoutAny = readNeutral(body, mentions, supplied, neutral(asked, askedOf).text);

  // What the reader finds in a statement, apart from where in the clause it finds it (that
  // moves with the length of a short name). One that claims nothing in either reading reads the same.
  const readAs = (s: Statement) => (s.claims.length > 0 ? JSON.stringify({ ...s, unread: false, claims: s.claims.map((c) => ({ ...c, at: 0 })) }) : `${s.from}-${s.to}`);
  const inFirst = new Set(statements.map(readAs));
  const inSecond = new Map(withoutAny.map((s) => [readAs(s), s]));

  const owners = new Map<string, string>();
  for (const r of supplied.reports) owners.set(r.run.id, r.run.projectId);
  for (const f of supplied.findings) owners.set(f.id, f.projectId);
  /** Whether the projects named are not the ones these records belong to. */
  const ofOthers = (named: readonly Mention[], ids: readonly string[]) =>
    named.length > 0 &&
    (named.some((m) => m.projects.some((p) => !ids.some((id) => owners.get(id) === p))) || ids.some((id) => !named.some((m) => m.projects.includes(owners.get(id) ?? ''))));

  const result: ClaimCheck = { contradicted: 0, unverified: withoutAny.filter((s) => !inFirst.has(readAs(s))).length };
  for (const s of statements) {
    const other = inSecond.get(readAs(s));
    if (!other) {
      result.unverified += 1;
      continue;
    }
    const inside = mentions.filter((m) => m.from >= s.from && m.to <= s.to);
    // Before the first word of the reply, the nearest name is the one in the question.
    const named = inside.length > 0 ? inside : [...askedOf.slice(answersQuestion(body, s) ? -1 : askedOf.length), ...mentions.filter((m) => m.to <= s.from)].slice(-1);
    result.contradicted += s.claims.filter((c) => c.result === 'contradicted').length;
    if (s.unread || other.unread || s.claims.some((c) => c.result === 'unverified' || (c.result === 'checked' && ofOthers(named, c.restsOn)))) result.unverified += 1;
  }
  return result;
}
