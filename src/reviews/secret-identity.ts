import { secretKeyParts } from '../checks/secret-keys.ts';
import { CHECK_COMMITTED_SECRETS } from '../checks/catalog.ts';
import type { Store } from '../core/ports.ts';
import type { Finding } from '../core/types.ts';
import type { CheckResultV1, ObservationV1 } from '../lab/contract.ts';
import { isUnresolved } from './dismissal.ts';
import { evidenceReader } from './ledger.ts';

/**
 * The lab reads one commit and numbers the secrets that a file has under one name from top to
 * bottom. Take out the first of two, and the second one gets its key, with its finding and what was
 * said of it. The website knows what was found before, so it gives each secret the key of the
 * finding that it is.
 */

interface Known {
  finding: Finding;
  order: number;
  block: string | null;
}
interface Hit {
  observation: ObservationV1;
  block: string | null;
}

/** Whether the finding is waiting for its secret to be taken out. */
const isActive = ({ finding }: Known): boolean => isUnresolved(finding) && !finding.dismissal;

/** The results as they are stored: with the secrets in them under the keys of the findings that they are. */
export function withKnownSecrets(store: Store, projectId: string, results: readonly CheckResultV1[]): CheckResultV1[] {
  return results.map((result) => (result.check.id === CHECK_COMMITTED_SECRETS.id && result.observations.length > 0 ? { ...result, observations: rekeyed(store, projectId, result.observations) } : result));
}

function rekeyed(store: Store, projectId: string, observations: readonly ObservationV1[]): ObservationV1[] {
  const hits = new Map<string, Hit[]>();
  for (const observation of observations) {
    const { group } = secretKeyParts(observation.key);
    const block = observation.evidence.find(({ type }) => type === 'source_excerpt')?.data['block'];
    hits.set(group, [...(hits.get(group) ?? []), { observation, block: typeof block === 'string' ? block : null }]);
  }
  const known = new Map<string, Known[]>();
  const reader = evidenceReader(store, projectId);
  for (const finding of store.listFindingsForProject(projectId)) {
    if (finding.checkId !== CHECK_COMMITTED_SECRETS.id) continue;
    const { group, order } = secretKeyParts(finding.key);
    if (!hits.has(group)) continue;
    // Its last sample that says in which block it stood.
    const block = reader.samples(finding.checkId, finding.key).findLast(({ observation }) => observation !== null && observation.block !== null)?.observation?.block ?? null;
    known.set(group, [...(known.get(group) ?? []), { finding, order, block }]);
  }
  const keys = new Map<ObservationV1, string>();
  for (const [group, of] of hits) for (const [observation, key] of keysIn(group, of, known.get(group) ?? [])) keys.set(observation, key);
  return observations.map((observation) => ({ ...observation, key: keys.get(observation)! }));
}

/** The keys of the secrets of one group: one file, rule and name. */
function keysIn(group: string, hits: readonly Hit[], known: readonly Known[]): Map<ObservationV1, string> {
  const orderOf = ({ observation }: Hit): number => secretKeyParts(observation.key).order;
  let left = [...hits].sort((a, b) => orderOf(a) - orderOf(b));
  let free = [...known].sort((a, b) => a.order - b.order);
  const keys = new Map<ObservationV1, string>();
  /** Pairs these off by their order. When there are more findings than secrets, those that wait for theirs to be taken out come first: a real one must not go by another one's mark. */
  const pair = (some: readonly Hit[], candidates: readonly Known[]): void => {
    const chosen = [...candidates].sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || a.order - b.order).slice(0, some.length).sort((a, b) => a.order - b.order);
    chosen.forEach(({ finding }, i) => keys.set(some[i]!.observation, finding.key));
    left = left.filter(({ observation }) => !keys.has(observation));
    free = free.filter((one) => !chosen.includes(one));
  };

  for (const block of new Set(left.map((hit) => hit.block))) if (block !== null) pair(left.filter((hit) => hit.block === block), free.filter((one) => one.block === block));
  // On one of the two sides it is not on record where they stood: from before that was looked at, or from a lab that does not.
  pair(left.filter((hit) => hit.block !== null), free.filter((one) => one.block === null));
  pair(left.filter((hit) => hit.block === null), free);
  // A block that got another name, or a value that was moved to another one: rather still open than taken for a new one and a fixed one.
  pair(left, free.filter(isActive));

  const used = new Set([...known.map(({ finding }) => finding.key), ...keys.values()]);
  for (const { observation } of left) {
    let key = observation.key;
    for (let n = 1; used.has(key); n++) key = n === 1 ? group : `${group}-${n}`;
    used.add(key);
    keys.set(observation, key);
  }
  return keys;
}
