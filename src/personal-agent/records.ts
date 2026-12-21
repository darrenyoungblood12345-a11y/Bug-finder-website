import { mergeCitations, recordsLines } from '../assistant/index.ts';
import type { ReviewService, Store } from '../core/ports.ts';
import type { Citation, Project } from '../core/types.ts';

export const NO_PROJECTS_TEXT = 'You have not added a project yet, so there are no records to answer from.';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Not followed by more of a name: "shop" is not named by "shopping", "shop-api" or "shop.js", but is by "shop." */
const NAME_END = String.raw`(?![\p{L}\p{N}_]|[.-]+[\p{L}\p{N}_])`;

/** A repository's full name, also at the end of a web address. */
function fullNamePattern(project: Project): RegExp {
  return new RegExp(String.raw`(?<![\p{L}\p{N}_.-])${escapeRegExp(project.repoFullName)}(?:\.git)?${NAME_END}`, 'giu');
}

/** The part after the slash, standing alone: "other/shop" and "shop/src" do not name "demo/shop". */
function shortNamePattern(project: Project): RegExp {
  const name = project.repoFullName.slice(project.repoFullName.indexOf('/') + 1);
  return new RegExp(String.raw`(?<![\p{L}\p{N}_./-])${escapeRegExp(name)}${NAME_END}(?!\/[\p{L}\p{N}_])`, 'giu');
}

/**
 * The projects a question names by repository (full name, or the part after the slash, in any
 * letter case), and the question without those names. The words of a repository's name say
 * nothing about what is being asked: "fixture-lab/shop" is not a question about a fix.
 */
export function namedProjects(projects: Project[], question: string): { named: Project[]; rest: string } {
  const named = projects.filter((p) => fullNamePattern(p).test(question) || shortNamePattern(p).test(question));
  let rest = question;
  for (const p of named) rest = rest.replace(fullNamePattern(p), ' ');
  for (const p of named) rest = rest.replace(shortNamePattern(p), ' ');
  return { named, rest };
}

/**
 * The answer straight from the stored records: for each project (only those the question names,
 * when it names any), the repository and then what the per-project assistant would say.
 */
export function personalRecordsAnswer(
  store: Store,
  reviews: Pick<ReviewService, 'compareRuns'>,
  userId: string,
  projects: Project[],
  question: string,
): { text: string; citations: Citation[] } {
  if (projects.length === 0) return { text: NO_PROJECTS_TEXT, citations: [] };
  const { named, rest } = namedProjects(projects, question);
  const parts = (named.length > 0 ? named : projects).map((project) => ({ project, lines: recordsLines(store, reviews, userId, project.id, rest) }));
  return {
    text: parts.map(({ project, lines }) => [`Project ${project.repoFullName}:`, ...lines.map((l) => l.text)].join('\n')).join('\n\n'),
    citations: mergeCitations(parts.flatMap((p) => p.lines)),
  };
}
