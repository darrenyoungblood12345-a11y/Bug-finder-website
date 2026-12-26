import type { Project } from '../core/types.ts';

/** File types that GitHub shows rendered, where a line has no place to link to: `plain=1` asks for the text. */
const RENDERED = /\.(?:md|markdown|mdown|mkdn|mdx|rst|adoc|asciidoc|org|textile|ipynb|svg|csv|tsv)$/i;

/** Half a surrogate pair cannot be part of an address, and U+FFFD stands for characters that were taken out. */
const NOT_THE_REAL_NAME = /[\p{Cs}\ufffd]/u;

function repoUrl(webBaseUrl: string, project: Pick<Project, 'mode' | 'repoFullName'>): string | null {
  // The demo repositories are not on GitHub, and someone else could own one of the same name there.
  if (project.mode !== 'live') return null;
  const parts = project.repoFullName.split('/');
  if (parts.length !== 2 || parts.some((part) => !/^[A-Za-z0-9._-]+$/.test(part))) return null;
  return `${webBaseUrl.replace(/\/+$/, '')}/${parts.join('/')}`;
}

/** The commit's page on GitHub. Null for a repository that is not there. */
export function commitUrl(webBaseUrl: string, project: Pick<Project, 'mode' | 'repoFullName'>, sha: string): string | null {
  const repo = repoUrl(webBaseUrl, project);
  return repo === null ? null : `${repo}/commit/${encodeURIComponent(sha)}`;
}

/**
 * The lines of a file as they were at a commit, so that the link still shows them after the branch
 * moved on. Null for a repository that is not on GitHub, or a path that is not the file's whole name.
 */
export function linesUrl(webBaseUrl: string, project: Pick<Project, 'mode' | 'repoFullName'>, sha: string, path: string, first: number, last: number | null): string | null {
  const repo = repoUrl(webBaseUrl, project);
  if (repo === null || path === '' || NOT_THE_REAL_NAME.test(path)) return null;
  const file = path.split('/').map(encodeURIComponent).join('/');
  const lines = last !== null && last > first ? `#L${first}-L${last}` : `#L${first}`;
  return `${repo}/blob/${encodeURIComponent(sha)}/${file}${RENDERED.test(path) ? '?plain=1' : ''}${lines}`;
}
