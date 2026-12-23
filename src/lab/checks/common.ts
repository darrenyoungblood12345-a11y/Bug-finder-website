import { findCatalogEntry } from '../../checks/catalog.ts';
import type { CheckKind, CheckRef, CheckResultV1, SourceCoverageV1 } from '../contract.ts';

export function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

/**
 * Replaces control and text-direction characters in text that an app or a repository chose,
 * so it cannot hide or reorder what is shown next to it.
 */
export function plainText(text: string): string {
  return text.replace(/\t/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '\ufffd');
}

/** Keeps the end of a text, for log tails. */
export function clipTail(text: string, max: number): string {
  return text.length > max ? `...${text.slice(text.length - Math.max(0, max - 3))}` : text;
}

export function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

/** A result with no verdict: skipped, unsupported or error. Always carries a reason. */
export function noVerdictResult(
  check: CheckRef,
  kind: CheckKind,
  outcome: 'skipped' | 'unsupported' | 'error',
  summary: string,
  reason: string,
  durationMs: number,
): CheckResultV1 {
  return {
    check: { id: check.id, version: check.version },
    kind,
    outcome,
    summary: clipText(summary, 1000),
    reason: clipText(reason, 1000),
    observations: [],
    duration_ms: Math.max(0, Math.round(durationMs)),
  };
}

export function kindOf(check: CheckRef): CheckKind {
  return findCatalogEntry(check)?.kind ?? 'assertion';
}

/** The result of a check that was not done in time. `why` says which time that was. */
export function outOfTimeResult(check: CheckRef, why: string, durationMs: number): CheckResultV1 {
  return noVerdictResult(
    check,
    kindOf(check),
    'error',
    'The time for this check ran out, so it has no verdict.',
    `${why} The operator of the lab can give jobs more time with LAB_JOB_TIMEOUT_MS.`,
    durationMs,
  );
}

const MAX_UNREVIEWED_PATHS = 200;
const MAX_COVERAGE_PATH = 500;

/**
 * The coverage of a source review's verdict. Complete only when no in-scope file was left out or
 * read in part and nothing else cut the review. A list too long for the contract, or a path too
 * long to list, makes the coverage indeterminate: then an absent path proves nothing.
 */
export function sourceCoverage(unreviewed: Iterable<string>, indeterminate: boolean): SourceCoverageV1 {
  const paths = [...new Set(unreviewed)].sort();
  const listable = paths.filter((p) => p.length >= 1 && p.length <= MAX_COVERAGE_PATH);
  const cut = listable.length < paths.length || listable.length > MAX_UNREVIEWED_PATHS;
  const unreviewed_paths = listable.slice(0, MAX_UNREVIEWED_PATHS);
  const unknown = indeterminate || cut;
  return { complete: unreviewed_paths.length === 0 && !unknown, unreviewed_paths, indeterminate: unknown };
}

/**
 * Why a path is among what was left out though the reader never saw it: the repository's
 * .gitattributes keeps files that match it (a pattern) out of its archives.
 */
export const EXPORT_IGNORE = 'export-ignore in .gitattributes';

/** What a source check's summary says about them. */
export const EXPORT_IGNORE_NOTE = "The repository's .gitattributes keeps some files out of its archives (export-ignore), so they could not be reviewed.";

/**
 * Why a symbolic link is among what was left out when it leads to a regular file of the same
 * repository (`CLAUDE.md -> AGENTS.md`). That file is read under its own path, so only the
 * link's own path was not reviewed.
 */
export const LINK_TO_FILE = 'symbolic link to a file of the repository (not followed)';

export function isExportIgnore(entry: { reason?: string }): boolean {
  return entry.reason === EXPORT_IGNORE;
}

/**
 * Which files the snapshot reader left out count against a review's coverage. Directories the
 * reader always skips (.git, node_modules) and lock files are never reviewed by any check, so
 * they are out of scope. Every other entry is in scope when `inScope` accepts its path. A
 * symbolic link is taken for a file only when it is known to lead to one (LINK_TO_FILE) or
 * `linkedFile` accepts its path (a source file name); any other link may stand for a directory of
 * unknown files, and so may any export-ignore pattern but the full path of one source file. That,
 * and a reader that stopped at its source budget without listing what came after, make the
 * coverage indeterminate.
 */
export function omittedCoverage(
  omitted: ReadonlyArray<{ path: string; reason?: string }>,
  inScope: (path: string) => boolean,
  linkedFile: (path: string) => boolean = () => false,
): { paths: string[]; indeterminate: boolean } {
  const paths: string[] = [];
  let indeterminate = false;
  for (const entry of omitted) {
    const reason = entry.reason ?? '';
    if (reason.endsWith('directory skipped') || reason === 'lock file') continue;
    if (reason.startsWith('source budget reached')) indeterminate = true;
    if (isExportIgnore(entry)) {
      if (/[*?[\\]/.test(entry.path) || !linkedFile(entry.path)) indeterminate = true;
      else paths.push(entry.path);
      continue;
    }
    if (reason.startsWith('symbolic link') && reason !== LINK_TO_FILE && !linkedFile(entry.path)) indeterminate = true;
    if (inScope(entry.path)) paths.push(entry.path);
  }
  return { paths, indeterminate };
}
