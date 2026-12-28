import type { ArchiveFileState } from '../core/ports.ts';

/**
 * Whether the archive GitHub makes of a commit holds a file. GitHub builds it as `git archive`
 * does: without what a `.gitattributes` file marks `export-ignore`, and without the content of
 * submodules. Both can be read from the commit itself, also when `.gitattributes` keeps itself out
 * of the archive.
 */

/** One entry of a directory of the commit. */
export interface TreeEntry {
  name: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
  /** Of a file, in bytes. */
  size?: number;
}

export interface CommitFiles {
  /** The entries of the directory with this id. Throws when GitHub cannot say. */
  tree(sha: string): Promise<TreeEntry[]>;
  /** What the `.gitattributes` file with this id says. Throws when GitHub cannot say. */
  attributes(sha: string): Promise<ExportIgnore>;
}

/** A `.gitattributes` file larger than this is not read: it may leave out anything. */
export const MAX_ATTRIBUTES_BYTES = 20_000;

/**
 * How many characters of paths and patterns are compared for one `.gitattributes` file, over every
 * path that is asked about. Real ones need thousands. All of it happens at once, while the website
 * serves nobody else, and whoever writes the file chooses how long that would be without a limit.
 */
const MAX_COMPARISONS = 4_000_000;
/** What looking at a pattern costs besides, as so many characters: a file can also have very many short ones. */
const PER_PATTERN = 50;

/**
 * Whether the pattern of a line of `.gitattributes` matches `path`, both seen from the directory the
 * file is in. What is not worked out here (a quoted pattern, a class of characters, an escape)
 * counts as a match, so that a file that may have been left out is never taken for one that was read.
 */
function mayMatch(pattern: string, path: string, effort: { left: number }): boolean {
  if (/["[\]\\]/.test(pattern)) return true;
  const bare = pattern.replace(/\/$/, '');
  // Without a slash, a pattern is about the name alone, in every directory below.
  const text = bare.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1);
  if (!/[*?]/.test(bare)) return bare.replace(/^\//, '') === text;
  effort.left -= PER_PATTERN + bare.length * (text.length + 1);
  if (effort.left < 0) return true;
  // `**` spans directories before a slash, and after one at the end. Elsewhere it is like `*`.
  const parts = (bare.replace(/^\//, '').match(/\*\*\/|\*+|[^*]/gs) ?? []).map((part, i, all) => (part === '**' && !(all[i - 1] === '/' && i === all.length - 1) ? '*' : part));
  // From the last part to the first: whether the parts from here on match the text from each place
  // on. No going back and forth, so a pattern made to be slow is not.
  let after = Array.from({ length: text.length + 1 }, (_, at) => at === text.length);
  for (const part of parts.reverse()) {
    const here = after.map(() => false);
    let belowSlash = false;
    for (let at = text.length; at >= 0; at--) {
      const char = text[at];
      const oneOn = after[at + 1] ?? false;
      if (part === '**/') {
        belowSlash ||= char === '/' && oneOn;
        here[at] = after[at]! || belowSlash;
      } else if (part === '**') {
        here[at] = true;
      } else if (part.startsWith('*')) {
        here[at] = after[at]! || (char !== undefined && char !== '/' && here[at + 1]!);
      } else {
        here[at] = char !== undefined && (part === '?' ? char !== '/' : char === part) && oneOn;
      }
    }
    after = here;
  }
  return after[0]!;
}

/** What a `.gitattributes` file says about a path in its directory: marked, unmarked, or nothing. Marked also when that cannot be told. */
export type ExportIgnore = (path: string) => boolean | null;

/** Reads a `.gitattributes` file once, for all the paths that are asked about afterwards. */
export function exportIgnoreIn(content: string): ExportIgnore {
  if (content.length > MAX_ATTRIBUTES_BYTES) return () => true;
  const rules: Array<{ pattern: string; marks: boolean }> = [];
  for (const line of content.split(/\r\n?|\n/)) {
    const [, pattern, attributes] = /^\s*("(?:[^"\\]|\\.)*"|[^\s"#]\S*)\s+(\S.*)$/.exec(line) ?? [];
    if (!pattern || !attributes) continue;
    // Of several on a line, and of several lines, the last one counts.
    const last = attributes.split(/\s+/).findLast((word) => /^[-!]?export-ignore(?:=|$)/.test(word));
    if (last === undefined) continue;
    // A macro can be given to any path, under a name of its own.
    if (pattern.startsWith('[attr]')) {
      if (last === 'export-ignore') return () => true;
    } else if (last === 'export-ignore') rules.push({ pattern, marks: true });
    // The mark is taken back, by a pattern plain enough to be sure that it is about this path.
    else if (!/["[\]\\*?]/.test(pattern)) rules.push({ pattern, marks: false });
  }
  const effort = { left: MAX_COMPARISONS };
  return (path) => rules.findLast(({ pattern }) => mayMatch(pattern, path, effort))?.marks ?? null;
}

/** Follows `path` from the root of the commit, as `git archive` does: what is left out is not entered. */
export async function archiveFileState(files: CommitFiles, commitSha: string, path: string): Promise<ArchiveFileState> {
  const parts = path.split('/');
  /** The `.gitattributes` files passed so far, with the directory each is in ('' or 'dir/'). */
  const attributes: Array<{ dir: string; marks: ExportIgnore }> = [];
  let tree = commitSha;
  let dir = '';
  for (const [index, name] of parts.entries()) {
    const entries = await files.tree(tree);
    const entry = entries.find((e) => e.name === name);
    if (!entry) return 'deleted';
    const own = entries.find((e) => e.name === '.gitattributes' && e.type === 'blob');
    if (own && (own.size ?? 0) > MAX_ATTRIBUTES_BYTES) return 'left_out';
    if (own) attributes.push({ dir, marks: await files.attributes(own.sha) });
    // The deepest file that says something about the entry decides.
    const at = `${dir}${name}`;
    let marked: boolean | null = null;
    for (const file of attributes) marked = file.marks(at.slice(file.dir.length)) ?? marked;
    if (marked || entry.type === 'commit') return 'left_out';
    if (index === parts.length - 1) return 'in_archive';
    if (entry.type !== 'tree') return 'deleted'; // a file stands where the directory was
    tree = entry.sha;
    dir = `${at}/`;
  }
  return 'deleted';
}
