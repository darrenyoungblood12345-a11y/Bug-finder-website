import { secretKeyParts } from '../checks/secret-keys.ts';
import { CHECK_COMMITTED_SECRETS } from '../checks/catalog.ts';
import type { SecretPlace, Store } from '../core/ports.ts';
import type { Finding } from '../core/types.ts';
import type { CheckResultV1, ObservationV1 } from '../lab/contract.ts';
import { isUnresolved } from './dismissal.ts';
import { blockOf, evidenceReader, hasVerdict, isProblemObservation } from './ledger.ts';

/**
 * The lab reads one commit and numbers the secrets that a file has under one name from top to
 * bottom. Take out the first of two, and the second one gets its key, with its finding and what was
 * said of it. The website knows what was found before, so it gives each secret the key of the
 * finding that it is.
 *
 * The values are stored nowhere, so for some it cannot be told. A mistake between two open findings
 * hides nothing, and rather one of them stays open than that a new one is opened and it is closed. A
 * finding that its owner marked as "Not a problem" is another matter: whatever is taken for it is
 * out of sight. So it only gets a secret that stands where its own did, or that can be no other
 * one's. When that is not known, the secret is a new finding, and is asked about.
 */

type Place = Pick<SecretPlace, 'line' | 'text' | 'block'>;
interface Hit extends Place {
  observation: ObservationV1;
  order: number;
}
interface Known {
  finding: Finding;
  order: number;
  /** The block that it is known to stand in. */
  block: string | null;
}
/** A secret as the last result that had some of its group reported it. */
interface Seen extends Place {
  key: string;
  position: number;
}

/** Whether the finding is waiting for its secret to be taken out. */
const isActive = ({ finding }: Known): boolean => isUnresolved(finding) && !finding.dismissal;
const isMarked = ({ finding }: Known): boolean => !!finding.dismissal;

/** The results as they are stored: with the secrets in them under the keys of the findings that they are. */
export function withKnownSecrets(store: Store, projectId: string, results: readonly CheckResultV1[]): CheckResultV1[] {
  return results.map((result) => (result.check.id === CHECK_COMMITTED_SECRETS.id && result.observations.length > 0 ? { ...result, observations: rekeyed(store, projectId, result.observations) } : result));
}

function rekeyed(store: Store, projectId: string, observations: readonly ObservationV1[]): ObservationV1[] {
  const hits = new Map<string, Hit[]>();
  for (const observation of observations) {
    const { group, order } = secretKeyParts(observation.key);
    const { text, block } = observation.evidence.find(({ type }) => type === 'source_excerpt')?.data ?? {};
    const line = observation.location.type === 'source' ? observation.location.line_start : null;
    hits.set(group, [...(hits.get(group) ?? []), { observation, order, line, text: typeof text === 'string' ? text : null, block: typeof block === 'string' ? block : null }]);
  }
  const reader = evidenceReader(store, projectId);
  const known = new Map<string, Known[]>();
  const seen = new Map<string, Map<string, Seen[]>>();
  for (const finding of store.listFindingsForProject(projectId)) {
    if (finding.checkId !== CHECK_COMMITTED_SECRETS.id) continue;
    const { group, order } = secretKeyParts(finding.key);
    if (!hits.has(group)) continue;
    const samples = reader.samples(finding.checkId, finding.key).filter(({ result, observation }) => hasVerdict(result) && isProblemObservation(observation));
    known.set(group, [...(known.get(group) ?? []), { finding, order, block: blockOf(samples.findLast(({ observation }) => blockOf(observation) !== null)?.observation ?? null) }]);
    const byResult = seen.get(group) ?? new Map<string, Seen[]>();
    for (const { result, observation } of samples) if (observation?.secret) byResult.set(result.id, [...(byResult.get(result.id) ?? []), { ...observation.secret, key: finding.key }]);
    seen.set(group, byResult);
  }
  const changed = new Map<ObservationV1, ObservationV1>();
  for (const [group, of] of hits) {
    const byResult = seen.get(group);
    const last = reader.results(CHECK_COMMITTED_SECRETS.id).findLast(({ result }) => byResult?.has(result.id));
    for (const [observation, now] of identified(group, of, known.get(group) ?? [], last ? byResult!.get(last.result.id)! : [])) changed.set(observation, now);
  }
  return observations.map((observation) => changed.get(observation)!);
}

const agree = <T>(a: T | null, b: T | null): boolean => a === null || b === null || a === b;
const inFile = (a: Place, b: Place): number => (a.line ?? 0) - (b.line ?? 0);

/**
 * Which secret of now stands where each one of the last result did, when nothing but lines above
 * them was added or taken out. With others added to them, it takes two that kept their distance, and
 * only one way to find them again. Null when that is not so.
 */
