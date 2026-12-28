import { CHECK_COMMITTED_SECRETS } from '../../checks/catalog.ts';
import type { CheckResultV1, ObservationV1, Severity } from '../contract.ts';
import type { SourceFile } from '../ports.ts';
import { hideLiterals, literalsModeForFile, modeForFile, redactText } from '../redact.ts';
import { clipText, elapsedMs, EXPORT_IGNORE_NOTE, isExportIgnore, noVerdictResult, omittedCoverage, plainText, sourceCoverage } from './common.ts';
import { observationKey } from './cookie-flags-source.ts';
import { inReviewScope, isSourceFileName } from './model-source-review.ts';
import { findSecrets, isExamplePath } from './secret-rules.ts';
import type { SecretHit } from './secret-rules.ts';
import { blocksAround } from './setting-block.ts';

const KIND = 'source_review' as const;
/** The most a result may hold (see the job contract). The most serious are reported first. */
const MAX_OBSERVATIONS = 50;
/** A repository with more than this is not read any further. */
const MAX_HITS = 1_000;
const EXCERPT_MAX = 200;
/** Characters before a value that are looked at for its excerpt. */
const BEFORE_MAX = 160;
const NAME_MAX = 80;
/** Characters read between two pauses that let other work (and an abort) through. */
const YIELD_EVERY_CHARS = 2_000_000;

const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 };

const REMEDIATION =
  'Treat it as leaked. First revoke it, or replace it with a new one, where it was given out. Taking it out of the file is not enough: it stays in the history of the repository, and in every copy of it. ' +
  'Then read the new one from an environment variable or a secret store, and list files such as .env in .gitignore.';

export interface CommittedSecretsOptions {
  /** The job was stopped: the returned promise rejects with the signal's reason. */
  signal?: AbortSignal;
  /**
   * Milliseconds this check has left. At 0 it reads no further file and reports what it found in
   * the ones it did read, with the others named as not reviewed.
   */
  leftMs?: () => number;
  /** Paths the snapshot reader left out (too large, binary, over the source budget). */
  omitted?: ReadonlyArray<{ path: string; reason?: string }>;
}

interface PlacedHit extends SecretHit {
  path: string;
  excerpt: string;
  /** See setting-block.ts. */
  block: string;
}

/**
 * What may be kept of the line: the text up to the value, itself redacted. Nothing after the value is
 * kept, because where a secret ends is a guess: the rest of the line can be a part of it. For
 * the same reason a second value on a line is shown with its own name only.
 */
function excerptOf(file: SourceFile, hit: SecretHit, firstOnLine: boolean): string {
  const { content } = file;
  const lineStart = Math.max(content.lastIndexOf('\n', hit.start - 1), content.lastIndexOf('\r', hit.start - 1)) + 1;
  const cut = firstOnLine && hit.start - lineStart > BEFORE_MAX;
  // A long line is cut where the statement about the value begins, never inside a word that may be another secret.
  const from = firstOnLine && !cut ? lineStart : Math.max(hit.from, lineStart);
  const before = hit.start - from > BEFORE_MAX ? '' : content.slice(from, hit.start);
  const known = redactText(before, modeForFile(file.path)).text;
  const shown = hideLiterals(known, literalsModeForFile(file.path)).text;
  return clipText(plainText(`${from > lineStart ? '... ' : ''}${shown.trimStart()}[redacted]`), EXCERPT_MAX);
}

function toObservation(hit: PlacedHit, key: string): ObservationV1 {
  const filePath = plainText(hit.path);
  const name = hit.name === null ? null : clipText(plainText(hit.name), NAME_MAX);
  const where = `Line ${hit.line} of ${clipText(filePath, 300)}`;
  const about = name === null ? '' : `, under the name ${name}`;
  const example = isExamplePath(hit.path) ? ' The file looks like a test, an example or a document, so the value may be made up.' : '';
  return {
    key,
    // Told apart in a list of findings by the file and the name.
    title: `${hit.what.charAt(0).toUpperCase()}${hit.what.slice(1)} in ${clipText(filePath.split('/').at(-1) ?? '', 60)}${name === null ? '' : `: ${clipText(name, 50)}`} (suspected from source)`,
    status: 'suspected',
    severity: hit.severity,
    expected: 'No password, key or token is written into a file of the repository.',
    observed: clipText(`${where} has what looks like ${hit.what}${about}.${example} It was found by reading the file and was not tried, so whether it works is not known.`, 1000),
    location: { type: 'source', path: clipText(filePath, 400), line_start: hit.line, line_end: hit.line },
    remediation: REMEDIATION,
    evidence: [
      {
        type: 'source_excerpt',
        summary: clipText(`${filePath}, line ${hit.line}`, 500),
        data: { path: clipText(filePath, 400), line: hit.line, text: hit.excerpt, block: hit.block },
        redactions: ['the suspected secret and what follows it on the line'],
      },
    ],
  };
}

