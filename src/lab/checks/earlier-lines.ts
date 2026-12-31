import { createHmac } from 'node:crypto';
import type { EarlierFindingV1, FlaggedLineV1 } from '../contract.ts';

/**
 * Finds the lines that earlier model source reviews flagged in the source as it is now. The model
 * words the same problem differently each time and leaves some out, so what became of a finding goes
 * by its line and not by what the model said of it.
 */

/** What the redactor leaves where it took something out. */
const MARKS = /\[redacted[a-z ]{0,20}\]/;
/** An excerpt with fewer letters and digits than this, markers aside, says too little to know its line by. */
const MIN_TELLING = 8;
const CUT = '...';
/** The start of a value that only names where the real one comes from: `${DB_PASSWORD}` (without a default), `$DB_PASSWORD`, `{{ password }}`, `$(cat /run/secrets/db)`, `!Ref DbPassword`, `op://vault/db`. */
const REFERENCE =
  /^["'`]?(?:\$\{\w[\w.]*(?::?\?|\}|["'`]?$)|\$(?:env:\w+|[A-Z][A-Z0-9_]*|[a-z0-9]+_\w+)["'`]?$|\$?\{\{-? ?[A-Za-z_]*\.[\w.]+|\{\{ ?[a-z_]+ ?\}\}|\$\([a-z]|%\w+%["'`]?$|#\{\w+\}#|op:\/\/|ENC\[|!(?:Ref|Sub|GetAtt|ImportValue|secret|vault) )/;

export function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** What a line is recognized by, extra spaces aside. */
export type Fingerprint = (line: string) => string;

/**
 * A fingerprint with a key, of its own for each project: with a plain hash, whoever sees it could try
 * out guesses of a value that is hidden in the line, and with one key for all, in a project of their own. The part before the dot names the key, so that no line is taken to be
 * gone because the key was changed.
 */
export function fingerprintWith(secret: string, project = ''): Fingerprint {
  const key = createHmac('sha256', secret).update(`lines flagged by the model source review\n${project}`).digest();
  const digest = (text: string): string => createHmac('sha256', key).update(text).digest('hex');
  const name = digest('name of the key').slice(0, 8);
  return (line) => `${name}.${digest(`line ${normalizeSpace(line)}`).slice(0, 32)}`;
}