function standingAsBefore(before: readonly Seen[], now: readonly Hit[]): Array<[Hit, Seen]> | null {
  if (before.length === 0 || now.length < before.length || [...before, ...now].some(({ line }) => line === null)) return null;
  const [was, is] = [[...before].sort((a, b) => inFile(a, b) || a.position - b.position), [...now].sort((a, b) => inFile(a, b) || a.order - b.order)];
  const movedBy = (shift: number): Array<[Hit, Seen]> | null => {
    const lines = new Set(was.map(({ line }) => line! + shift));
    const there = is.filter(({ line }) => lines.has(line!));
    const pairs = there.length === was.length ? there.map((hit, i): [Hit, Seen] => [hit, was[i]!]) : [];
    return pairs.length > 0 && pairs.every(([hit, one]) => hit.line === one.line! + shift && agree(hit.block, one.block) && agree(hit.text, one.text)) ? pairs : null;
  };
  if (was.length === is.length) return movedBy(is[0]!.line! - was[0]!.line!);
  if (was.length === 1) return null;
  const ways = [...new Set(is.map(({ line }) => line! - was[0]!.line!))].map(movedBy).filter((way) => way !== null);
  return ways.length === 1 ? ways[0]! : null;
}

/** The secrets of one group (one file, rule and name) as they are stored. `before`: those of the last result that had some. */
function identified(group: string, hits: readonly Hit[], known: readonly Known[], before: readonly Seen[]): Map<ObservationV1, ObservationV1> {
  let left = [...hits].sort((a, b) => a.order - b.order);
  let free = [...known].sort((a, b) => a.order - b.order);
  const is = new Map<Hit, Known>();
  const take = (pairs: ReadonlyArray<readonly [Hit, Known]>): void => {
    for (const [hit, one] of pairs) is.set(hit, one);
    left = left.filter((hit) => !is.has(hit));
    free = free.filter((one) => !pairs.some(([, taken]) => taken === one));
  };

  /** Those that stand where they stood. One with a mark that was taken out since must be back on the very same line. */
  const stay = (then: readonly Seen[], now: readonly Hit[]): void =>
    take((standingAsBefore(then, now) ?? []).flatMap(([hit, { key, line }]) =>
      known.filter((one) => one.finding.key === key && (!isMarked(one) || isUnresolved(one.finding) || hit.line === line)).map((one) => [hit, one] as const)));
  /** Where all of the candidates have a mark, and there are no more secrets than that, no other one is among them as far as is known. */
  const allMarked = (some: readonly Hit[], candidates: readonly Known[]): void => {
    if (some.length <= candidates.length && candidates.every(isMarked)) take(some.map((hit, i) => [hit, candidates[i]!]));
  };
  /**
   * Pairs these off by their order, all but those with a mark. When there are more findings than
   * secrets, those that wait for theirs to be taken out come first.
   */
  const pair = (some: readonly Hit[], candidates: readonly Known[]): void => {
    const chosen = candidates.filter((one) => !isMarked(one)).sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || a.order - b.order).slice(0, some.length).sort((a, b) => a.order - b.order);
    // The one that comes after another one still does, also when that one has a mark.
    const all = candidates.filter((one) => chosen.includes(one) || (isMarked(one) && isUnresolved(one.finding)));
    take(chosen.map((one, i) => [some[some.length >= all.length ? all.indexOf(one) : i]!, one] as const));
  };

  const blocks = new Set(left.map(({ block }) => block));
  if (blocks.has(null) || before.some(({ block }) => block === null)) stay(before, left);
  else for (const block of blocks) stay(before.filter((one) => one.block === block), left.filter((hit) => hit.block === block));

  for (const block of blocks) if (block !== null) allMarked(left.filter((hit) => hit.block === block), free.filter((one) => isUnresolved(one.finding) && one.block === block));
  // An open finding of which that is not known either can be any of them, whichever it was given.
  if (!known.some((one) => isActive(one) && (one.block === null || free.includes(one)))) allMarked(left, free.filter((one) => isUnresolved(one.finding) && (blocks.has(null) || one.block === null)));

  for (const block of blocks) if (block !== null) pair(left.filter((hit) => hit.block === block), free.filter((one) => one.block === block));
  // On one of the two sides it is not on record where they stood: from before that was looked at, or from a lab that does not.
  pair(left.filter((hit) => hit.block !== null), free.filter((one) => one.block === null));
  pair(left.filter((hit) => hit.block === null), free);
  // A block that got another name, or a value that was moved to another one: rather still open than taken for a new one and a fixed one.
  pair(left, free.filter((one) => isActive(one) || (isMarked(one) && isUnresolved(one.finding))));

  // One without a secret now may be the one that another finding got.
  const missing = free.filter(({ finding }) => isUnresolved(finding));
  const isUnsure = ({ block }: Hit, one: Known): boolean => block !== null && block !== one.block && missing.some((other) => other.block === null || one.block !== null);
  const used = new Set(known.map(({ finding }) => finding.key));
  const keyOf = (hit: Hit): string => {
    let key = is.get(hit)?.finding.key;
    if (key !== undefined) return key;
    key = hit.observation.key;
    for (let n = 1; used.has(key); n++) key = n === 1 ? group : `${group}-${n}`;
    used.add(key);
    return key;
  };
  return new Map([...hits].sort((a, b) => a.order - b.order).map((hit) => {
    const one = is.get(hit);
    const evidence = one && isUnsure(hit, one) ? hit.observation.evidence.map((e) => (e.type === 'source_excerpt' ? { ...e, data: { ...e.data, block_unsure: true } } : e)) : hit.observation.evidence;
    return [hit.observation, { ...hit.observation, key: keyOf(hit), evidence }] as const;
  }));
}
