/**
 * The keys that the committed-secrets check gives what it finds: `<file, rule and name of the
 * setting>[-<n>]`, where `-2` is the second one in the file. The value itself is in no key, not even
 * as a digest. So values that stand in one file under one name are told apart by the block around
 * them, `production` or `staging` (`block` in their evidence, see src/lab/checks/setting-block.ts),
 * and where that is the same too, only by their order. An order says nothing across commits: when
 * the first of two is taken out, the second one is the first.
 */
const KEY = /^(.+:[a-z0-9-]+:[0-9a-f]{12})(?:-(\d{1,4}))?$/;

/** What the lab calls `group`: the file, the rule and the name; and which one of them it is, from 1. */
export function secretKeyParts(key: string): { group: string; order: number } {
  const match = KEY.exec(key);
  return match ? { group: match[1]!, order: Number(match[2] ?? 1) } : { group: key, order: 1 };
}

export interface FoundSecret {
  key: string;
  /** A digest of the names of the blocks around it, '' outside of all; null when that is not on record, as for all that was found before this was looked at. */
  block: string | null;
}

/** Whether they stand in one file, by one rule and under one name. */
export function sameGroup(a: string, b: string): boolean {
  return secretKeyParts(a).group === secretKeyParts(b).group;
}

/** Whether nothing but their order tells two of them apart: then either can be the other one in another commit. */
export function sameSetting(a: FoundSecret, b: FoundSecret): boolean {
  return sameGroup(a.key, b.key) && (a.block === null || b.block === null || a.block === b.block);
}
