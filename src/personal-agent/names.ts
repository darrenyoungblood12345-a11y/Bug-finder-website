import { repositoryMark } from '../assistant/citations.ts';
import type { RepositoryNames } from '../assistant/citations.ts';
import { CHECK_CATALOG } from '../checks/catalog.ts';
import type { Project } from '../core/types.ts';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Any of the names, the longest first, so that a name is never read as a shorter one it starts with. */
function anyOf(names: readonly string[]): string {
  return `(${[...names].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})`;
}

/** Not preceded by more of a name. An underscore around a name is emphasis: "_shop_", but not "my_shop". */
const NAME_START = String.raw`(?<![\p{L}\p{N}.-]|[\p{L}\p{N}.-]_{1,2})`;
/** Not followed by more of a name: "shop" is not named by "shopping", "shop-api" or "shop.js", but is by "shop." */
const NAME_END = String.raw`(?!_{0,2}[\p{L}\p{N}]|[.-]+[\p{L}\p{N}_])`;

/** A repository's full name, also at the end of a web address. */
export function fullNamePattern(names: readonly string[]): RegExp {
  return new RegExp(String.raw`${NAME_START}${anyOf(names)}(?:\.git)?${NAME_END}`, 'giu');
}

/** The part after the slash, standing alone: "other/shop" and "shop/src" do not name "demo/shop". */
export function shortNamePattern(names: readonly string[]): RegExp {
  return new RegExp(String.raw`(?<!\/)${NAME_START}${anyOf(names)}${NAME_END}(?!\/[\p{L}\p{N}_])`, 'giu');
}

export function shortName(project: Project): string {
  return project.repoFullName.slice(project.repoFullName.indexOf('/') + 1);
}

/**
 * Ordinary words of a reply about reviews. A repository can be called "open" or "app", and then
 * the word alone may mean either: it is read as the name only where the sentence treats it as
 * one (see `usedAsName`). A full name, and a short name like "open-fixed", is always the name.
 */
const ORDINARY_WORDS = [
  'pass passes passed passing fail fails failed failing skipped fixed unfixed resolved unresolved open reopened flagged reported',
  'not no never neither nor without cannot nothing none unless if until till before since too all both every each',
  'agent api app check checks code commit finding findings issue issues problem problems project projects record records report',
  'repo repository result results review reviews run runs security server service site test tests user web',
]
  .join(' ')
  .split(' ');

const NAME_BEFORE = /(?:^|[^\p{L}\p{N}_])(?:in|for|of|about|from|project|repository|repo)\s+[`*"_\u201c]*$/iu;
const NAME_AFTER = /^[`*"_\u201d]*(?:$|\s*[[(,.:;!?\n]|\s+(?:the|its|a|an|this|that|both|every|all|each|no|nothing|is|was|are|were|has|had|have|did|does|on|at)\b)/i;
const SUBJECT_BEFORE = /(?:^|[.!?;,\n]\s*|\b(?:and|but|while|whereas)\s+)[-*#\s`"_\u201c]*$/i;
const SUBJECT_AFTER = /^[`*"_\u201d]*\s+(?:has|had|is|was|did|does|pass(?:es|ed)|fail(?:s|ed))\b/i;
const OWNER_AFTER = /^[`*"_\u201d]*['\u2019]s\b/i;
const WINDOW = 40;

/** Whether an ordinary word stands where a name does: "in open, ...", "open's checks", "open has ...". */
function usedAsName(text: string, at: number, end: number): boolean {
  const from = Math.max(0, at - WINDOW);
  // A cut-off start is not the start of the text.
  const before = (from > 0 ? 'x' : '') + text.slice(from, at);
  const after = text.slice(end, end + WINDOW);
  return OWNER_AFTER.test(after) || (NAME_BEFORE.test(before) && NAME_AFTER.test(after)) || (SUBJECT_BEFORE.test(before) && SUBJECT_AFTER.test(after));
}

/**
 * How the user's repositories are named in a reply, for `checkOutcomeClaims`. A short name that
 * several repositories share stands for any of them.
 */
export function repositoryNames(projects: readonly Project[]): RepositoryNames {
  const byName = new Map<string, string[]>();
  const add = (name: string, id: string) => {
    if (name) byName.set(name.toLowerCase(), [...(byName.get(name.toLowerCase()) ?? []), id]);
  };
  for (const p of projects) add(p.repoFullName, p.id);
  for (const p of projects) if (shortName(p) !== p.repoFullName) add(shortName(p), p.id);
  if (byName.size === 0) return { projects: [], mark: (text) => text };

  const names = [...byName.keys()];
  const indexOf = new Map(names.map((name, i) => [name, i]));
  const full = projects.map((p) => p.repoFullName);
  const pattern = new RegExp(`${fullNamePattern(full).source}|${shortNamePattern(projects.map(shortName)).source}`, 'giu');

  // The words, and hyphenated words such as "session-cookie", that the checks are called by.
  const checkNames = CHECK_CATALOG.flatMap((e) => [e.ref.id, e.title]).map((t) => t.toLowerCase());
  const inCheckName = (name: string) => checkNames.some((t) => new RegExp(`(?<![a-z0-9])${escapeRegExp(name)}(?![a-z0-9])`).test(t));
  const ordinary = new Set(names.filter((name) => !name.includes('/') && (ORDINARY_WORDS.includes(name) || inCheckName(name))));

  return {
    projects: names.map((name) => byName.get(name)!),
    mark: (text) =>
      text.replace(pattern, (match: string, fullName: string | undefined, short: string | undefined, at: number) => {
        const name = (fullName ?? short ?? '').toLowerCase();
        if (ordinary.has(name) && !usedAsName(text, at, at + match.length)) return match;
        return repositoryMark(indexOf.get(name)!);
      }),
  };
}