function pause(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Looks for passwords, keys and tokens in every text file of the snapshot. The value itself goes
 * nowhere: not into the result, and no digest of it either, because a digest confirms a guessed
 * password. So a finding is known by its file, its rule and the name of the setting, and a secret
 * that was replaced by another one in the same place is still the same finding. Two that have all of
 * that in common are told apart by the names of the blocks around them (`block` in the evidence): the
 * website, which knows what was found before, goes by it (see src/checks/secret-keys.ts).
 */
export async function committedSecretsResult(files: readonly SourceFile[], options: CommittedSecretsOptions = {}): Promise<CheckResultV1> {
  const started = performance.now();
  const check = CHECK_COMMITTED_SECRETS;
  const { signal } = options;
  const throwIfAborted = () => {
    if (signal?.aborted) throw signal.reason ?? new DOMException('The review was aborted.', 'AbortError');
  };
  throwIfAborted();
  const omitted = options.omitted ?? [];
  const left = omittedCoverage(omitted, inReviewScope, isSourceFileName);
  if (files.length === 0) {
    const none = left.paths.length === 0 && !left.indeterminate;
    return noVerdictResult(
      check,
      KIND,
      none ? 'unsupported' : 'error',
      none ? 'No text files were found, so nothing was looked at.' : 'The search for secrets did not run.',
      none ? 'This check reads the text files of a commit, and the snapshot has none.' : 'Every file that this check would read was left out when the snapshot was read (for example because it is too large).',
      elapsedMs(started),
    );
  }

  const hits: PlacedHit[] = [];
  let read = 0;
  let sincePause = 0;
  let outOfTime = false;
  for (const file of files) {
    if (hits.length >= MAX_HITS) break;
    if (sincePause >= YIELD_EVERY_CHARS) {
      sincePause = 0;
      await pause();
      throwIfAborted();
    }
    // Asked here and not learned from a timer, which cannot fire while files are being read.
    if ((options.leftMs?.() ?? 1) <= 0) {
      outOfTime = true;
      break;
    }
    let lastLine = 0;
    const found = findSecrets(file, MAX_HITS - hits.length);
    const blocks = blocksAround(file, found);
    for (const [i, hit] of found.entries()) {
      hits.push({ ...hit, path: file.path, excerpt: excerptOf(file, hit, hit.line !== lastLine), block: blocks[i]! });
      lastLine = hit.line;
    }
    sincePause += file.content.length;
    read++;
  }
  throwIfAborted();
  const stopped = hits.length >= MAX_HITS;
  const unread = files.slice(read).map((file) => file.path);
  // What a cap hid is in no list of files, so then nothing is known to be absent.
  const coverage = sourceCoverage([...unread, ...left.paths], left.indeterminate || stopped || hits.length > MAX_OBSERVATIONS);

  const limits: string[] = [];
  if (left.paths.length > 0) limits.push(`${left.paths.length} file(s) were left out when the snapshot was read (for example because they are too large) and were not looked at.`);
  if (omitted.some((entry) => entry.reason?.startsWith('source budget reached'))) limits.push('The snapshot is larger than the source budget, so some of its files were not read.');
  if (omitted.some(isExportIgnore)) limits.push(EXPORT_IGNORE_NOTE);
  const limitNote = limits.length > 0 ? ` ${limits.join(' ')}` : '';

  if (hits.length === 0) {
    if (outOfTime) {
      return noVerdictResult(
        check,
        KIND,
        'error',
        'The time for this check ran out, so it has no verdict.',
        `${unread.length} of ${files.length} file(s) were not read in the time this check had, so no conclusion was drawn. The operator of the lab can give jobs more time with LAB_JOB_TIMEOUT_MS.`,
        elapsedMs(started),
      );
    }
    return {
      check: { id: check.id, version: check.version },
      kind: KIND,
      outcome: 'nothing_flagged',
      summary: clipText(
        `Read ${files.length} text file(s); no password, key or token was recognized. Only the files of this commit were read, not the history: a secret that was taken out earlier is still in it, and works until it is revoked.${limitNote}`,
        1000,
      ),
      reason: null,
      observations: [],
      duration_ms: elapsedMs(started),
      coverage,
    };
  }

  // The keys are given out in the order of the files, so they do not depend on what else was found.
  const keys = new Set<string>();
  const keyed = hits.map((hit) => {
    const base = observationKey(hit.path, hit.rule, hit.name ?? '');
    let key = base;
    for (let n = 2; keys.has(key); n++) key = `${base}-${n}`;
    keys.add(key);
    return { hit, key };
  });
  const reported = keyed.sort((a, b) => SEVERITY_ORDER[a.hit.severity] - SEVERITY_ORDER[b.hit.severity]).slice(0, MAX_OBSERVATIONS);
  const notes: string[] = [];
  if (hits.length > reported.length) notes.push(`Only the ${reported.length} most serious are listed.`);
  if (stopped && unread.length > 0) notes.push(`The search stopped there, and ${unread.length} file(s) were not read.`);
  if (outOfTime) notes.push(`The time for this check ran out, and ${unread.length} of ${files.length} file(s) were not read.`);
  const count = stopped || outOfTime ? `at least ${hits.length}` : String(hits.length);
  return {
    check: { id: check.id, version: check.version },
    kind: KIND,
    outcome: 'flagged',
    summary: clipText(
      `Found ${count} place(s) in the files of this commit with what looks like a password, key or token.${notes.map((note) => ` ${note}`).join('')} None of them was tried, and the values themselves are not stored.${limitNote}`,
      1000,
    ),
    reason: null,
    observations: reported.map(({ hit, key }) => toObservation(hit, key)),
    duration_ms: elapsedMs(started),
    coverage,
  };
}