/** Reads a stored excerpt (see earlierFindingSchema): the pieces of the line between the markers. */
export function excerptPattern(excerpt: string) {
  const cut = excerpt.endsWith(CUT);
  const parts = (cut ? excerpt.slice(0, -CUT.length) : excerpt)
    .split(MARKS)
    // What closed a value may have been left behind it a second time: it belongs to the value.
    .map((part, i) => (i === 0 ? part : part.replace(/^[\]"'`]+/, '')).replace(/\s+/g, ' '));
  const first = (parts[0] ?? '').trimStart();
  const rest = parts.slice(1);
  const last = rest.pop();
  const words = parts.join(' ').match(/[A-Za-z0-9_$.]+/g) ?? [];

  /** What stands in a whitespace-normalized line for each marker, or null when the excerpt cannot be of that line. */
  const valuesIn = (line: string): string[] | null => {
    if (last === undefined) return (cut ? line.startsWith(first) : line === first.trimEnd()) ? [] : null;
    if (!line.startsWith(first)) return null;
    const values: string[] = [];
    let at = first.length;
    // A marker stands for at least one character: `PASSWORD=` is not `PASSWORD=[redacted]`.
    for (const part of rest) {
      const found = line.indexOf(part, at + 1);
      if (found === -1) return null;
      values.push(line.slice(at, found));
      at = found + part.length;
    }
    const end = cut ? last : last.trimEnd();
    const to = cut ? line.indexOf(end, at + 1) : line.length - end.length;
    return to > at && line.startsWith(end, to) ? [...values, line.slice(at, to)] : null;
  };
  return {
    valuesIn,
    hasMarks: last !== undefined,
    /** Whether it holds enough of the line to tell it from another one. */
    telling: (parts.join('').match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= MIN_TELLING,
    /** A piece that the line has word for word, '' when there is none: a quick search for it rules out most lines. */
    token: words.reduce((longest, word) => (word.length > longest.length ? word : longest), ''),
  };
}
type Pattern = ReturnType<typeof excerptPattern>;

export interface SearchedFile {
  content: string;
  /** Its lines, whitespace-normalized. */
  lines(): readonly string[];
  /** The numbers (1-based) of the lines that hold `token`: all of them when it is ''. */
  linesWith(token: string): readonly number[];
  /** A line (1-based) as it would be stored now. */
  excerptOf(line: number): string;
}

export interface Spot {
  path: string;
  /** 1-based. */
  line: number;
  /** The line itself, whitespace-normalized. */
  text: string;
  /** Whether what was hidden in the line is another value now, or only a reference to one: that can be the fix. */
  changed: boolean;
  /** Whether it is the flagged line for sure, and not one of several that read the same. */
  sure: boolean;
}

/** The lines of the other files that read exactly like this one. */
export function copiesElsewhere(files: ReadonlyMap<string, SearchedFile>, path: string, text: string, excerpt: string): number {
  const { token } = excerptPattern(excerpt);
  let count = 0;
  for (const [other, file] of files) {
    if (other === path || !file.content.includes(token)) continue;
    count += file.linesWith(token).filter((line) => file.lines()[line - 1] === text).length;
  }
  return count;
}

/** A line to look for. */
export interface EarlierLine extends EarlierFindingV1 {
  /** Present when it is not the line that the finding was last flagged on, but one that it was on before, or may be on. */
  former?: true;
  /** Present when a former line reads like the last one: wherever that went, the last one is looked for. This one counts only where it stood. */
  onlyThere?: true;
}

/**
 * Where the flagged line of each finding is now, by the finding's key: null when it is nowhere any
 * more, and no entry when its file is in the source and could not be read (`leftOut`).
 *
 * A line counts as still there when it stands in its file unchanged; when its file is gone and any
 * other has it; when there are more copies of it in other files than there were, since it was moved
 * then; and when only the secret in it is another one. Findings from before lines had a fingerprint,
 * or from under another key, go by their excerpt. That does not tell what was hidden or how many
 * copies there were, so when in doubt their line is still there.
 *
 * Lines of several findings can read the same. A copy is known to be another finding's only when that
 * one is unresolved and was last flagged right there, or when only its file has the name of the file
 * the copy is in. Any other copy can be either one's, so it is a place for both: that one of them is
 * taken to be there does not show that the line of the other one is gone.
 */
export async function locateEarlier(
  findings: readonly EarlierLine[],
  files: ReadonlyMap<string, SearchedFile>,
  leftOut: readonly string[],
  fingerprint: Fingerprint,
  pause: () => Promise<void>,
): Promise<Map<string, Spot | null>> {
  const keyName = fingerprint('').split('.')[0]!;
  const prints = new Map<string, string>();
  const textAt = (path: string, line: number): string => files.get(path)!.lines()[line - 1]!;
  const printAt = (path: string, line: number): string => {
    const at = `${line} ${path}`;
    let print = prints.get(at);
    if (print === undefined) prints.set(at, (print = fingerprint(textAt(path, line))));
    return print;
  };
  const hasPrint = (finding: EarlierFindingV1): boolean => finding.line_id?.split('.')[0] === keyName;

  /** Whether a line can be the one of an excerpt, with the same values hidden in it or with others, but not with none. */
  const fits = (pattern: Pattern, excerpt: string, path: string, line: number): boolean =>
    pattern.valuesIn(textAt(path, line)) !== null && (!pattern.hasMarks || files.get(path)!.excerptOf(line) === excerpt);
  const onlyReferences = (pattern: Pattern, text: string): boolean => pattern.hasMarks && (pattern.valuesIn(text) ?? []).every((value) => REFERENCE.test(value.trim()));
  /** Whether a line reads like the flagged one, as far as that is known. */
  const isFlagged = (finding: EarlierFindingV1, pattern: Pattern) => (path: string, line: number): boolean => {
    if (hasPrint(finding)) return printAt(path, line) === finding.line_id;
    return pattern.telling && pattern.hasMarks ? pattern.valuesIn(textAt(path, line)) !== null : fits(pattern, finding.excerpt, path, line);
  };
  const spotAt = (finding: EarlierFindingV1, pattern: Pattern, path: string, line: number): Spot => {
    const text = textAt(path, line);
    return { path, line, text, changed: hasPrint(finding) ? printAt(path, line) !== finding.line_id : onlyReferences(pattern, text), sure: true };
  };

  /** The line of the finding's own file that `is` it, nearest to where it was; the first on a tie. */
  const inOwnFile = (finding: EarlierFindingV1, pattern: Pattern, is: (path: string, line: number) => boolean): Spot | null => {
    const lines = files.get(finding.path)?.lines() ?? [];
    let best: number | null = null;
    for (let line = 1; line <= lines.length; line++) {
      if (lines[line - 1] === '' || (best !== null && Math.abs(best - finding.line) <= Math.abs(line - finding.line))) continue;
      if (is(finding.path, line)) best = line;
    }
    return best === null ? null : spotAt(finding, pattern, finding.path, best);
  };
  const inOtherFiles = (finding: EarlierFindingV1, pattern: Pattern): Spot[] =>
    [...files]
      .filter(([path, file]) => path !== finding.path && file.content.includes(pattern.token))
      .flatMap(([path, file]) => file.linesWith(pattern.token).filter((line) => file.lines()[line - 1] !== '' && isFlagged(finding, pattern)(path, line)).map((line) => spotAt(finding, pattern, path, line)));

  const spots = new Map<string, Spot | null>();
  // The places that are spoken for, with the flagged line they are taken by: several findings can be about one line.
  const taken = new Map<string, string>();
  const lineOf = (finding: EarlierFindingV1): string => `${finding.path}\n${finding.excerpt}`;
  const placeOf = (spot: Spot): string => `${spot.path}\n${spot.text}`;
  const isFree = (finding: EarlierFindingV1, spot: Spot, by: ReadonlyMap<string, string> = taken): boolean => (by.get(placeOf(spot)) ?? lineOf(finding)) === lineOf(finding);
  /** Where a finding was before, or one that is resolved, says nothing of whose line stands there now. */
  const canTake = ({ former, resolved }: EarlierLine): boolean => !former && !resolved;
  const settle = (finding: EarlierLine, spot: Spot): void => {
    if (canTake(finding)) taken.set(placeOf(spot), lineOf(finding));
    spots.set(finding.key, spot);
  };
  const isLeftOut = (path: string): boolean => leftOut.some((left) => path === left || path.startsWith(`${left}/`));

  const patterns = new Map(findings.map((finding) => [finding.key, excerptPattern(finding.excerpt)] as const));
  for (const finding of findings) {
    await pause();
    const pattern = patterns.get(finding.key)!;
    const spot = inOwnFile(finding, pattern, isFlagged(finding, pattern));
    if (spot) settle(finding, spot);
  }
  /** What is known to be another finding's, before anything that was moved is looked for. */
  const standing = new Map(taken);
  /** By fingerprint: the places where a finding was last flagged and that do not have the line any more. */
  const left = new Map<string, Set<string>>();
  for (const finding of findings) {
    if (!canTake(finding) || !hasPrint(finding) || spots.has(finding.key) || isLeftOut(finding.path)) continue;
    left.set(finding.line_id!, (left.get(finding.line_id!) ?? new Set()).add(`${finding.line} ${finding.path}`));
  }
  /** How many copies of the line there would be in other files if it had not been moved to one: those there were, without the ones that are known to be gone. */
  const copiesExpected = (finding: EarlierLine): number =>
    (finding.copies ?? 0) - [...(left.get(finding.line_id!) ?? [])].filter((place) => place.slice(place.indexOf(' ') + 1) !== finding.path).length;

  /** Settles on the line of its own file that differs from the flagged one only in the secret, if there is one. */
  const settleOnOtherSecret = (finding: EarlierLine): void => {
    if (!hasPrint(finding) || !finding.secret) return;
    const pattern = patterns.get(finding.key)!;
    const spot = inOwnFile(finding, pattern, (own, line) => fits(pattern, finding.excerpt, own, line) && !onlyReferences(pattern, textAt(own, line)) && isFree(finding, spotAt(finding, pattern, own, line)));
    if (spot) settle(finding, spot);
  };

  const moved: Array<{ finding: EarlierLine; copies: Spot[] }> = [];
  for (const finding of findings) {
    const { key, path } = finding;
    if (spots.has(key) || isLeftOut(path)) continue;
    spots.set(key, null);
    if (finding.resolved) continue;
    await pause();
    const pattern = patterns.get(key)!;
    const gone = !files.has(path);
    // An excerpt with something hidden in it fits examples of a settings file as well, so it is only followed when its file is gone.
    const copies = !finding.onlyThere && (hasPrint(finding) || !pattern.hasMarks || (gone && pattern.telling)) ? inOtherFiles(finding, pattern) : [];
    if (copies.length > (gone || !hasPrint(finding) ? 0 : Math.max(0, copiesExpected(finding)))) moved.push({ finding, copies });
    else settleOnOtherSecret(finding);
  }
  // Files that kept their name first, so that two that were moved together are not mixed up.
  const nameOf = (path: string): string => path.split('/').at(-1) ?? path;
  const isNamesake = (finding: EarlierLine, spot: Spot): boolean => nameOf(spot.path) === nameOf(finding.path);
  const takenByName = new Set<string>();
  for (const sameName of [true, false]) {
    for (const { finding, copies } of moved) {
      const free = spots.get(finding.key) ? [] : copies.filter((spot) => isFree(finding, spot) && (!sameName || isNamesake(finding, spot)));
      if (!free[0]) continue;
      settle(finding, { ...free[0], sure: free.length === 1 });
      if (sameName && canTake(finding)) takenByName.add(placeOf(free[0]));
    }
  }
  // The copies elsewhere were other findings' lines, so it was not moved.
  for (const { finding } of moved) if (!spots.get(finding.key)) settleOnOtherSecret(finding);
  // Unless nothing tells whose line a copy is: another one that was moved may have got what is this one's.
  for (const { finding, copies } of moved) {
    const either = spots.get(finding.key) ? [] : copies.filter((spot) => isFree(finding, spot, standing) && (isNamesake(finding, spot) || !takenByName.has(placeOf(spot))));
    if (either[0]) spots.set(finding.key, { ...either[0], sure: either.length === 1 });
  }
  return spots;
}

/** Where all the lines that a finding was flagged on are now. */
export interface Whereabouts {
  /** The first of its lines that is still there, the one flagged last before the others. Null when none is, undefined when none was found and one could not be looked for. */
  spot: Spot | null | undefined;
  /** All the places where one of its lines is, `spot` first. */
  places: readonly Spot[];
  /** The files of the lines that are nowhere any more. */
  goneFrom: readonly string[];
  /** Whether a line of it could not be looked for. */
  unknown: boolean;
}

/** Whether two lines read the same, as far as both are on record in the same way. */
function readsLike(a: FlaggedLineV1, b: FlaggedLineV1): boolean {
  return a.line_id === undefined && b.line_id === undefined ? a.excerpt === b.excerpt : a.line_id === b.line_id;
}

/** `locateEarlier` for findings that name `other_lines` as well: a finding is only gone when all of its lines are. */
export async function locateFindings(
  findings: readonly EarlierFindingV1[],
  files: ReadonlyMap<string, SearchedFile>,
  leftOut: readonly string[],
  fingerprint: Fingerprint,
  pause: () => Promise<void>,
): Promise<Map<string, Whereabouts>> {
  // Each line is looked for on its own. A key of the contract has no line break in it, so these cannot be mistaken for one.
  const lineKey = (key: string, n: number): string => (n === 0 ? key : `${key}\n${n}`);
  const others = findings.flatMap(({ other_lines = [], ...finding }) =>
    other_lines.map((line, i): EarlierLine => ({ key: lineKey(finding.key, i + 1), title: finding.title, severity: finding.severity, ...line, former: true, ...(readsLike(line, finding) ? { onlyThere: true } : {}) })));
  const spots = await locateEarlier([...findings, ...others], files, leftOut, fingerprint, pause);
  return new Map(findings.map((finding) => {
    const lines = [finding, ...(finding.other_lines ?? [])].map(({ path }, n) => ({ path, spot: spots.get(lineKey(finding.key, n)) }));
    const places: Spot[] = [];
    for (const { spot } of lines) if (spot && !places.some((place) => place.path === spot.path && place.line === spot.line)) places.push(spot);
    const unknown = lines.some(({ spot }) => spot === undefined);
    return [finding.key, { spot: places[0] ?? (unknown ? undefined : null), places, goneFrom: lines.flatMap(({ path, spot }) => (spot === null ? [path] : [])), unknown }];
  }));
}
