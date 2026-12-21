import { mergeCitations, recordsLines } from '../assistant/index.ts';
import type { ReviewService, Store } from '../core/ports.ts';
import type { Citation, Project } from '../core/types.ts';
import { fullNamePattern, shortName, shortNamePattern } from './names.ts';

export const NO_PROJECTS_TEXT = 'You have not added a project yet, so there are no records to answer from.';

/**
 * The projects a question names by repository (full name, or the part after the slash, in any
 * letter case), and the question without those names. The words of a repository's name say
 * nothing about what is being asked: "fixture-lab/shop" is not a question about a fix.
 */
export function namedProjects(projects: Project[], question: string): { named: Project[]; rest: string } {
  const named = projects.filter((p) => fullNamePattern([p.repoFullName]).test(question) || shortNamePattern([shortName(p)]).test(question));
  let rest = question;
  for (const p of named) rest = rest.replace(fullNamePattern([p.repoFullName]), ' ');
  for (const p of named) rest = rest.replace(shortNamePattern([shortName(p)]), ' ');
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
  // Said when it leaves projects out: a repository's name can also be an ordinary word in the question.
  const only = named.length > 0 && named.length < projects.length;
  const scope = only ? [`This covers only ${named.length === 1 ? 'the project' : 'the projects'} your question names: ${named.map((p) => p.repoFullName).join(', ')}.`] : [];
  return {
    text: [...scope, ...parts.map(({ project, lines }) => [`Project ${project.repoFullName}:`, ...lines.map((l) => l.text)].join('\n'))].join('\n\n'),
    citations: mergeCitations(parts.flatMap((p) => p.lines)),
  };
}
