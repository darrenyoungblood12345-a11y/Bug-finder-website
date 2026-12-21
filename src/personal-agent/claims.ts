import { collapseSpace, readStatements } from '../assistant/citations.ts';
import type { ClaimCheck, Statement } from '../assistant/citations.ts';
import type { Project } from '../core/types.ts';
import { mentionsIn } from './names.ts';
import type { Mention } from './names.ts';
import type { PersonalPrompt } from './prompt.ts';

/** Words that say of one repository what was said before of another. The only word list here. */
const SAME_AGAIN = /\b(?:same|too|also|as well|likewise|both|either|neither|similarly|so did|as did|identical)\b/i;

/** The text with these mentions made unreadable. Its length stays the same, so places in it do too. */
function masked(text: string, mentions: readonly Mention[]): string {
  let out = '';
  let at = 0;
  for (const m of mentions) {
    out += text.slice(at, m.from) + 'x'.repeat(m.to - m.from);
    at = m.to;
  }
  return out + text.slice(at);
}

/**
 * How many statements a differently read stretch of the reply counts for. `a` and `b` are the
 * statements read only without, and only with, the short names masked. Where those overlap they
 * are readings of the same words, so the larger number of claims counts, not both.
 */
function countAmbiguous(a: readonly Statement[], b: readonly Statement[]): number {
  const all = [...a.map((s) => ({ s, first: true })), ...b.map((s) => ({ s, first: false }))].sort((x, y) => x.s.from - y.s.from);
  let total = 0;
  let end = -1;
  let inFirst = 0;
  let inSecond = 0;
  for (const { s, first } of all) {
    if (s.from >= end) {
      total += Math.max(inFirst, inSecond);
      inFirst = inSecond = 0;
    }
    end = Math.max(end, s.to);
    if (first) inFirst += s.claims.length;
    else inSecond += s.claims.length;
  }
  return total + Math.max(inFirst, inSecond);
}

/**
 * Checks the outcome claims of a reply about several projects. Each claim is judged as in the
 * per-project assistant, by the records it cites. Which repository a sentence is about cannot
 * be read reliably, so names are never used to support or contradict a claim. They only add doubt:
 *
 * - A claim that would count as checked is unverified when a project named in its statement (or,
 *   when it names none, the nearest one named earlier in the reply) owns none of the records
 *   the claim rests on.
 * - So is a statement that says the same again of a named project ("the same goes for demo/shop")
 *   without citing a record of it.
 * - The words of a repository's name are not read as claims. A short name can also be an ordinary
 *   word ("passed"): a statement that reads differently with and without it is unverified.
 *
 * A true sentence can get a needless "not checked" note this way. That is still truthful.
 */
export function checkPersonalClaims(text: string, supplied: PersonalPrompt['supplied'], projects: readonly Project[]): ClaimCheck {
  const body = collapseSpace(text);
  const mentions = mentionsIn(body, projects);
  const withoutFull = masked(body, mentions.filter((m) => m.full));
  const statements = readStatements(withoutFull, supplied);
  const withoutAny = readStatements(masked(body, mentions), supplied);

  // What the reader finds in a statement. One that claims nothing in either reading reads the same.
  const readAs = (s: Statement) => (s.claims.length > 0 ? JSON.stringify(s) : `${s.from}-${s.to}`);
  const inSecond = new Set(withoutAny.map(readAs));
  const inBoth = new Set(statements.map(readAs).filter((s) => inSecond.has(s)));
  const differs = (s: Statement) => !inBoth.has(readAs(s));

  const owners = new Map<string, string>();
  for (const r of supplied.reports) owners.set(r.run.id, r.run.projectId);
  for (const f of supplied.findings) owners.set(f.id, f.projectId);
  /** Whether a project is named that owns none of these records. */
  const namesAnother = (named: readonly Mention[], ids: readonly string[]) => named.some((m) => m.projects.some((p) => !ids.some((id) => owners.get(id) === p)));

  const firstClaim = Math.min(...[...statements, ...withoutAny].filter((s) => s.claims.length > 0).map((s) => s.from));
  const result: ClaimCheck = { contradicted: 0, unverified: countAmbiguous(statements.filter(differs), withoutAny.filter(differs)) };
  for (const s of statements) {
    if (differs(s)) continue;
    const inside = mentions.filter((m) => m.from >= s.from && m.to <= s.to);
    if (s.claims.length === 0) {
      const again = firstClaim < s.from && namesAnother(inside, s.cited) && SAME_AGAIN.test(withoutFull.slice(s.from, s.to));
      if (again) result.unverified += 1;
      continue;
    }
    const named = inside.length > 0 ? inside : mentions.filter((m) => m.to <= s.from).slice(-1);
    for (const c of s.claims) {
      if (c.result === 'contradicted') result.contradicted += 1;
      else if (c.result === 'unverified' || namesAnother(named, c.restsOn)) result.unverified += 1;
    }
  }
  return result;
}
