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

/** A place in a reply where one or more of the user's repositories are named. */
export interface Mention {
  from: number;
  to: number;
  /** Named with its owner ("demo/shop"), or only by the part after the slash. */
  full: boolean;
  /** Ids of the projects it can stand for: several can share the part after the slash. */
  projects: string[];
}

/**
 * The part after the slash as a word of a reply. Punctuation beside it does not hide it ("**shop**:",
 * "-shop", "...shop"), but in a longer word, a path or an id it names nothing ("my-shop",
 * "shop.js", "other/shop", "run_shop").
 */
const WORD_START = String.raw`(?<![\p{L}\p{N}/]|[\p{L}\p{N}_][.-]|[\p{L}\p{N}]_{1,2})`;
const WORD_END = String.raw`(?![\p{L}\p{N}]|_{1,2}[\p{L}\p{N}]|[.-][\p{L}\p{N}_]|/[\p{L}\p{N}_])`;

/**
 * Every mention of the projects in a reply, in order: a full name anywhere, a short name as a
 * whole word, in any letter case. No attempt is made to tell a repository called "latest" from
 * the word "latest": a mention can only add doubt (see claims.ts), so reading too many is safe.
 */
export function mentionsIn(text: string, projects: readonly Project[]): Mention[] {
  const fold = (name: string) => name.toLowerCase().toUpperCase();
  const byName = new Map<string, string[]>();
  const add = (name: string, id: string) => byName.set(fold(name), [...(byName.get(fold(name)) ?? []), id]);
  const full = projects.map((p) => p.repoFullName);
  const short = projects.map(shortName).filter((name) => name !== '');
  if (short.length === 0) return [];
  for (const p of projects) add(p.repoFullName, p.id);
  for (const p of projects) if (shortName(p) !== p.repoFullName) add(shortName(p), p.id);
  const pattern = new RegExp(`${anyOf(full)}|${WORD_START}${anyOf(short)}${WORD_END}`, 'giu');
  return [...text.matchAll(pattern)].map((m) => ({
    from: m.index,
    to: m.index + m[0].length,
    full: m[1] !== undefined,
    projects: byName.get(fold(m[0])) ?? [],
  }));
}
